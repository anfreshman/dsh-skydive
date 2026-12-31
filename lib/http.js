/**
 * http.js —— 挂载在 DSH 宿主 webServer 上的 `/skydive/*` REST + SSE 实时控制接口
 */

import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { resolveDshRoute } from './llm-fast.js'
import { parseCommandLine } from './protocol.js'
import { getVoiceStatus, prepareLocalSenseVoice, transcribeWav } from './voice.js'

export const HTTP_PREFIX = '/skydive'

function isUsableVoiceWav(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 46 ||
      bytes.toString('latin1', 0, 4) !== 'RIFF' ||
      bytes.toString('latin1', 8, 12) !== 'WAVE') return false
  const riffEnd = bytes.readUInt32LE(4) + 8
  if (riffEnd !== bytes.length) return false
  let offset = 12
  let blockAlign = 0
  let dataBytes = 0
  while (offset + 8 <= riffEnd) {
    const id = bytes.toString('latin1', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + size
    if (end > riffEnd) return false
    if (id === 'fmt ') {
      if (size < 16 || blockAlign) return false
      const format = bytes.readUInt16LE(start)
      const channels = bytes.readUInt16LE(start + 2)
      const rate = bytes.readUInt32LE(start + 4)
      const byteRate = bytes.readUInt32LE(start + 8)
      const align = bytes.readUInt16LE(start + 12)
      const bits = bytes.readUInt16LE(start + 14)
      if (format !== 1 || channels < 1 || channels > 2 || rate < 8000 || rate > 96000 ||
          align !== channels * 2 || byteRate !== rate * align || bits !== 16) return false
      blockAlign = align
    } else if (id === 'data') {
      if (!blockAlign || !size || size % blockAlign || dataBytes) return false
      dataBytes = size
    }
    offset = end + (size & 1)
  }
  return offset === riffEnd && dataBytes > 0
}

const PET_ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'pet')
const ALLOWED_PET_ASSETS = new Set(['pet-inspect.png', 'pet-happy.png', 'pet-ask.png', 'pet-dizzy.png'])
const petAssetCache = new Map()

