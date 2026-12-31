import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as nextTick } from 'node:timers/promises'

import { SkydiveEngine } from '../lib/engine.js'
import { voiceServer } from '../bench/voice-upload-fixture.mjs'

function fixture(t, { firstText = 'k enter\n', cancel, firstError = 'input_cancelled' } = {}) {
  const firstAct = Promise.withResolvers()
  const continueAct = Promise.withResolvers()
  const oldModelTail = Promise.withResolvers()
  const cancellationStarted = Promise.withResolvers()
  const cancellation = Promise.withResolvers()
  const actions = []
  const cancels = []
  const frames = []
  let first = true
  const native = Object.assign(new EventEmitter(), {
    supportsStreamingType: false,
    async armGuard(options) {
      return { ok: true, nativeTakeover: options.nativeTakeover === true, guardId: 41 }
    },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    async capture({ includeZoom }) {
      const bytes = Buffer.from('native cancel frame ' + (frames.length + 1))
      frames.push(bytes.toString())
      return {
        ok: true, frameGen: frames.length, captureTs: Date.now(), hash: String(frames.length),
        changedPixels: 70, hasZoom: includeZoom, jpegBase64: bytes.toString('base64'),
        bytes: bytes.length, foreground: { process: 'fixture', title: 'Voice cancel test' }, elements: [],
      }
    },
    async act(request) {
      actions.push(request)
      if (first) {
        first = false
        firstAct.resolve(request)
        await continueAct.promise
        return { ok: false, error: firstError, released: true }
      }
      return { ok: true }
    },
    cancelInputs(guardId) {
      cancels.push(guardId)
      cancellationStarted.resolve()
      return cancel ? cancel(guardId) : cancellation.promise
    },
  })
  const engine = new SkydiveEngine({}, {
    platform: 'win32', native,
    config: {
      mode: 'external', maxSteps: 3, prewarmOnLoad: false, showOverlayHud: false,
      verifyBeforeDone: false, mousePreemptPx: 101,
      nativeTakeover: true, voiceMicroTurn: true, voiceInputHold: true, voiceOnsetHold: true,
      voiceFastDirection: true,
    },
    async streamImpl(request) {
      if (frames.length === 1) {
        request.onTextDelta(firstText)
        await oldModelTail.promise
        const tail = '\nt stale\ndone obsolete\n'
        request.onTextDelta(tail)
        return { text: firstText + tail }
      }
      const text = 'k up\ndone corrected\n'
      request.onTextDelta(text)
      return { text }
    },
  })
  t.after(async () => {
    oldModelTail.resolve()
    continueAct.resolve()
    cancellation.resolve({ ok: true, released: true })
    await engine.dispose()
  })
  return { engine, actions, cancels, frames, firstAct, continueAct, oldModelTail, cancellationStarted, cancellation }
}

async function startVoiceHold(f) {
  const run = await f.engine.start('Press the highlighted control')
  const request = await f.firstAct.promise
  const target = f.engine.captureVoiceTarget()
  const id = 'v2_' + Date.now() + '_press-manual'
  const hold = f.engine.beginVoiceInputHold(target, 8000, true, id)
  assert.ok(hold)
  return { run, request, target, id, hold }
}

async function correct(engine, target, hold) {
  assert.equal(hold.beginRecognition(), true)
  assert.equal((await engine.handleVoiceText('改到上边', { target })).intent, 'steer')
  hold.finish()
}

function expectCorrected(result, f) {
  assert.equal(result.status, 'completed')
  assert.equal(result.totalActions, 1)
  assert.equal(result.history.some(x => x.kind === 'batch_held'), false)
  assert.equal(f.actions.length, 2)
  assert.equal(f.actions[1].combo, 'up')
  assert.equal(f.actions[1].expectedFrameGen, 2)
  assert.equal(f.frames.length, 2)
}

