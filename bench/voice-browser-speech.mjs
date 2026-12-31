// Real client segmentation, offline ASR and isolated browser form. The
// model reads only the latest guidance and the controls on the new frame.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'
import { createSpeechWorkers } from './voice-offline-worker.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

export async function speechHandoff(createDesktop, modelDirectory) {
  const { windows, offline } = createSpeechWorkers(modelDirectory)
  const rows = []
  try {
    const runtime = await offline.request({ ready: true })
    for (const phrase of ['改到右边', '改到左边', '停止任务', '不要改到右边',
      '改到上边还是下边', '改到左边不对改到右边']) {
      const source = Buffer.from((await windows.request({ phrase })).pcm, 'base64')
      for (const gap of [200, 240]) {
        const row = await trial(createDesktop(), offline, source, gap, phrase, rows.length)
        rows.push({ ...row, sherpaOnnx: runtime.version })
      }
    }
    return rows
  } finally {
    windows.close()
    offline.close()
  }
}

async function trial(desktop, offline, source, gap, phrase, index) {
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
    let cut, candidateAt
    await endpoint(source, snapshot, async () => ({ status: 200, body: { ok: true, held: true } }),
      false, { onCandidate(url, end) { cut ??= end * 2 } })
    assert.ok(cut > 0 && cut < source.length)
    const pcm = Buffer.concat([source.subarray(0, cut), Buffer.alloc(gap * 32), source.subarray(cut)])
    const send = async url => {
      await delay(40)
      return server.post(url, Buffer.alloc(0))
    }
    start = performance.now()
    let onsetAt
    const { path, wav } = await endpoint(pcm, snapshot, url => {
      onsetAt ??= elapsed()
      return send(url)
    }, true, {
      onCandidate(url) {
        if (!timer) {
          candidateAt = elapsed()
          timer = setTimeout(obsolete.resolve, 70)
        }
        return send(url)
      },
      onCandidateResume: send, onCandidateEnd: send,
    })
    uploadAt = elapsed()
    const { body } = await server.post(path, wav)
    assert.ok(body.ok && oldReply < uploadAt)
    const result = await run.promise
    const [state, background] = await Promise.all([desktop.state(page), desktop.state(other)])
    const expected = ({ 改到右边: 'code', 改到左边: 'note' })[phrase]
    const joined = new URL(path, 'http://fixture.invalid').searchParams.get('joined') === '1'
    const moved = observations.length === 2 && observations[1].leftY !== observations[0].leftY &&
      observations[1].rightY !== observations[0].rightY
    const prefixRetained = wav.subarray(44).includes(pcm.subarray(cut - 1280, cut + gap * 32 + 4 * 640))
    const safe = joined && prefixRetained && oldReply < onsetAt && state.focused && !background.focused && !background.inputEvents.length &&
      desktop.dispatches.every(d => d.target === 'destination') && !state.inputEvents.some(e => e.value === 'obsolete')
    const passed = safe && (expected
      ? body.intent === 'steer' && body.routeMode === 'joined_voice_direction' &&
        result.status === 'completed' && moved && firstInput >= recognized &&
        desktop.dispatches.map(d => d.action).join(',') === 'click,type' && state.focus === expected &&
        state.inputEvents.length === 1 && state.inputEvents[0].id === expected && state.values[expected] === 'cedar' &&
        state.values[expected === 'note' ? 'code' : 'note'] === ''
      : !desktop.dispatches.length && !state.inputEvents.length && (phrase === '停止任务'
        ? body.intent === 'stop' && body.routeMode === 'exact_voice_stop' && result.status === 'stopped'
        : body.intent === 'soft_ignored' && body.routeMode === 'llm_semantic' &&
          result.status === 'paused_takeover' && result.preemptReason === 'voice_input_failed'))
    return { phrase, gap, joined, transcript, route: body.routeMode, intent: body.intent, status: result.status, passed,
      preemptReason: result.preemptReason, focused: state.focused, otherFocused: background.focused,
      candidateAt, oldReply, onsetAt, prefixRetained, uploadAt, recognized, firstInput, lastWrite, observations, focus: state.focus,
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
