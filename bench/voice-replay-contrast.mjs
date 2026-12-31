// Diagnostic only. Run with node bench/voice-replay-contrast.mjs MODEL_DIRECTORY
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { exactVoiceDirection, isExactVoiceStop } from '../lib/voice.js'
import { createSpeechWorkers } from './voice-offline-worker.mjs'
import { endpoint } from './voice-vad-fixture.mjs'
import { mixBackground } from './voice-background.mjs'

// Only for the client's canonical 16 kHz, mono PCM16 WAV. Look for a single
// low-energy interval between two voiced edges, without any splice metadata.
export function shortenGap(wav) {
  const frame = 320 // 10 ms
  const levels = []
  for (let i = 44; i + frame <= wav.length; i += frame) {
    let sum = 0
    for (let j = i; j < i + frame; j += 2) sum += wav.readInt16LE(j) ** 2
    levels.push(Math.sqrt(sum / 160))
  }
  const runs = []
  let start
  for (const [i, rms] of levels.entries()) {
    if (rms <= 128) start ??= i
    else if (start != null) {
      if (start > 0 && i - start >= 16) runs.push([start, i])
      start = undefined
    }
  }
  if (runs.length !== 1) return null
  const [[a, b]] = runs
  if (a < 4 || a > 12 || b - a > 24 || b + 4 > levels.length) return null
  const strong = edge => edge.filter(rms => rms >= 512).length >= 3
  if (!strong(levels.slice(a - 4, a)) || !strong(levels.slice(b, b + 4))) return null
  // Retain at least 10 ms at both edges, including any partial voiced frame.
  const copy = Buffer.concat([wav.subarray(0, 44 + (a + 1) * frame), wav.subarray(44 + (b - 1) * frame)])
  copy.writeUInt32LE(copy.length - 8, 4)
  copy.writeUInt32LE(copy.length - 44, 40)
  return copy
}

function score(text, phrase, joined) {
  // Lexical matches only. No intent model, engine or actions.
  const repeated = joined && text.trim().startsWith('改改') && exactVoiceDirection(text.trim().slice(1))
  const command = isExactVoiceStop(text) ? 'stop' : exactVoiceDirection(text) || repeated || null
  return { text, exact: text.trim().replace(/[。！？.!?]+$/u, '') === phrase, command }
}

function summary(rows) {
  const count = fn => rows.filter(fn).length
  const arm = key => ({
    exact: count(r => r[key]?.exact),
    direction: count(r => r.kind === 'direction' && r[key]?.command === r.phrase),
    stop: count(r => r.kind === 'stop' && r[key]?.command === 'stop'),
    unintended: count(r => r[key]?.command && r[key].command !== (r.kind === 'stop' ? 'stop' : r.phrase)),
  })
  return { total: rows.length, uploads: count(r => r.uploaded), joined: count(r => r.joined),
    directions: count(r => r.kind === 'direction'), stops: count(r => r.kind === 'stop'),
    negatives: count(r => r.kind === 'negative'), shortened: count(r => r.removedMs),
    original: arm('original'), contrast: arm('contrast'),
    gained: count(r => !r.original?.exact && r.contrast?.exact),
    lost: count(r => r.original?.exact && !r.contrast?.exact) }
}

async function experiment(modelDirectory) {
  assert.ok(modelDirectory, 'Pass MODEL_DIRECTORY')
  const { windows, offline } = createSpeechWorkers(modelDirectory)
  const snapshot = { config: { voiceEarlyGuard: true }, voiceOnsetScope: 'contrast',
    voiceCandidateVersion: 2, voiceSplitOnsetEnabled: true }
  const ack = () => ({ status: 200, body: { ok: true, held: true } })
  const rows = []
  try {
    const { version } = await offline.request({ ready: true })
    const groups = {
      direction: ['改到左边', '改到右边', '改到上边', '改到下边'],
      stop: ['停止任务', '停止操作'],
      negative: ['不要改到右边', '不要停止任务', '改到左边吗', '改到上边还是下边', '停止操作了吗',
        '改改到右边吗', '改到左边不对改到右边', '改改到左边不对改到上边', '你好', '嗯嗯'],
    }
    for (const [kind, phrases] of Object.entries(groups)) for (const phrase of phrases) {
      const source = Buffer.from((await windows.request({ phrase })).pcm, 'base64')
      let cut
      await endpoint(source, snapshot, ack, false, {
        frameClock: true, onCandidate(url, end) { cut ??= end * 2 },
      })
      assert.ok(cut >= 1280 && cut < source.length)
      for (const gap of [0, 200, 240]) {
        const noisy = Buffer.concat([source.subarray(0, cut), Buffer.alloc(gap * 32), source.subarray(cut)])
        mixBackground(noisy)
        for (const offset of [8, 11]) {
          const pcm = Buffer.concat([Buffer.alloc(offset * 32), noisy])
          const upload = await endpoint(pcm, snapshot, ack, false, { frameClock: true, allowMiss: true })
          const joined = !!upload?.path.includes('joined=1')
          const row = { phrase, kind, gap, offset, uploaded: !!upload, joined }
          rows.push(row)
          if (!upload) continue
          const { wav } = upload
          const copy = joined && shortenGap(wav)
          const decode = async bytes => score((await offline.request({ wav: bytes.toString('base64') })).text, phrase, joined)
          row.removedMs = copy ? (wav.length - copy.length) / 32 : 0
          row.original = await decode(wav)
          row.contrast = copy ? await decode(copy) : row.original
        }
      }
    }
    return { scope: 'Huihui, seeded noise, virtual client VAD, offline SenseVoice. Only joined uploads eligible. Unedited rows reuse original result. Final punctuation ignored for exact text only. No actions.',
      sherpaOnnx: version, interrupted: summary(rows.filter(r => r.gap)), controls: summary(rows.filter(r => !r.gap)), rows }
  } finally {
    windows.close()
    offline.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await experiment(process.argv[2]), null, 2))
}