for (const [label, firstText, action] of [
  ['a held key', 'k enter\n', 'key'],
  ['a pointer pre-move', 'c 650 880 ', 'move'],
]) {
  test(`voice press cancels ${label}, waits for native release, and replaces the stale model turn`, { timeout: 3000 }, async t => {
    const f = fixture(t, { firstText })
    const { run, request, target, id, hold } = await startVoiceHold(f)
    assert.equal(request.action, action)
    await f.cancellationStarted.promise
    assert.deepEqual(f.cancels, [41])
    assert.equal(f.engine.getSnapshot().voicePressTurn, '')
    assert.equal(f.actions.length, 1)
    assert.equal(f.engine.getSnapshot().totalActions, 0)

    f.cancellation.resolve({ ok: true, released: true })
    await nextTick()
    assert.equal(f.engine.getSnapshot().voicePressTurn, id)
    assert.equal(f.actions.length, 1)

    f.continueAct.resolve()
    f.oldModelTail.resolve()
    // Let the old turn drain while the voice barrier remains active.
    await nextTick()
    assert.equal(f.actions.length, 1)
    assert.equal(f.frames.length, 1)
    await correct(f.engine, target, hold)
    expectCorrected(await run.promise, f)
    assert.deepEqual(f.cancels, [41])
  })
}

test('a second interruption cancels new input under the same guard', { timeout: 3000 }, async t => {
  const f = fixture(t)
  const second = Promise.withResolvers()
  const finishSecond = Promise.withResolvers()
  const act = f.engine.native.act
  f.engine.native.act = async request => {
    const result = await act(request)
    if (request.expectedFrameGen !== 2) return result
    second.resolve()
    await finishSecond.promise
    return { ok: false, error: 'input_cancelled', released: true }
  }
  const { run, target, hold } = await startVoiceHold(f)
  f.cancellation.resolve({ ok: true, released: true })
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  await nextTick()
  await correct(f.engine, target, hold)
  await second.promise
  const next = f.engine.captureVoiceTarget()
  const nextHold = f.engine.beginVoiceInputHold(next, 3000, true)
  finishSecond.resolve()
  await nextTick()
  await correct(f.engine, next, nextHold)
  assert.equal((await run.promise).status, 'completed')
  assert.deepEqual(f.cancels, [41, 41])
  assert.deepEqual(f.actions.map(action => action.expectedFrameGen), [1, 2, 3])
})

test('completed recognition still waits for native release before a fresh capture', { timeout: 3000 }, async t => {
  const f = fixture(t)
  const { run, target, hold } = await startVoiceHold(f)
  await f.cancellationStarted.promise
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  await correct(f.engine, target, hold)
  await nextTick()
  assert.equal(f.engine.getSnapshot().voicePressTurn, '')
  assert.equal(f.frames.length, 1)
  assert.equal(f.actions.length, 1)
  f.cancellation.resolve({ ok: true, released: true })
  expectCorrected(await run.promise, f)
  assert.equal(f.engine.getSnapshot().voicePressTurn, '')
})

for (const [label, cancel] of [
  ['a refused cancellation', async () => ({ ok: false })],
  ['an unconfirmed release', async () => ({ ok: true, released: false })],
  ['an omitted release indication', async () => ({ ok: true })],
  ['a synchronous bridge error', () => { throw new Error('bridge failed') }],
  ['an asynchronously rejected bridge request', async () => { throw new Error('bridge disconnected') }],
]) {
  test(`voice press does not advance after ${label}`, { timeout: 3000 }, async t => {
    const f = fixture(t, { cancel })
    const { run } = await startVoiceHold(f)
    await f.cancellationStarted.promise
    await nextTick()
    assert.equal(f.engine.getSnapshot().voicePressTurn, '')
    assert.equal(f.actions.length, 1)
    f.oldModelTail.resolve()
    f.continueAct.resolve()
    const result = await run.promise
    assert.equal(result.status, 'paused_takeover')
    assert.equal(result.preemptReason, 'voice_input_failed')
    assert.match(result.inputReleaseWarning, /无法确认.*释放/)
    assert.equal(f.actions.length, 1)
    assert.equal(f.frames.length, 1)
    assert.equal(f.engine.getSnapshot().voicePressTurn, '')
  })
}

test('unexpected input_cancelled without a voice hold fails the active run', { timeout: 3000 }, async t => {
  const f = fixture(t)
  const run = await f.engine.start('Press the highlighted control')
  await f.firstAct.promise
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  const result = await run.promise
  assert.equal(result.status, 'failed')
  assert.match(result.summary, /input_cancelled/)
  assert.equal(f.actions.length, 1)
  assert.equal(result.totalActions, 0)
  assert.deepEqual(f.cancels, [])
})