function sendJson(res, code, obj) {
  const text = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readBody(req, limit = 1024 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体超过限制')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function readRawBuffer(req, limit = 16 * 1024 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('音频体积超过 16MB 限制')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function registerHttp(ctx, { engine, saveConfig, log }) {
  const webServer = (() => {
    try { return ctx.get?.('webServer') ?? ctx.webServer } catch { return null }
  })()
  if (!webServer?.register) return { dispose() {}, ok: false, handle: () => {} }

  const sseClients = new Set()
  let voiceSequence = 0
  let latestValidVoice = 0
  // Keep only short-lived ordering metadata here. Pixels stay in the engine.
  const tails = new Map()
  // Active recordings only. Never keep controllers in turn tombstones.
  const recordings = new Map()
  const recordingWindowMs = 32_000 // 30 s client cap + upload allowance
  // The local client timestamps ids so a delayed WAV cannot resurrect a turn
  // after its cancellation record expires. Keep upload and pixel TTLs separate.
  const turnWindowMs = 30_000
  // Pressing before speaking adds up to four seconds. The id preserves
  // this intent even if only the backup, cancellation or WAV arrives.
  const isPress = id => /^v2_\d{13}_press-[\w-]+$/.test(id)
  const lifetimeOf = id => isPress(id) ? 36_000 : id.startsWith('v2_') ? recordingWindowMs : turnWindowMs
  function pruneTurns(now) {
    for (const [id, entry] of tails) if (entry.expires <= now) tails.delete(id)
  }
  function admitTurn(id) {
    if (!id) return true
    const now = Date.now()
    pruneTurns(now)
    if (id.startsWith('v1_') || id.startsWith('v2_')) {
      const match = /^v[12]_(\d{13})_[\w-]+$/.exec(id)
      const lifetime = lifetimeOf(id)
      if (!match || now - Number(match[1]) >= lifetime || Number(match[1]) > now + 1000) return false
    }
    // Never evict a live cancellation to make room for an unsolicited id.
    return tails.has(id) || tails.size < 256
  }
  function rememberTail(id, value = null) {
    const lifetime = lifetimeOf(id)
    if (id) tails.set(id, { value, expires: Date.now() + lifetime + 1000 })
  }

  function notifyRecording(id, scope, cancel) {
    if (typeof id !== 'string' || typeof scope !== 'string' ||
        !/^v2_[\w-]{1,61}$/.test(id) || !admitTurn(id)) return false
    if (cancel) {
      // A cancellation may arrive before either copy of the onset.
      const active = recordings.get(id)
      if (!scope || scope !== (active?.scope ?? engine.voiceOnsetScope()) || (!active && tails.has(id))) return false
      rememberTail(id)
      if (active) active.hold.fail()
      else if (isPress(id)) {
        const target = engine.captureVoiceTarget(Number(id.slice(3, 16)))
        engine.beginVoiceInputHold(target, 8000, false, id)?.fail()
      }
      return false
    }
    // Both routes share the same recording and expiry. Never restart a hold.
    if (tails.has(id) || !scope || scope !== engine.voiceOnsetScope()) return false
    const target = engine.captureVoiceTarget(Number(id.slice(3, 16)))
    const press = isPress(id)
    const timeout = press ? lifetimeOf(id) - Math.max(0, Date.now() - target.spokenAt) : recordingWindowMs
    const hold = engine.beginVoiceInputHold(target, timeout, true, press ? id : '')
    if (!hold || hold.signal.aborted) return false
    rememberTail(id, { target })
    const retire = () => {
      recordings.delete(id)
      hold.signal.removeEventListener('abort', retire)
    }
    recordings.set(id, { scope, hold, retire })
    hold.signal.addEventListener('abort', retire, { once: true })
    return true
  }

  const broadcast = (ev) => {
    const payload = `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
    for (const res of sseClients) {
      try { res.write(payload) } catch { sseClients.delete(res) }
    }
  }
  engine.on('event', broadcast)

  const heartbeat = setInterval(() => {
    pruneTurns(Date.now())
    for (const res of sseClients) {
      try { res.write(': ping\n\n') } catch { sseClients.delete(res) }
    }
  }, 15000)
  heartbeat.unref?.()

  async function handle(req, res) {
    let recording
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'content-type',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
        })
        return res.end()
      }

      const u = new URL(req.url || '/', 'http://127.0.0.1')
      let path = u.pathname
      if (path.startsWith(HTTP_PREFIX)) path = path.slice(HTTP_PREFIX.length) || '/'

      // 鲸鱼娘桌宠透明立绘静态资源（白名单防路径穿越 + 内存缓存）
      if (req.method === 'GET' && path.startsWith('/assets/')) {
        const file = path.slice('/assets/'.length)
        if (!ALLOWED_PET_ASSETS.has(file)) {
          return sendJson(res, 404, { ok: false, error: '未找到桌宠资源' })
        }
        let buf = petAssetCache.get(file)
        if (!buf) {
          buf = await readFile(join(PET_ASSET_DIR, file))
          petAssetCache.set(file, buf)
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=86400',
          'access-control-allow-origin': '*',
          'content-length': buf.length,
        })
        return res.end(buf)
      }

      // 实时 SSE 事件流
      if (req.method === 'GET' && path === '/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'access-control-allow-origin': '*',
        })
        res.write(`event: snapshot\ndata: ${JSON.stringify({ type: 'snapshot', ts: Date.now(), data: engine.getSnapshot() })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (req.method === 'GET' && path === '/status') {
        const route = await resolveDshRoute(ctx, { ...engine.config, includeAvailableProviders: true }).catch(() => null)
        return sendJson(res, 200, {
          ok: true,
          platform: engine.platform || process.platform,
          snapshot: engine.getSnapshot(),
          voice: getVoiceStatus(ctx, engine.config),
          nativePet: engine.hasNativePet(),
          dshRoute: route ? { provider: route.provider, model: route.model, providers: route.availableProviders } : null,
        })
      }

      if (req.method === 'GET' && path === '/voice/status') {
        return sendJson(res, 200, { ok: true, voice: getVoiceStatus(ctx, engine.config) })
      }

      if (req.method === 'POST' && path === '/voice/prepare') {
        const out = prepareLocalSenseVoice(ctx)
        engine._syncDesktopPet?.()
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/pet/sync') {
        const body = await readBody(req)
        if (body?.voiceOnset) {
          // A metadata-only retry must never overwrite newer pet UI state.
          const { turn, scope, cancel } = body.voiceOnset
          const held = notifyRecording(turn, scope, cancel === true)
          return sendJson(res, 200, { ok: true, held })
        }
        return sendJson(res, 200, engine.updatePetUi(body || {}))
      }

      if (req.method === 'POST' && path === '/pet/hide') {
        const out = engine.hideDesktopPet()
        return sendJson(res, 200, out)
      }

      if (req.method === 'GET' && path === '/overlay/status') {
        const out = await engine.getOverlayStatus()
        return sendJson(res, 200, out)
      }

      if (req.method === 'GET' && path === '/dexter/status') {
        const out = await engine.getDexterStatus()
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/overlay/draw') {
        const body = await readBody(req)
        const out = await engine.drawOverlay(body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/overlay/annotate') {
        const body = await readBody(req)
        const out = await engine.setAnnotateMode(body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/overlay/clear') {
        const body = await readBody(req)
        const out = await engine.clearOverlay(String(body.layer || 'all'))
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/overlay/probe') {
        const body = await readBody(req)
        const out = await engine.probeOverlay(body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/voice/barge-in') {
        const out = await engine.voiceBargeIn()
        return sendJson(res, 200, { ...out, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/voice/candidate') {
        const deferred = engine.deferVoiceCandidate(u.searchParams.get('scope'), Number(u.searchParams.get('at')),
          u.searchParams.get('id') || '', u.searchParams.get('profile'), u.searchParams.get('brake') === '1')
        return sendJson(res, 200, { ok: true, deferred })
      }

      if (req.method === 'POST' && (path === '/voice/candidate/end' || path === '/voice/candidate/resume')) {
        const event = path.endsWith('/end') ? 'end' : 'resume'
        const accepted = engine.adjustVoiceCandidate(u.searchParams.get('scope'), Number(u.searchParams.get('at')),
          event, u.searchParams.get('id'))
        return sendJson(res, 200, { ok: true, [event === 'end' ? 'released' : 'extended']: accepted })
      }

      if (req.method === 'POST' && path === '/voice/onset') {
        const id = u.searchParams.get('turn') || ''
        const scope = u.searchParams.get('scope')
        const held = notifyRecording(id, scope, u.searchParams.get('cancel') === '1')
        return sendJson(res, 200, { ok: true, held })
      }

      if (req.method === 'POST' && path === '/voice/warmup') {
        const phase = u.searchParams.get('phase')
        if (phase !== null) {
          const id = u.searchParams.get('turn') || ''
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || id.startsWith('v2_') || !['tail', 'cancel'].includes(phase)) {
            return sendJson(res, 400, { ok: false, error: '无效的语音预采请求' })
          }
          let warmed = false
          if (!admitTurn(id)) return sendJson(res, 200, { ok: true, warmed })
          if (phase === 'cancel') {
            engine.cancelVoiceTail(id)
            rememberTail(id)
          } else if (!tails.has(id)) {
            rememberTail(id, { target: engine.captureVoiceTarget(), order: ++voiceSequence })
            if (engine.canPrefetchVoiceTurn()) warmed = Boolean(engine.beginVoiceTurnPrefetch(id, true))
          }
          return sendJson(res, 200, { ok: true, warmed })
        }
        const out = await engine.warmupSpeculativeFrame()
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/voice/text-steer') {
        const target = engine.captureVoiceTarget()
        const body = await readBody(req)
        const out = await engine.handleVoiceText(String(body.text || ''), {
          provider: body.provider || 'browser-text', sttMs: Number(body.sttMs) || 0, target,
        })
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/voice/utterance') {
        const id = u.searchParams.get('turn') || ''
        if (id && !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
          return sendJson(res, 400, { ok: false, error: '无效的语音请求编号' })
        }
        const stale = () => sendJson(res, 200, { ok: true, intent: 'stale_voice', snapshot: engine.getSnapshot() })
        if (!admitTurn(id)) return stale()
        // The WAV may beat both notification routes. Hold before reading
        // its body so an invalid or interrupted press upload fails closed.
        if (isPress(id) && !tails.has(id) && !notifyRecording(id, u.searchParams.get('scope'), false)) return stale()
        const tail = tails.get(id)?.value
        if (tail === null) return stale()
        const onset = id.startsWith('v2_')
        if (onset) {
          const active = recordings.get(id)
          const scope = u.searchParams.get('scope')
          // An unrelated request cannot consume the id. The original uploader
          // still owns cleanup when settings changed during its recording.
          if (!scope || (active && active.scope !== scope) || (tail && !active)) return stale()
          recording = active
          if (scope !== engine.voiceOnsetScope()) return stale()
        }
        rememberTail(id)
        // admitTurn validated the local v2 timestamp, even when the onset
        // notification was lost or is still in transit.
        const target = tail?.target ?? engine.captureVoiceTarget(onset ? Number(id.slice(3, 16)) : undefined)
        const liveStop = () => engine.config.voiceFastStop === true && engine.matchesVoiceStopTarget(target)
        if (!engine.matchesVoiceTarget(target) && !liveStop()) return stale()
        const idleTurn = engine.canPrefetchVoiceTurn?.()
        const order = idleTurn ? (tail?.order ?? ++voiceSequence) : 0
        const ct = String(req.headers['content-type'] || '').toLowerCase()
        let wavBytes = null
        let language = engine.config.voiceLanguage || 'auto'
        if (ct.includes('audio/wav') || ct.includes('application/octet-stream')) {
          wavBytes = await readRawBuffer(req)
          language = u.searchParams.get('language') || language
        } else {
          const body = await readBody(req, 16 * 1024 * 1024)
          if (body.wavBase64) wavBytes = Buffer.from(String(body.wavBase64), 'base64')
          if (body.language) language = String(body.language)
        }
        if (!wavBytes || wavBytes.length < 64) {
          if (id) engine.cancelVoiceTail(id)
          return sendJson(res, 400, { ok: false, error: '未收到有效 WAV 音频' })
        }
        if (onset && (!engine.matchesVoiceTarget(target) || !isUsableVoiceWav(wavBytes))) return stale()
        if ((!engine.matchesVoiceTarget(target) && !liveStop()) || (idleTurn && !engine.canPrefetchVoiceTurn())) return stale()
        // 可选外部 Omni 音频直传模式（如 DashScope Qwen3-Omni / vLLM-Omni）：零串行 ASR 往返
        if (engine.config.mode === 'external' && engine.config.externalOmniAudio && engine.config.externalBaseUrl) {
          if (!engine.matchesVoiceTarget(target)) return stale()
          const out = await engine.handleOmniAudioWav(wavBytes)
          return sendJson(res, 200, { ...out, stt: { provider: 'omni-direct', sttMs: 0, text: '(音频已直传 Omni 模型)' } })
        }
        // Only valid idle turns compete. A later noise segment must never cancel a live stop.
        if (idleTurn && !isUsableVoiceWav(wavBytes)) {
          if (id) engine.cancelVoiceTail(id)
          return sendJson(res, 400, { ok: false, error: '未收到可识别的 PCM16 WAV 音频' })
        }
        // Only completed, valid uploads can supersede an older request.
        if (idleTurn && order < latestValidVoice) return stale()
        if (idleTurn) latestValidVoice = order
        const voicePrefetch = idleTurn ? engine.beginVoiceTurnPrefetch(id) : null
        const voiceHold = recording?.hold ?? (target.status === 'running' && engine.config.voiceInputHold === true && isUsableVoiceWav(wavBytes)
          ? engine.beginVoiceInputHold(target) : null)
        if (recording) {
          if (!voiceHold.beginRecognition()) return stale()
          recording.retire()
          recording = null // Recognition now owns the same uninterrupted hold.
        }
        try {
          const request = transcribeWav({ ctx, wavBytes, language, config: engine.config, signal: voiceHold?.signal })
          const sttRes = await (voiceHold?.wait(request) ?? request)
          if (!sttRes || voiceHold?.signal.aborted) return stale()
          if (voicePrefetch && (!voicePrefetch.current() || !engine.matchesVoiceTarget(target))) return stale()
          const joined = onset && !!voiceHold && u.searchParams.get('joined') === '1'
          const out = await engine.handleVoiceText(sttRes.text, { ...sttRes, target, voicePrefetch, voiceHold, joined })
          if (voiceHold) {
            if (!out.ok || out.intent === 'clarify' || !engine.matchesVoiceTarget(target)) voiceHold.fail()
            // A press may also contain a split utterance. Preserve the
            // transcript for manual direction selection on that path only.
            else if (joined && engine.voiceSplitOnsetEnabled() && (out.intent === 'empty' || out.intent === 'soft_ignored')) {
              voiceHold.markUnclearJoin(sttRes.text)
            } else if (isPress(id) && !['steer', 'retarget', 'stop'].includes(out.intent)) voiceHold.fail()
            voiceHold.finish()
            out.snapshot = engine.getSnapshot()
          }
          return sendJson(res, 200, { ...out, stt: sttRes })
        } catch (error) {
          voiceHold?.fail()
          throw error
        } finally {
          voiceHold?.finish()
          if (voicePrefetch?.current()) voicePrefetch.discard()
        }
      }

      if (req.method === 'POST' && path === '/run') {
        const body = await readBody(req)
        const goal = String(body.goal || '').trim()
        if (!goal) return sendJson(res, 400, { ok: false, error: '请输入目标指令' })
        const started = await engine.start(goal, body.overrides || {})
        return sendJson(res, 200, { ok: true, runId: started.runId, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/stop') {
        const body = await readBody(req)
        const out = await engine.stop(String(body.reason || 'ui_stop'))
        return sendJson(res, 200, { ...out, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/voice/confirm-direction') {
        const body = await readBody(req, 1024)
        if (!['左', '右', '上', '下'].includes(body?.direction)) {
          return sendJson(res, 400, { ok: false, error: '请指定左、右、上或下' })
        }
        if (!body.scope || body.scope !== engine.voiceDirectionScope()) {
          return sendJson(res, 409, { ok: false, error: '本次暂停已变化，请核对当前任务' })
        }
        const out = await engine.resume('改到' + body.direction + '边', { directionScope: body.scope })
        if (!out.ok) return sendJson(res, 409, out)
        return sendJson(res, 200, { ok: true, runId: out.runId, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/resume') {
        const body = await readBody(req)
        const out = await engine.resume(String(body.steer || ''))
        if (!out.ok) return sendJson(res, 409, out)
        if (out.reviewRequired) return sendJson(res, 200, { ...out, snapshot: engine.getSnapshot() })
        return sendJson(res, 200, { ok: true, runId: out.runId, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/approve') {
        const body = await readBody(req)
        const out = engine.resolveApproval(String(body.decision || 'abort'))
        return sendJson(res, out.ok ? 200 : 400, { ...out, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/config') {
        const body = await readBody(req)
        const cfg = engine.updateConfig(body || {})
        await saveConfig?.(engine.config).catch(() => {})
        return sendJson(res, 200, { ok: true, config: cfg })
      }

      if (req.method === 'POST' && path === '/observe') {
        const cap = await engine.observe()
        return sendJson(res, 200, {
          ok: true,
          width: cap.width,
          height: cap.height,
          bytes: cap.bytes,
          foreground: cap.foreground,
          cursor: cap.cursor,
          elements: cap.elements,
          timingMs: cap.timingMs,
          previewDataUrl: `data:image/jpeg;base64,${cap.jpegBase64}`,
        })
      }

      if (req.method === 'GET' && path === '/memory') {
        const q = String(u.searchParams.get('q') || u.searchParams.get('query') || '').trim()
        const app = String(u.searchParams.get('app') || '').trim()
        const lastMinutes = u.searchParams.get('lastMinutes') ? Number(u.searchParams.get('lastMinutes')) : null
        const limit = u.searchParams.get('limit') ? Number(u.searchParams.get('limit')) : 12
        const resMem = engine.recallMemory({ ...(q ? { raw: q } : {}), ...(app ? { app } : {}), ...(lastMinutes ? { lastMinutes } : {}), limit })
        return sendJson(res, 200, { ok: true, ...resMem })
      }

      if (req.method === 'POST' && path === '/memory/clear') {
        await engine.clearMemory()
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'GET' && path === '/watch') {
        return sendJson(res, 200, { ok: true, watch: engine.getWatchStatus() })
      }

      if (req.method === 'POST' && path === '/watch') {
        const body = await readBody(req)
        const out = engine.startWatch(body.rule || body.goal || '', body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/watch/stop') {
        const out = engine.stopWatch()
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/bench') {
        const body = await readBody(req)
        const frames = Math.max(2, Math.min(10, Number(body.frames) || 5))
        const out = await engine.benchmark(frames)
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/eval-frame') {
        const body = await readBody(req, 16 * 1024 * 1024)
        const rawImages = Array.isArray(body.images) && body.images.length
          ? body.images.map((x) => (typeof x === 'string' ? x : String(x?.base64 || '')))
          : (body.jpegBase64 ? [String(body.jpegBase64)] : [])
        const instruction = String(body.instruction || '').trim()
        const userPromptOverride = String(body.userPrompt || '').trim()
        const systemOverride = String(body.system || '').trim()
        const reasoningEffort = ['off', 'low', 'medium', 'high'].includes(body.reasoningEffort) ? body.reasoningEffort : 'off'
        const temperature = Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0
        const maxTokens = Math.max(16, Math.min(2048, Number(body.maxTokens) || (reasoningEffort === 'off' ? 64 : 1024)))
        if (!rawImages.length || (!instruction && !userPromptOverride)) {
          return sendJson(res, 400, { ok: false, error: 'missing images/jpegBase64 or instruction' })
        }
        const resolved = await resolveDshRoute(ctx, { provider: body.provider || engine.config.provider, model: body.model || engine.config.model })
        if (!resolved) return sendJson(res, 503, { ok: false, error: 'DSH llm service unavailable' })
        const attachments = ctx?.get?.('attachments') ?? ctx?.attachments
        const tAttach0 = performance.now()
        const contentBlocks = []
        for (let idx = 0; idx < rawImages.length; idx++) {
          const buf = Buffer.from(rawImages[idx], 'base64')
          const isPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
          const mediaType = isPng ? 'image/png' : 'image/jpeg'
          const ext = isPng ? 'png' : 'jpg'
          const ref = await attachments.saveImage({ data: new Uint8Array(buf), mediaType, name: `eval-${Date.now()}-${idx}.${ext}` })
          contentBlocks.push({ type: 'image', attachment: ref })
        }
        const attachMs = +(performance.now() - tAttach0).toFixed(1)

        const sys = systemOverride ||
          'You are Skydive, a precision desktop GUI grounding engine.\nCoordinates are normalized integers x y in 0..1000 relative to this image (0,0 = top-left, 1000,1000 = bottom-right).\nOutput ONLY one single minimalist click command line: `c x y` (no explanation, no markdown, no extra text).'
        contentBlocks.push({
          type: 'text',
          text: userPromptOverride || `Click target: ${instruction}\nOutput \`c x y\` now:`,
        })

        const t0 = performance.now()
        let ttftMs = null
        let text = ''
        let reasoningChars = 0
        const stream = resolved.llm.stream({
          provider: resolved.provider,
          model: resolved.model,
          reasoningEffort,
          temperature,
          maxTokens,
          system: sys,
          messages: [{
            id: randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: contentBlocks,
          }],
        })
        for await (const chunk of stream) {
          if (!chunk || typeof chunk !== 'object') continue
          if (chunk.type === 'text-delta' && chunk.text) {
            if (ttftMs === null) ttftMs = +(performance.now() - t0).toFixed(1)
            text += chunk.text
          } else if (chunk.type === 'reasoning-delta' && chunk.text) {
            reasoningChars += chunk.text.length
          } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
            throw new Error(chunk.reason?.failure?.message || JSON.stringify(chunk.reason))
          }
        }
        const totalMs = +(performance.now() - t0).toFixed(1)
        let parsed = null
        for (const line of text.split(/\r?\n/)) {
          const act = parseCommandLine(line)
          if (act && (act.a === 'click' || act.a === 'double_click' || act.a === 'right_click' || act.a === 'move')) {
            parsed = act
            break
          }
        }
        return sendJson(res, 200, {
          ok: true,
          provider: resolved.provider,
          model: resolved.model,
          reasoningEffort,
          attachMs,
          ttftMs: ttftMs ?? totalMs,
          totalMs,
          reasoningChars,
          rawText: text.trim().slice(0, 400),
          action: parsed,
        })
      }

      return sendJson(res, 404, { ok: false, error: `未找到接口: ${req.method} ${path}` })
    } catch (err) {
      log?.(`HTTP 异常: ${String(err?.message ?? err).slice(0, 200)}`)
      try {
        return sendJson(res, 500, { ok: false, error: String(err?.message ?? err).slice(0, 240) })
      } catch { /* ignore */ }
    } finally {
      // Invalid, stale or interrupted upload. Never dispatch the old plan.
      recording?.hold.fail()
    }
  }

  let disposeRoute = null
  try {
    const d = webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: handle })
    disposeRoute = typeof d === 'function' ? d : () => d?.dispose?.()
  } catch (err) {
    log?.(`HTTP 路由注册失败: ${String(err?.message ?? err).slice(0, 160)}`)
    clearInterval(heartbeat)
    engine.off('event', broadcast)
    return { dispose() {}, ok: false, handle }
  }

  return {
    ok: true,
    handle,
    dispose() {
      clearInterval(heartbeat)
      engine.off('event', broadcast)
      for (const res of sseClients) {
        try { res.end() } catch { /* ignore */ }
      }
      sseClients.clear()
      for (const { hold } of recordings.values()) hold.fail()
      recordings.clear()
      tails.clear()
      try { disposeRoute?.() } catch { /* ignore */ }
    },
  }
}
