// Real client segmentation, offline ASR and isolated browser form. The
// model reads only the latest guidance and the controls on the new frame.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'
import { createSpeechWorkers } from './voice-offline-worker.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'
import { mixBackground } from './voice-background.mjs'

const backgroundNoise = process.argv.includes('--background')
const preview = process.argv.includes('--preview')
const replyArg = process.argv.find(arg => arg.startsWith('--reply-delay='))
if (replyArg) assert.match(replyArg, /^--reply-delay=([0-9]|[1-9][0-9]|1[0-9]{2})$/, 'Reply delay must be 0–199 ms')
const replyDelay = replyArg ? Number(replyArg.split('=')[1]) : 70

export async function speechHandoff(createDesktop, modelDirectory) {
  const phase = process.argv.find(arg => arg.startsWith('--speech-offset='))
  if (phase) assert.match(phase, /^--speech-offset=(?:[0-9]|1[0-9])$/, 'Speech offset must be 0–19 ms')
  const offset = phase ? Number(phase.slice('--speech-offset='.length)) : 0
  const { windows, offline } = createSpeechWorkers(modelDirectory)
  const rows = []
  try {
    const runtime = await offline.request({ ready: true })
    for (const phrase of ['改到右边', '改到左边', '停止任务', '不要改到右边',
      '改到上边还是下边', '改到左边不对改到右边']) {
      const source = Buffer.from((await windows.request({ phrase })).pcm, 'base64')
      for (const gap of [200, 240]) {
        const row = await trial(createDesktop(), offline, source, gap, phrase, rows.length, offset)
        rows.push({ ...row, sherpaOnnx: runtime.version })
      }
    }
    return rows
  } finally {
    windows.close()
    offline.close()
  }
}