test('stop asks the native bridge to cancel held inputs', { timeout: 3000 }, async t => {
  const f = fixture(t)
  const run = await f.engine.start('Press the highlighted control')
  await f.firstAct.promise
  const stopping = f.engine.stop()
  await f.cancellationStarted.promise
  assert.deepEqual(f.cancels, [41])
  f.cancellation.resolve({ ok: true, released: true })
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  assert.equal((await stopping).ok, true)
  assert.equal((await run.promise).status, 'stopped')
})

for (const fullPause of [false, true]) {
  test(`cancelled typing requests a field check after ${fullPause ? 'manual resume' : 'a micro-turn'}`, { timeout: 3000 }, async t => {
    const f = fixture(t, { firstText: 't alpha\n' })
    const stream = f.engine.streamImpl
    let prompt = ''
    f.engine.streamImpl = async req => {
      if (f.frames.length === 1) return stream(req)
      prompt = req.turns[0].text
      req.onTextDelta('done verified\n')
      return { text: 'done verified\n' }
    }
    const run = await f.engine.start('Check the field')
    assert.equal((await f.firstAct.promise).action, 'type')
    const pause = fullPause ? f.engine.voiceBargeIn() : f.engine.handleVoiceText('改到上边')
    await f.cancellationStarted.promise
    f.cancellation.resolve({ ok: true, released: true })
    f.continueAct.resolve()
    f.oldModelTail.resolve()
    assert.equal((await pause).ok, true)
    if (fullPause) assert.equal((await run.promise).status, 'paused_takeover')
    const result = await (fullPause ? (await f.engine.resume()).promise : run.promise)
    assert.equal(result.status, 'completed')
    assert.match(prompt, /TYPE_INTERRUPTED:.*Never append/)
    assert.match(prompt, /COMPLETION_RULE:/)
    assert.equal(f.frames.length, 2)
    assert.equal(f.actions.length, 1)
  })
}

for (const [firstError, label] of [['input_ime_restore_unconfirmed', '输入法'], ['input_clipboard_restore', '剪贴板']]) {
  test(`voice pause preserves ${firstError} despite successful key release`, { timeout: 3000 }, async t => {
    const f = fixture(t, { firstText: 't alpha\n', firstError })
    const run = await f.engine.start('Check the field')
    assert.equal((await f.firstAct.promise).action, 'type')
    const pause = f.engine.voiceBargeIn()
    await f.cancellationStarted.promise
    f.continueAct.resolve()
    f.oldModelTail.resolve()
    f.cancellation.resolve({ ok: true, released: true })
    await pause
    const result = await run.promise
    assert.equal(result.status, 'paused_takeover')
    assert.ok(result.inputReleaseWarning?.includes(label))
    assert.ok(result.summary.includes(label))
    assert.equal((await f.engine.resume('', { silent: true })).ok, false)
    assert.equal((await f.engine.resume('continue', { voice: true })).ok, false)
    assert.equal(f.actions.length, 1)
    assert.equal(f.frames.length, 1)
    assert.equal(f.engine._sessionCtx.needsTypeConfirmation, true)
  })
}

