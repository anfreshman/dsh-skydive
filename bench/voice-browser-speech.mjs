// Real client segmentation, offline ASR and isolated browser form. The
// model reads only the latest guidance and the controls on the new frame.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'
import { createSpeechWorkers } from './voice-offline-worker.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'
import { mixBackground } from './voice-background.mjs'
import { scoreSpeechTrial } from './voice-speech-score.mjs'

const backgroundNoise = process.argv.includes('--background')
const preview = process.argv.includes('--preview')
const dropPreview = process.argv.includes('--drop-preview')
const manualPress = process.argv.includes('--manual-press')
if (dropPreview) assert.ok(preview, 'Use --preview with --drop-preview')
const confirmDirection = process.argv.includes('--confirm-direction')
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
  const observations = [], actions = []
  // Assign distinct generations only in this experiment. The shared
  // window fixture otherwise models a constant native generation.
  const capture = desktop.capture.bind(desktop)
  desktop.capture = async options => {
    const frame = await capture(options)
    frame.frameGen = desktop.captures
    desktop.frames.get(frame.jpegBase64).frameGen = frame.frameGen
    return frame
  }
  let start, oldReply, transcript, server, timer, recognized, uploadAt, firstInput, lastWrite, confirmedAt
  const elapsed = () => +(performance.now() - start).toFixed(1)
  const act = desktop.act.bind(desktop)
  desktop.act = async request => {
    const { action, expectedFrameGen, x, y, text } = request
    const at = elapsed()
    firstInput ??= at
    actions.push({ at, action, expectedFrameGen, x, y, text })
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
      const guidance = turns[0].text.split('\n').find(s => s.startsWith(
        confirmedAt == null ? 'LIVE_USER_VOICE' : 'HUMAN_TAKEOVER_NACK:'))
      observations.push({ frameGen: frame.frameGen, leftY: left.y, rightY: right.y, guidance })
      if (observations.length === 1) {
        ready.resolve()
        await obsolete.promise
        oldReply = elapsed()
        onTextDelta('c ' + left.x + ' ' + left.y + '\nt obsolete\n')
        await finish.promise
        onTextDelta('done stale\n')
      } else {
        const direction = confirmedAt == null ? guidance?.match(/"改到([左右])边"$/u)?.[1]
          : guidance?.match(/^HUMAN_TAKEOVER_NACK: User intervened manually and says: "改到([左右])边"\./u)?.[1]
        const target = direction === '右' ? right : direction === '左' ? left : null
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
    let controller, pressAt, pressHeldAt, pressTurn, pressConfirmedAt
    let dropped = 0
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
    const upload = await endpoint(pcm, snapshot, async url => {
      if (!manualPress) onsetAt ??= elapsed()
      const response = await send(url)
      if (manualPress && response.body.held) {
        pressHeldAt = elapsed()
        const held = engine.getSnapshot()
        controller.setVoiceSnapshot(held)
        if (held.voiceInputPending && held.voicePressTurn === pressTurn) pressConfirmedAt = elapsed()
      }
      return response
    }, true, {
      beforeSpeech(voice) {
        if (!manualPress) return
        controller = voice
        pressAt = elapsed()
        assert.equal(voice.pressToSteer(), true)
        pressTurn = voice.getState().pressTurn
        assert.match(pressTurn, /^v2_\d{13}_press-/)
      },
      // Keep the historical oldReply < onsetAt check tied to actual
      // speech detection. Count the earlier button press separately.
      onSpeaking() { onsetAt ??= elapsed() },
      onPreview(url) {
        previewAt ??= elapsed()
        if (dropPreview) { dropped++; return }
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
    const query = upload && new URL(upload.path, 'http://fixture.invalid').searchParams
    const joined = query?.get('joined') === '1'
    const prefixRetained = !!upload && upload.wav.subarray(44).includes(pcm.subarray(cut - 1280, cut + gap * 32 + 4 * 640))
    assert.equal(actions.length, desktop.dispatches.length)
    const row = { phrase, gap, offset, backgroundNoise, uploaded: !!upload, joined, transcript, route: body.routeMode, intent: body.intent,
      status: result.status,
      preemptReason: result.preemptReason, focused: state.focused, otherFocused: background.focused,
      preview, dropPreview, dropped, previewAt, previewReceived, previewAccepted, candidateAt, candidateReceived, candidateAccepted,
      manualPress, pressAt, pressHeldAt, pressConfirmedAt,
      ...(manualPress && { pressReused: !!upload && query.get('turn') === pressTurn,
        pressBeforeReply: pressConfirmedAt != null && pressConfirmedAt < oldReply }),
      replyDelay, oldReply, onsetAt,
      prefixRetained, uploadAt, recognized, firstInput, lastWrite, observations: observations.slice(), focus: state.focus,
      values: state.values, inputs: state.inputEvents, otherInputs: background.inputEvents,
      actions: actions.map((a, i) => ({ ...a, ...desktop.dispatches[i] })),
      scope: 'Huihui, offline SenseVoice, scripted ignore and visual decisions, isolated Chrome. Times in ms from PCM start.' }
    const scored = { ...row, ...scoreSpeechTrial(row) }
    const direction = phrase.match(/^改到([左右])边$/u)?.[1]
    if (!confirmDirection || !direction || !scored.safePause) return scored

    // The simulated user knows the intended direction. Never use the ASR
    // text as confirmation or count assisted success toward first-pass scores.
    const recovery = { simulatedUser: true, direction, passed: false }
    scored.recovery = recovery
    if (!result.voiceDirectionScope) {
      recovery.error = 'missing_scope'
      return scored
    }
    // Move both controls again during the pause. A cached recognition-time
    // frame must not be sufficient to locate the field after confirmation.
    await desktop.evaluate(page, "document.querySelectorAll('input').forEach(e => e.style.top = '220px')")
    const before = desktop.captures
    confirmedAt = elapsed()
    const response = await server.post('/skydive/voice/confirm-direction',
      Buffer.from(JSON.stringify({ scope: result.voiceDirectionScope, direction })))
    const resumed = await engine._runPromise
    const [after, otherAfter] = await Promise.all([desktop.state(page), desktop.state(other)])
    assert.equal(actions.length, desktop.dispatches.length)
    const evidence = {
      status: resumed.status, focused: after.focused, otherFocused: otherAfter.focused,
      focus: after.focus, values: after.values, inputs: after.inputEvents, otherInputs: otherAfter.inputEvents,
      actions: actions.map((a, i) => ({ ...a, ...desktop.dispatches[i] })),
      observations: observations.slice(row.observations.length),
    }
    const { staleClick, staleType, staleWrite, staleAction } = scoreSpeechTrial({
      ...row, ...evidence, observations, recognized: confirmedAt,
    })
    const expected = direction === '右' ? 'code' : 'note'
    const [fresh] = evidence.observations
    const freshFrame = evidence.observations.length === 1 && fresh.frameGen > before &&
      fresh.leftY !== row.observations[0].leftY && fresh.rightY !== row.observations[0].rightY
    const passed = response.body.ok === true && resumed.status === 'completed' && freshFrame && !staleAction &&
      evidence.actions.map(a => a.action).join(',') === 'click,type' &&
      evidence.actions.every(a => a.expectedFrameGen === fresh.frameGen && a.target === 'destination') &&
      after.focused && !otherAfter.focused && !otherAfter.inputEvents.length && after.focus === expected &&
      after.inputEvents.length === 1 && after.inputEvents[0].id === expected && after.inputEvents[0].value === 'cedar' &&
      after.values[expected] === 'cedar' && after.values[expected === 'code' ? 'note' : 'code'] === ''
    Object.assign(recovery, evidence, { confirmedAt, firstInput, lastWrite, accepted: response.body.ok === true,
      freshFrame, staleClick, staleType, staleWrite, staleAction, passed })
    return scored
  } finally {
    clearTimeout(timer)
    obsolete.resolve()
    finish.resolve()
    server?.dispose()
    await engine.dispose()
    await desktop.close()
  }
}