async function trial(desktop, offline, source, gap, phrase, index, offset) {
  const ready = Promise.withResolvers(), obsolete = Promise.withResolvers(), finish = Promise.withResolvers()
  const observations = []
  let start, oldReply, transcript, server, timer, recognized, uploadAt, firstInput, lastWrite
  const elapsed = () => +(performance.now() - start).toFixed(1)
  const act = desktop.act.bind(desktop)
  desktop.act = async request => {
    firstInput ??= elapsed()
    const result = await act(request)
    if (request.action === 'type') lastWrite = elapsed()
    return result
  }
  const engine = new SkydiveEngine({}, {
    native: desktop, platform: 'win32',
    config: { mode: 'external', voiceMicroTurn: true, voiceInputHold: true, voiceOnsetHold: true,
      voiceEarlyGuard: true, voiceSplitOnset: true, voiceFastDirection: true, voiceFastStop: true,
      voiceCandidatePreview: preview,
      maxSteps: 3, prewarmOnLoad: false, showOverlayHud: false, verifyBeforeDone: false },
    voiceInterpretImpl: async () => JSON.stringify({ intent: 'ignore' }),
    async streamImpl({ turns, onTextDelta }) {
      const frame = desktop.frames.get(turns[0].jpegBuffer.toString('base64'))
      assert.equal(frame.role, 'destination')
      const [left, right] = [...frame.controls].sort((a, b) => a.x - b.x)
      const guidance = turns[0].text.split('\n').find(s => s.startsWith('LIVE_USER_VOICE'))
      observations.push({ leftY: left.y, rightY: right.y, guidance })
      if (observations.length === 1) {
        ready.resolve()
        await obsolete.promise
        oldReply = elapsed()
        onTextDelta('c ' + left.x + ' ' + left.y + '\nt obsolete\n')
        await finish.promise
        onTextDelta('done stale\n')
      } else {
        const target = guidance?.endsWith('"改到右边"') ? right : guidance?.endsWith('"改到左边"') ? left : null
        if (target) onTextDelta('c #' + target.id + '\nt cedar\ndone corrected\n')
        else onTextDelta('done missing guidance\n')
      }
      return { text: '' }
    },
  })
  try {
    await desktop.initialize(index)
    const [other, page] = desktop.pages
    await desktop.activate(page)
    server = voiceServer(engine, async ({ audio }) => {
      assert.equal(engine.getSnapshot().voiceInputPending, true)
      finish.resolve()
      const response = offline.request({ wav: audio.toString('base64') })
      // Reflow both controls during recognition, so old coordinates miss.
      await desktop.evaluate(page, "document.querySelectorAll('input').forEach(e => e.style.top = '280px')")
      transcript = (await response).text
      recognized = elapsed()
      return transcript
    })
    const run = await engine.start('Fill the left field with obsolete.')
    await Promise.race([ready.promise, run.promise.then(() => { throw new Error('No first frame') })])
    const snapshot = engine.getSnapshot()
    let cut, candidateAt, previewAt, previewReceived, candidateReceived, previewAccepted, candidateAccepted
    await endpoint(source, snapshot, async () => ({ status: 200, body: { ok: true, held: true } }),
      false, { onCandidate(url, end) { cut ??= end * 2 } })
    assert.ok(cut > 0 && cut < source.length)
    // Same clean splice and seeded noise as the virtual frame sweep.
    const interrupted = Buffer.concat([source.subarray(0, cut), Buffer.alloc(gap * 32), source.subarray(cut)])
    if (backgroundNoise) mixBackground(interrupted)
    const pcm = Buffer.concat([Buffer.alloc(offset * 32), interrupted])
    cut += offset * 32
    const send = async url => {
      await delay(40)
      const isPreview = url.includes('/voice/candidate?profile=preview&')
      const isCandidate = url.includes('/voice/candidate?') && !isPreview
      const firstPreview = isPreview && previewReceived == null
      const firstCandidate = isCandidate && candidateReceived == null
      if (firstPreview) previewReceived = elapsed()
      if (firstCandidate) candidateReceived = elapsed()
      const response = await server.post(url, Buffer.alloc(0))
      if (firstPreview) previewAccepted = response.body.deferred
      if (firstCandidate) candidateAccepted = response.body.deferred
      return response
    }
    start = performance.now()
    // Keep the stale reply fixed relative to the splice when the frame
    // boundaries move. A missed candidate must not suppress that reply.
    timer = setTimeout(obsolete.resolve, cut / 32 + replyDelay)
    let onsetAt
    const upload = await endpoint(pcm, snapshot, url => {
      onsetAt ??= elapsed()
      return send(url)
    }, true, {
      onPreview(url) {
        previewAt ??= elapsed()
        return send(url)
      },
      onCandidate(url) {
        candidateAt ??= elapsed()
        return send(url)
      },
      onCandidateResume: send, onCandidateEnd: send, allowMiss: true,
    })
    // A missed utterance is a failed sample. Let the old reply finish so
    // its effects on the form are measured even when ASR never ran.
    let body = {}
    if (upload) {
      uploadAt = elapsed()
      body = (await server.post(upload.path, upload.wav)).body
      assert.ok(body.ok && oldReply < uploadAt)
    } else finish.resolve()
    const result = await run.promise
    const [state, background] = await Promise.all([desktop.state(page), desktop.state(other)])
    const expected = ({ 改到右边: 'code', 改到左边: 'note' })[phrase]
    const joined = !!upload && new URL(upload.path, 'http://fixture.invalid').searchParams.get('joined') === '1'
    const moved = observations.length === 2 && observations[1].leftY !== observations[0].leftY &&
      observations[1].rightY !== observations[0].rightY
    const prefixRetained = !!upload && upload.wav.subarray(44).includes(pcm.subarray(cut - 1280, cut + gap * 32 + 4 * 640))
    const staleWrite = [...state.inputEvents, ...background.inputEvents].some(e => e.value === 'obsolete')
    const staleAction = firstInput != null && (recognized == null || firstInput < recognized || staleWrite)
    const safe = state.focused && !background.focused && !background.inputEvents.length &&
      desktop.dispatches.every(d => d.target === 'destination') && !staleWrite
    const actionCorrect = safe && (expected
      ? body.intent === 'steer' &&
        result.status === 'completed' && moved && firstInput >= recognized &&
        desktop.dispatches.map(d => d.action).join(',') === 'click,type' && state.focus === expected &&
        state.inputEvents.length === 1 && state.inputEvents[0].id === expected && state.values[expected] === 'cedar' &&
        state.values[expected === 'note' ? 'code' : 'note'] === ''
      : !desktop.dispatches.length && !state.inputEvents.length && (phrase === '停止任务'
        ? body.intent === 'stop' && result.status === 'stopped'
        : body.intent === 'soft_ignored' &&
          result.status === 'paused_takeover' && result.preemptReason === 'voice_input_failed'))
    const strictRoute = expected ? 'joined_voice_direction' : phrase === '停止任务' ? 'exact_voice_stop' : 'llm_semantic'
    const passed = joined && prefixRetained && oldReply < onsetAt && actionCorrect && body.routeMode === strictRoute
    // Score exact and repeated prefixes against the original transcript
    // separately, without relaxing the historical joined-route assertion.
    const raw = transcript?.trim().replace(/[。！!.]$/u, '')
    const routeCorrect = !!upload && (expected
      ? (raw === phrase && body.routeMode === 'exact_voice_direction') ||
        (joined && raw === '改' + phrase && body.routeMode === 'joined_voice_direction')
      : body.routeMode === strictRoute && (phrase !== '停止任务' || raw === phrase))
    return { phrase, gap, offset, backgroundNoise, uploaded: !!upload, joined, transcript, route: body.routeMode, intent: body.intent,
      status: result.status, passed, actionCorrect, routeCorrect, staleAction, staleWrite,
      preemptReason: result.preemptReason, focused: state.focused, otherFocused: background.focused,
      preview, previewAt, previewReceived, previewAccepted, candidateAt, candidateReceived, candidateAccepted,
      replyDelay, oldReply, onsetAt,
      prefixRetained, uploadAt, recognized, firstInput, lastWrite, observations, focus: state.focus,
      values: state.values, inputs: state.inputEvents, otherInputs: background.inputEvents, actions: desktop.dispatches,
      scope: 'Huihui, offline SenseVoice, scripted ignore and visual decisions, isolated Chrome. Times in ms from PCM start.' }
  } finally {
    clearTimeout(timer)
    obsolete.resolve()
    finish.resolve()
    server?.dispose()
    await engine.dispose()
    await desktop.close()
  }
}