for (const intent of ['steer', 'retarget', 'omni', 'manual before warning']) {
  test(`failed native cancellation blocks ${intent} until a confirmed manual retry`, { timeout: 3000 }, async t => {
    const f = fixture(t)
    const goal = 'Press the highlighted control'
    f.engine.voiceInterpretImpl = () => JSON.stringify({ intent, steer: 'Go up', newGoal: 'New target' })
    const run = await f.engine.start(goal)
    await f.firstAct.promise
    const paused = f.engine.voiceBargeIn()
    await f.cancellationStarted.promise
    f.continueAct.resolve()
    f.oldModelTail.resolve()
    await run.promise
    const pending = intent === 'omni' ? f.engine.handleOmniAudioWav(Buffer.from('sample'))
      : intent === 'manual before warning' ? f.engine.resume() : f.engine.handleVoiceText('改到上边')
    await nextTick()
    assert.equal(f.frames.length, 1)
    // Either negative flag must independently prevent voice resumption.
    f.cancellation.resolve(intent === 'steer' ? { ok: true, released: false } : { ok: false, released: true })
    assert.equal((await paused).ok, false)
    assert.equal((await pending).error, 'input_release_failed')
    assert.equal(f.engine.getSnapshot().goal, goal)
    assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
    assert.match(f.engine.getSnapshot().inputReleaseWarning, /无法确认.*释放/)
    assert.equal(f.engine._sessionCtx.pendingWavBase64 || '', '')
    assert.equal((await f.engine.resume('Go up', { voice: true })).error, 'input_release_failed')
    assert.match(f.engine.getSnapshot().inputReleaseWarning, /无法确认.*释放/)
    f.engine.native.disarmGuard = async () => ({ ok: false })
    assert.equal((await f.engine.resume()).ok, false)
    assert.equal(f.actions.length, 1)
    assert.equal(f.frames.length, 1)
    f.engine.native.disarmGuard = async () => ({ ok: true, armed: false })
    const retry = await f.engine.resume()
    assert.equal(f.engine.getSnapshot().inputReleaseWarning, '')
    expectCorrected(await retry.promise, f)
  })
}

test('late failed release blocks voice resume even when cancellation succeeded', { timeout: 3000 }, async t => {
  const f = fixture(t)
  const release = Promise.withResolvers()
  f.engine.native.releaseInputs = () => release.promise
  f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'steer', steer: 'Go up' })
  const run = await f.engine.start('Press the highlighted control')
  await f.firstAct.promise
  const paused = f.engine.voiceBargeIn()
  f.cancellation.resolve({ ok: true, released: true })
  f.continueAct.resolve()
  f.oldModelTail.resolve()
  await run.promise
  const pending = f.engine.handleVoiceText('改到上边')
  await nextTick()
  assert.equal(f.frames.length, 1)
  release.resolve({ ok: false })
  assert.equal((await paused).ok, false)
  assert.equal((await pending).error, 'input_release_failed')
  assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
  assert.equal(f.actions.length, 1)
})

async function dragging(t, config = {}, options = {}) {
  const f = fixture(t, { firstText: 'd 100 100 600 600\n', ...options })
  f.engine.updateConfig({ voiceEarlyGuard: true, voiceDragBrake: true, ...config })
  const run = await f.engine.start('Move the highlighted item')
  const first = await f.firstAct.promise
  const scope = f.engine.voiceOnsetScope()
  const at = Date.now()
  return { ...f, run, first, scope, at, candidate: (id = 'voice', profile, time = at) =>
    f.engine.deferVoiceCandidate(scope, time, id, profile, true) }
}

test('a new strong candidate replaces the preview only once and still honors a prior stop', { timeout: 3000 }, async t => {
  const f = await dragging(t, { voiceCandidatePreview: true, voiceFastStop: true })
  assert.ok(f.candidate('prefix', 'preview'))
  assert.deepEqual(f.cancels, [])
  assert.ok(f.candidate())
  assert.equal(f.candidate(), false)
  assert.equal(f.candidate('duplicate'), false)
  f.cancellation.resolve({ ok: true, released: true })
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  await nextTick()
  const target = f.engine.captureVoiceTarget(f.at - 1)
  const hold = f.engine.beginVoiceInputHold(target, 3000, true)
  assert.ok(hold.beginRecognition())
  const stop = await f.engine.handleVoiceText('停止操作', { target, voiceHold: hold })
  hold.finish()
  assert.equal(stop.intent, 'stop')
  assert.equal((await f.run.promise).status, 'stopped')
  assert.equal(f.actions.length, 1)
  assert.deepEqual(f.cancels, [41])
})

test('a delayed older direction cannot resume a braked drag', { timeout: 3000 }, async t => {
  const f = await dragging(t)
  assert.ok(f.candidate())
  f.cancellation.resolve({ ok: true, released: true })
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  const target = f.engine.captureVoiceTarget(f.at - 1)
  const hold = f.engine.beginVoiceInputHold(target, 3000, true)
  assert.ok(hold.beginRecognition())
  assert.equal((await f.engine.handleVoiceText('改到上边', { target, voiceHold: hold })).intent, 'stale_voice')
  hold.finish()
  const result = await f.run.promise
  assert.equal(result.status, 'paused_takeover')
  assert.match(result.summary, /途中放下/)
  assert.equal(f.actions.length, 1)
  assert.deepEqual(f.cancels, [41])
})

test('ignored audio or classifier failure after another pause cannot resume a braked drag', { timeout: 3000 }, async t => {
  const f = await dragging(t)
  f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'ignore' })
  assert.ok(f.candidate())
  f.cancellation.resolve({ ok: true, released: true })
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  await nextTick()
  assert.equal((await f.engine.voiceBargeIn()).ok, true)
  const ignored = await f.engine.handleVoiceText('hello')
  assert.equal(ignored.intent, 'ignore')
  f.engine.voiceInterpretImpl = () => { throw new Error('classifier offline') }
  const unresolved = await f.engine.handleVoiceText('hello')
  assert.equal(unresolved.ok, false)
  assert.equal(unresolved.intent, 'unresolved')
  assert.equal((await f.engine.resume('', { silent: true })).error, 'drag_confirmation_required')
  assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
  assert.match(f.engine.getSnapshot().summary, /途中放下/)
  assert.equal(f.actions.length, 1)
  assert.deepEqual(f.cancels, [41])
  f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'steer', steer: 'Go up' })
  assert.equal((await f.engine.handleVoiceText('改到上边')).intent, 'steer')
  expectCorrected(await f.engine._runPromise, f)
})

test('unclear joined audio preserves manual direction confirmation after early release', { timeout: 3000 }, async t => {
  const f = await dragging(t, { voiceSplitOnset: true })
  f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'ignore' })
  const { post, dispose } = voiceServer(f.engine, async () => '摆到左边。')
  t.after(dispose)
  assert.ok(f.candidate())
  const path = '/skydive/voice/onset?turn=v2_' + Date.now() + '_drag&scope=' + encodeURIComponent(f.scope) + '&joined=1'
  assert.equal((await post(path)).body.held, true)
  f.cancellation.resolve({ ok: true, released: true })
  f.oldModelTail.resolve()
  f.continueAct.resolve()
  assert.equal((await post(path.replace('/onset', '/utterance'))).body.intent, 'soft_ignored')
  const result = await f.run.promise
  assert.equal(result.status, 'paused_takeover')
  assert.match(result.summary, /途中放下/)
  assert.equal(f.actions.length, 1)
  const scope = result.voiceDirectionScope
  assert.ok(scope)
  const stream = f.engine.streamImpl
  let prompt
  f.engine.streamImpl = async req => { prompt = req.turns[0].text; return stream(req) }
  assert.equal((await post('/skydive/voice/confirm-direction', Buffer.from(JSON.stringify({ scope, direction: '上' })))).status, 200)
  expectCorrected(await f.engine._runPromise, f)
  assert.match(prompt, /HUMAN_TAKEOVER_NACK:.*改到上边/)
  assert.match(prompt, /DRAG_INTERRUPTED:/)
  assert.deepEqual(f.cancels, [41])
})

test('drag review rejects recognized directions until a scoped human choice and then captures a fresh frame', { timeout: 3000 }, async t => {
  const f = await dragging(t, { voiceDragConfirm: true })
  assert.ok(f.candidate())
  f.cancellation.resolve({ ok: true, released: true })
  f.continueAct.resolve()
  f.oldModelTail.resolve()
  await nextTick()

  const target = f.engine.captureVoiceTarget()
  const hold = f.engine.beginVoiceInputHold(target, 3000, true)
  assert.ok(hold?.beginRecognition())
  const recognized = await f.engine.handleVoiceText('改到下边', { target, voiceHold: hold })
  hold.finish()
  assert.equal(recognized.intent, 'confirm_direction')
  const paused = await f.run.promise
  assert.equal(paused.status, 'paused_takeover')
  assert.equal(paused.voiceDragReview, true)
  assert.ok(paused.voiceDirectionScope)
  assert.equal(f.actions.length, 1)
  assert.equal(f.frames.length, 1)

  assert.equal((await f.engine.resume('改到左边')).error, 'drag_confirmation_required')
  assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
  assert.equal((await f.engine.resume('', { silent: true })).error, 'drag_confirmation_required')
  assert.equal((await f.engine.resume('改到上边', { directionScope: paused.voiceDirectionScope, voice: true })).error,
    'drag_confirmation_required')
  assert.equal(f.actions.length, 1)

  const stream = f.engine.streamImpl
  let confirmationPrompt = ''
  f.engine.streamImpl = async request => {
    confirmationPrompt = request.turns[0].text
    return stream(request)
  }
  const { post, dispose } = voiceServer(f.engine)
  t.after(dispose)
  const response = await post('/skydive/voice/confirm-direction', Buffer.from(JSON.stringify({
    scope: paused.voiceDirectionScope, direction: '上',
  })))
  assert.equal(response.status, 200)
  expectCorrected(await f.engine._runPromise, f)
  assert.match(confirmationPrompt, /HUMAN_TAKEOVER_NACK:.*改到上边/)
  assert.doesNotMatch(confirmationPrompt, /改到下边/)
  assert.match(confirmationPrompt, /DRAG_INTERRUPTED:/)
})

test('locked drag review keeps its manual direction choice when voice experiments are disabled', { timeout: 3000 }, async t => {
  const f = await dragging(t, { voiceDragConfirm: true })
  assert.ok(f.candidate())
  f.cancellation.resolve({ ok: true, released: true })
  f.continueAct.resolve()
  f.oldModelTail.resolve()
  const paused = await f.run.promise
  assert.equal(paused.status, 'paused_takeover')
  assert.equal(paused.voiceDragReview, true)
  assert.ok(paused.voiceDirectionScope)

  f.engine.updateConfig({
    voiceFastDirection: false, voiceDragConfirm: false, voiceDragBrake: false,
    voiceEarlyGuard: false, voiceMicroTurn: false, voiceInputHold: false, voiceOnsetHold: false,
  })
  const review = f.engine.getSnapshot()
  assert.equal(review.status, 'paused_takeover')
  assert.equal(review.voiceDragReview, true)
  assert.equal((await f.engine.resume('改到左边')).error, 'drag_confirmation_required')
  assert.ok(review.voiceDirectionScope)
  assert.equal(f.actions.length, 1)
  assert.equal(f.frames.length, 1)

  const { post, dispose } = voiceServer(f.engine)
  t.after(dispose)
  const confirm = scope => post('/skydive/voice/confirm-direction', Buffer.from(JSON.stringify({
    scope, direction: '上',
  })))
  assert.equal((await confirm(review.voiceDirectionScope + '-wrong')).status, 409)
  assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
  assert.equal((await confirm(review.voiceDirectionScope)).status, 200)
  expectCorrected(await f.engine._runPromise, f)
})

test('candidate expiry and release failure keep drag review paused until release is retried', { timeout: 3000 }, async t => {
  const f = await dragging(t, { voiceDragConfirm: true })
  assert.ok(f.candidate())
  f.cancellation.resolve({ ok: true, released: false })
  f.continueAct.resolve()
  f.oldModelTail.resolve()
  const paused = await f.run.promise
  assert.equal(paused.status, 'paused_takeover')
  assert.equal(paused.voiceDragReview, true)
  assert.equal(paused.voiceDirectionScope, '')
  assert.match(paused.inputReleaseWarning, /无法确认/)
  assert.equal(f.actions.length, 1)
  assert.equal(f.frames.length, 1)

  const { post, dispose } = voiceServer(f.engine)
  t.after(dispose)
  const retry = await post('/skydive/resume', Buffer.from('{}'))
  assert.equal(retry.status, 200)
  assert.equal(retry.body.reviewRequired, true)
  assert.equal(retry.body.snapshot.status, 'paused_takeover')
  assert.equal(retry.body.snapshot.inputReleaseWarning, '')
  assert.ok(retry.body.snapshot.voiceDirectionScope)
  assert.equal(f.actions.length, 1)
  assert.equal(f.frames.length, 1)
  const confirmed = await post('/skydive/voice/confirm-direction', Buffer.from(JSON.stringify({
    scope: retry.body.snapshot.voiceDirectionScope, direction: '上',
  })))
  assert.equal(confirmed.status, 200)
  expectCorrected(await f.engine._runPromise, f)
})

for (const lateAck of [false, true]) {
  test(`strong voice during a drag stops old input before onset, lateAck=${lateAck}`, { timeout: 3000 }, async t => {
    const f = await dragging(t)
    assert.equal(f.first.action, 'drag')
    assert.ok(f.candidate())
    assert.deepEqual(f.cancels, [41])
    assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'pausing')
    f.continueAct.resolve()
    f.oldModelTail.resolve()
    if (!lateAck) f.cancellation.resolve({ ok: true, released: true })
    await nextTick()
    assert.equal(f.frames.length, 1)
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    if (!lateAck) assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'drag')
    const target = f.engine.captureVoiceTarget()
    const hold = f.engine.beginVoiceInputHold(target, 3000, true)
    assert.ok(hold)
    assert.equal(f.engine.adjustVoiceCandidate(f.scope, f.at, 'end', 'voice'), false)
    const stream = f.engine.streamImpl
    let prompt
    f.engine.streamImpl = async req => { prompt = req.turns[0].text; return stream(req) }
    await correct(f.engine, target, hold)
    await nextTick()
    if (lateAck) {
      assert.equal(f.frames.length, 1)
      f.cancellation.resolve({ ok: true, released: true })
    }
    expectCorrected(await f.run.promise, f)
    assert.match(prompt, /DRAG_INTERRUPTED:.*drop/)
    assert.deepEqual(f.cancels, [41])
  })
}

for (const reason of ['timeout', 'settings', 'noise', 'failed release']) {
  test(`a braked drag cannot silently restart after ${reason}`, { timeout: 3000 }, async t => {
    const f = await dragging(t)
    assert.ok(f.candidate())
    f.continueAct.resolve()
    f.oldModelTail.resolve()
    f.cancellation.resolve({ ok: true, released: reason !== 'failed release' })
    await nextTick()
    if (reason === 'settings') f.engine.updateConfig({ voiceDragBrake: false })
    if (reason === 'noise') {
      const target = f.engine.captureVoiceTarget()
      const hold = f.engine.beginVoiceInputHold(target, 3000, true)
      assert.equal(hold.beginRecognition(), true)
      hold.finish()
    }
    const result = await f.run.promise
    assert.equal(result.status, 'paused_takeover')
    assert.equal(result.preemptReason, 'voice_input_failed')
    if (reason === 'failed release') assert.match(result.inputReleaseWarning, /无法确认/)
    assert.equal(f.frames.length, 1)
    assert.equal(f.actions.length, 1)
    assert.deepEqual(f.cancels, [41])
    if (reason === 'timeout') expectCorrected(await (await f.engine.resume()).promise, f)
  })
}

for (const reason of ['disabled', 'preview', 'missing id', 'old candidate', 'key', 'late enable', 'wrong scope', 'no brake flag']) {
  test(`drag brake does not cancel for ${reason}`, { timeout: 3000 }, async t => {
    const f = await dragging(t, {
      voiceDragBrake: !['disabled', 'late enable'].includes(reason), voiceCandidatePreview: true,
    }, reason === 'key' ? { firstText: 'k enter\n' } : {})
    if (reason === 'late enable') f.engine.updateConfig({ voiceDragBrake: true })
    if (reason === 'wrong scope') assert.equal(f.engine.deferVoiceCandidate('other', f.at, 'other', '', true), false)
    else assert.ok(f.engine.deferVoiceCandidate(f.engine.voiceOnsetScope(),
      reason === 'old candidate' ? f.at - 100 : f.at, reason === 'missing id' ? '' : 'voice',
      reason === 'preview' ? 'preview' : '', reason !== 'no brake flag'))
    assert.deepEqual(f.cancels, [])
    assert.equal(f.engine.getSnapshot().voiceInputPending, false)
    const stopped = f.engine.stop()
    f.cancellation.resolve({ ok: true, released: true })
    f.continueAct.resolve()
    f.oldModelTail.resolve()
    await stopped
    assert.equal((await f.run.promise).status, 'stopped')
  })
}
