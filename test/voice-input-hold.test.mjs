import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from '../bench/voice-micro-turn.mjs'
import { postVoice, voiceServer } from '../bench/voice-upload-fixture.mjs'

const options = { timeout: 3000 }
function setup(t, opts = {}) {
  const f = fixture({ enabled: true, ...opts })
  const { engine } = f
  t.after(async () => {
    f.tail.resolve('')
    await engine.dispose()
  })
  assert.equal(engine.getConfig().voiceInputHold, false)
  assert.equal(engine.updateConfig({ voiceInputHold: 'true' }).voiceInputHold, false)
  engine.updateConfig({ voiceInputHold: true, voiceFastStop: true, voiceFastDirection: true })
  return f
}

async function pending(engine, bytes) {
  const started = Promise.withResolvers()
  const text = Promise.withResolvers()
  const reply = postVoice(engine, (_, signal) => {
    started.resolve(signal)
    return text.promise // Intentionally ignores cancellation.
  }, bytes)
  const signal = await started.promise
  return { signal, reply, resolve: text.resolve, reject: text.reject }
}

function onsetUrl(id, scope, cancel = false) {
  return '/skydive/voice/onset?turn=' + encodeURIComponent(id) +
    '&scope=' + encodeURIComponent(scope) + (cancel ? '&cancel=1' : '')
}

async function candidateTask(t, opts = {}, config = {}) {
  const f = setup(t, opts)
  const { engine } = f
  assert.equal(engine.getConfig().voiceEarlyGuard, false)
  assert.equal(engine.getConfig().voiceCandidatePreview, false)
  assert.equal(engine.updateConfig({ voiceCandidatePreview: 'true' }).voiceCandidatePreview, false)
  assert.equal(engine.getConfig().voiceSplitOnset, false)
  assert.equal(engine.updateConfig({ voiceSplitOnset: 'true' }).voiceSplitOnset, false)
  assert.equal(engine.updateConfig({ voiceEarlyGuard: 'true' }).voiceEarlyGuard, false)
  engine.updateConfig({ voiceOnsetHold: true, voiceEarlyGuard: true, ...config })
  const server = voiceServer(engine, async () => '改到上边')
  t.after(server.dispose)
  const run = await engine.start('选择左边')
  await f.ready
  const scope = engine.voiceOnsetScope()
  const candidate = async (at = Date.now(), target = scope, id = 'current', profile = '') => {
    const url = '/skydive/voice/candidate?at=' + at + '&scope=' + encodeURIComponent(target) + '&id=' + id +
      (profile ? '&profile=' + profile : '')
    return (await server.post(url, Buffer.alloc(0))).body.deferred
  }
  const adjust = async (event, at, target = scope, id = 'current') => {
    const url = '/skydive/voice/candidate/' + event + '?at=' + at + '&scope=' + encodeURIComponent(target) + '&id=' + id
    const { body } = await server.post(url, Buffer.alloc(0))
    return event === 'end' ? body.released : body.extended
  }
  return { ...f, scope, candidate, adjust, post: server.post, done: run.promise }
}

for (const flag of ['voiceSplitOnset', 'voiceEarlyGuard', 'voiceOnsetHold', 'voiceInputHold', 'voiceMicroTurn']) {
  test('split onset requires ' + flag + ' at task start', options, async t => {
    const f = await candidateTask(t, {}, { voiceSplitOnset: true, [flag]: false })
    f.engine.updateConfig({ [flag]: true })
    assert.equal(f.engine.getSnapshot().voiceSplitOnsetEnabled, false)
    await f.engine.stop()
    await f.done
  })
}

test('disabling split onset invalidates the recording scope and releases the wait', options, async t => {
  const f = await candidateTask(t, {}, { voiceSplitOnset: true })
  assert.equal(f.engine.getSnapshot().voiceSplitOnsetEnabled, true)
  assert.equal(await f.candidate(), true)
  f.engine.updateConfig({ voiceSplitOnset: false })
  assert.notEqual(f.engine.voiceOnsetScope(), f.scope)
  assert.equal(f.engine.getSnapshot().voiceSplitOnsetEnabled, false)
  assert.equal(f.engine._sessionCtx.voiceCandidate, null)
  await f.engine.stop()
  await f.done
  assert.equal(f.engine.getSnapshot().voiceSplitOnsetEnabled, false)
})

for (const flag of ['voiceEarlyGuard', 'voiceOnsetHold', 'voiceInputHold', 'voiceMicroTurn']) {
  test('candidate requires ' + flag + ' at task start', options, async t => {
    const f = await candidateTask(t, {}, { [flag]: false })
    f.engine.updateConfig({ [flag]: true })
    assert.equal(await f.candidate(Date.now(), f.engine.voiceOnsetScope()), false)
    f.tail.resolve('k left\ndone original\n')
    assert.equal((await f.done).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['left'])
  })
}

test('a short sound delays input once without reporting a pause or invalidating the model', options, async t => {
  const f = await candidateTask(t)
  const now = Date.now()
  assert.equal(await f.candidate(now, 'other'), false)
  for (const at of [now - 200, now + 5000, 'invalid', '']) assert.equal(await f.candidate(at), false)
  assert.equal(await f.candidate(), true)
  const session = f.engine._sessionCtx
  const initial = session.voiceCandidate
  f.tail.resolve('k left\ndone original\n')
  await f.tailFinished
  await delay(15)
  assert.equal(await f.candidate(), false)
  assert.equal(session.voiceCandidate, initial)
  assert.deepEqual(f.actions, [])
  assert.equal(f.engine.getSnapshot().voiceInputPending, false)
  assert.equal(f.engine.getSnapshot().voiceProgress, null)
  assert.equal((await f.done).status, 'completed')
  assert.equal(session.voiceCandidate, null)
  assert.equal(f.calls.length, 1)
  assert.equal(f.captures(), 1)
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['left', 1]])
})

test('only matching silence can release a candidate and the original cooldown survives', options, async t => {
  const f = await candidateTask(t)
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  assert.equal(await f.adjust('end', at), false)
  assert.equal(await f.candidate(at), true)
  t.mock.timers.tick(179)
  assert.equal(await f.adjust('end', at), false)
  t.mock.timers.tick(1)
  assert.equal(await f.candidate(at, f.scope, 'duplicate'), false)
  for (const event of ['end', 'resume']) {
    assert.equal(await f.adjust(event, at, f.scope, 'duplicate'), false)
    assert.equal(await f.adjust(event, at, f.scope, ''), false)
    assert.equal(await f.adjust(event, at, 'other'), false)
    assert.equal(await f.adjust(event, at - 1), false)
    assert.equal(await f.adjust(event, 'invalid'), false)
  }
  assert.equal(await f.adjust('end', at), true)
  assert.equal(f.engine._sessionCtx.voiceCandidate, null)
  assert.equal(await f.adjust('end', at), false)
  assert.equal(await f.adjust('resume', at), false)
  assert.equal(await f.candidate(), false)
  t.mock.timers.reset()
  f.tail.resolve('k left\ndone original\n')
  assert.equal((await f.done).status, 'completed')
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['left', 1]])
  assert.equal(f.captures(), 1)
  assert.equal(f.calls.length, 1)
})

test('legacy candidates without an ID keep the fixed timeout', options, async t => {
  const f = await candidateTask(t)
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  assert.equal(await f.candidate(at, f.scope, ''), true)
  t.mock.timers.tick(180)
  assert.equal(await f.adjust('end', at, f.scope, ''), false)
  assert.equal(await f.adjust('resume', at), false)
  t.mock.timers.tick(19)
  assert.ok(f.engine._sessionCtx.voiceCandidate)
  t.mock.timers.tick(1)
  assert.equal(f.engine._sessionCtx.voiceCandidate, null)
  t.mock.timers.reset()
  f.tail.resolve('k left\ndone original\n')
  assert.equal((await f.done).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['left'])
})

for (const event of ['end', 'resume', 'lost']) {
  test('bounded tonal window with delayed notifications: ' + event, options, async t => {
    const f = await candidateTask(t)
    assert.equal(f.engine.getSnapshot().voiceCandidateVersion, 2)
    const at = Date.now()
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
    const send = time => f.candidate(time, f.scope, 'current', 'tonal')
    assert.equal(await send(at - 420), false)
    assert.equal(await f.adjust('resume', at), false)
    t.mock.timers.tick(40)
    assert.equal(await send(at), true)
    const original = f.engine._sessionCtx.voiceCandidate
    t.mock.timers.tick(219)
    assert.equal(await f.adjust('end', at), false)
    assert.equal(await f.adjust('resume', at, f.scope, 'other'), false)
    assert.equal(f.engine._sessionCtx.voiceCandidate, original)
    if (event === 'end') {
      t.mock.timers.tick(1)
      assert.equal(await f.adjust('end', at), true)
    } else {
      t.mock.timers.tick(160) // age 419 ms, one millisecond before the initial deadline
      if (event === 'resume') {
        assert.equal(await f.adjust('resume', at), true)
        assert.equal(await f.adjust('resume', at), false)
        assert.equal(await f.adjust('end', at), false)
        t.mock.timers.tick(40)
        assert.equal(await send(Date.now()), false)
      }
      assert.equal(f.engine._sessionCtx.voiceCandidate, original)
      t.mock.timers.tick(1)
    }
    assert.equal(f.engine._sessionCtx.voiceCandidate, null)
    assert.equal(await f.adjust('resume', at), false)
    t.mock.timers.reset()
    f.tail.resolve('k left\ndone original\n')
    assert.equal((await f.done).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['left'])
  })
}

test('a tonal resume delivered at age 380 ms extends the original candidate to 460 ms', options, async t => {
  const f = await candidateTask(t)
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  assert.equal(await f.candidate(at, f.scope, 'current', 'tonal'), true)
  t.mock.timers.tick(380)
  assert.equal(await f.adjust('resume', at), true)
  t.mock.timers.tick(79)
  assert.ok(f.engine._sessionCtx.voiceCandidate)
  t.mock.timers.tick(1)
  assert.equal(f.engine._sessionCtx.voiceCandidate, null)
  t.mock.timers.reset()
  f.tail.resolve('k left\ndone original\n')
  assert.equal((await f.done).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['left'])
})

for (const flag of ['voiceCandidatePreview', 'voiceEarlyGuard', 'voiceOnsetHold', 'voiceInputHold', 'voiceMicroTurn', 'dexterEnabled']) {
  test('preview checks the initial setting of ' + flag, options, async t => {
    const dexter = flag === 'dexterEnabled'
    const f = await candidateTask(t, {}, { voiceCandidatePreview: true, [flag]: dexter })
    assert.equal(f.engine.getSnapshot().voiceCandidatePreviewEnabled, false)
    f.engine.updateConfig({ [flag]: !dexter })
    assert.equal(f.engine.getSnapshot().voiceCandidatePreviewEnabled, false)
    assert.equal(await f.candidate(Date.now(), f.engine.voiceOnsetScope(), 'weak', 'preview'), false)
    await f.engine.stop()
    await f.done
  })
}

test('preview expires from issuance, cannot be extended and has a separate cooldown', options, async t => {
  const f = await candidateTask(t, {}, { voiceCandidatePreview: true })
  assert.equal(f.engine.getSnapshot().voiceCandidatePreviewEnabled, true)
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  const send = (time, id = 'current') => f.candidate(time, f.scope, id, 'preview')
  assert.equal(await send(at - 100), false)
  assert.equal(await send(at, ''), false)
  t.mock.timers.tick(40)
  assert.equal(await send(at), true)
  assert.equal(await send(at + 40), false)
  assert.equal(await f.adjust('resume', at), false)
  assert.equal(await f.adjust('end', at), false)
  t.mock.timers.tick(59)
  assert.equal(f.engine._sessionCtx.voiceCandidate.preview, true)
  t.mock.timers.tick(1)
  assert.equal(f.engine._sessionCtx.voiceCandidate, null)
  t.mock.timers.tick(199)
  assert.equal(await send(at + 299), false)
  t.mock.timers.tick(1)
  assert.equal(await send(at + 300), true)
  t.mock.timers.tick(100)
  assert.equal(await f.candidate(), true)
  t.mock.timers.reset()
  await f.engine.stop()
  await f.done
})

test('a late preview cannot replace a full candidate or bypass its cooldown', options, async t => {
  const f = await candidateTask(t, {}, { voiceCandidatePreview: true })
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  assert.equal(await f.candidate(at), true)
  const full = f.engine._sessionCtx.voiceCandidate
  assert.equal(await f.candidate(at - 20, f.scope, 'weak', 'preview'), false)
  assert.equal(f.engine._sessionCtx.voiceCandidate, full)
  t.mock.timers.tick(200)
  assert.equal(await f.candidate(Date.now(), f.scope, 'weak', 'preview'), false)
  t.mock.timers.reset()
  await f.engine.stop()
  await f.done
})

test('a delayed predecessor cannot shorten a preview or displace its same-tick successor', options, async t => {
  const f = await candidateTask(t, {}, { voiceCandidatePreview: true })
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  assert.equal(await f.candidate(at, f.scope, 'weak', 'preview'), true)
  const pending = f.engine._sessionCtx.voiceCandidate
  t.mock.timers.tick(5)
  assert.equal(await f.candidate(at - 185, f.scope, 'late'), false)
  t.mock.timers.tick(15)
  assert.equal(f.engine._sessionCtx.voiceCandidate, pending)
  assert.equal(await f.candidate(at, f.scope, 'speech', 'tonal'), true)
  assert.equal(f.engine._sessionCtx.voiceCandidate.id, 'speech')
  t.mock.timers.reset()
  await f.engine.stop()
  await pending.promise
  await f.done
})

test('a full speech candidate inherits the waiters of an early preview without an input gap', options, async t => {
  const f = await candidateTask(t, {}, { voiceCandidatePreview: true })
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  assert.equal(await f.candidate(at, f.scope, 'preview', 'preview'), true)
  const preview = f.engine._sessionCtx.voiceCandidate
  const waiter = preview.promise
  f.tail.resolve('k left\ndone original\n')
  await f.tailFinished
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.actions, [])
  let released = false
  waiter.then(() => { released = true })
  t.mock.timers.tick(40)
  assert.equal(await f.candidate(at + 40, f.scope, 'speech', 'tonal'), true)
  assert.notEqual(f.engine._sessionCtx.voiceCandidate.promise, waiter)
  assert.equal(f.engine._sessionCtx.voiceCandidate.preview, false)
  await Promise.resolve()
  assert.equal(released, false)
  t.mock.timers.tick(419)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(released, false)
  assert.deepEqual(f.actions, [])
  t.mock.timers.tick(1)
  await waiter
  assert.equal(released, true)
  t.mock.timers.reset()
  assert.equal((await f.done).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['left'])
  assert.equal(f.calls.length, 1)
  assert.equal(f.captures(), 1)
})

test('unsupported profiles and requests without IDs cannot extend the initial guard', options, async t => {
  const f = await candidateTask(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  for (const [id, profile] of [['', 'tonal'], ['current', 'unknown']]) {
    assert.equal(await f.candidate(Date.now(), f.scope, id, profile), true)
    t.mock.timers.tick(200)
    assert.equal(f.engine._sessionCtx.voiceCandidate, null)
    t.mock.timers.tick(100)
  }
  t.mock.timers.reset()
  f.tail.resolve('k left\ndone original\n')
  assert.equal((await f.done).status, 'completed')
})

test('a replaced scope has a fresh cooldown and ignores adjustments from its predecessor', options, async t => {
  const f = await candidateTask(t)
  const at = Date.now()
  assert.equal(await f.candidate(at), true)
  f.engine.updateConfig({ voiceEarlyGuard: false })
  f.engine.updateConfig({ voiceEarlyGuard: true })
  const scope = f.engine.voiceOnsetScope()
  assert.notEqual(scope, f.scope)
  assert.equal(await f.candidate(at, scope), true)
  assert.equal(await f.adjust('resume', at), false)
  assert.equal(await f.adjust('resume', at, scope), true)
  await f.engine.stop()
  assert.equal((await f.done).status, 'stopped')
})

test('resumed voice extends existing waiters once, then expires without a recording', options, async t => {
  const f = await candidateTask(t)
  const at = Date.now() - 80
  assert.equal(await f.candidate(at), true)
  const original = f.engine._sessionCtx.voiceCandidate
  f.tail.resolve('k left\ndone original\n')
  await f.tailFinished
  assert.equal(await f.adjust('end', at), false)
  assert.equal(await f.adjust('resume', at), true)
  assert.equal(await f.adjust('resume', at), false)
  await delay(75)
  assert.equal(await f.adjust('end', at), false)
  assert.equal(f.engine._sessionCtx.voiceCandidate, original)
  assert.equal((await f.done).status, 'completed')
  assert.ok(Date.now() - at >= 330)
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['left', 1]])
  assert.equal(f.captures(), 1)
  assert.equal(f.calls.length, 1)
})

test('late silence cannot release a later candidate or a confirmed recording', options, async t => {
  const f = await candidateTask(t)
  const old = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: old })
  assert.equal(await f.candidate(old), true)
  t.mock.timers.tick(180)
  assert.equal(await f.adjust('end', old), true)
  t.mock.timers.reset()
  await delay(310)
  const at = Date.now()
  assert.equal(await f.candidate(at), true)
  assert.equal(await f.adjust('end', old), false)
  assert.equal(await f.adjust('resume', old), false)
  assert.equal(await f.adjust('resume', at), true)
  f.calls[0].onTextDelta('k left\n')
  const url = onsetUrl('v2_' + Date.now() + '_resume', f.scope)
  assert.equal((await f.post(url)).body.held, true)
  assert.equal(await f.adjust('end', at), false)
  assert.equal(await f.adjust('resume', at), false)
  assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recording')
  f.tail.resolve('done stale\n')
  assert.equal((await f.post(url.replace('/onset', '/utterance'))).body.intent, 'steer')
  assert.equal((await f.done).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['up'])
})

for (const [label, text] of [['pre-move', 'c 10 20\nt stale\n'], ['streaming', 't stale'], ['done', 'done stale\n']]) {
  test('confirmed onset retires delayed ' + label + ' before recognition', options, async t => {
    const f = await candidateTask(t, { streaming: label === 'streaming' })
    assert.equal(await f.candidate(), true)
    f.calls[0].onTextDelta(text)
    if (label !== 'streaming') f.tail.resolve('')
    await delay(15)
    assert.deepEqual(f.actions, [])
    assert.equal(f.engine.state.status, 'running')
    const url = onsetUrl('v2_' + Date.now() + '_early', f.scope)
    assert.equal((await f.post(url)).body.held, true)
    assert.equal(f.engine._sessionCtx.voiceCandidate, null)
    f.tail.resolve('\ndone stale\n')
    await f.tailFinished
    assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recording')
    assert.deepEqual(f.actions, [])
    assert.equal((await f.post(url.replace('/onset', '/utterance'))).body.intent, 'steer')
    assert.equal((await f.done).status, 'completed')
    assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['up', 2]])
  })
}

for (const profile of ['candidate', 'preview']) {
  for (const reason of ['stop', 'takeover', 'settings']) {
    test(profile + ' releases immediately on ' + reason, options, async t => {
      const preview = profile === 'preview'
      const f = await candidateTask(t, {}, { voiceCandidatePreview: preview })
      const session = f.engine._sessionCtx
      const at = Date.now()
      assert.equal(await f.candidate(at, f.scope, 'current', preview ? profile : ''), true)
      assert.equal(await f.adjust('resume', at), !preview)
      f.tail.resolve('k left\ndone stale\n')
      await f.tailFinished
      if (reason === 'takeover') f.engine.native.emit('preempt', { reason: 'physical_keyboard_takeover' })
      if (reason === 'stop') await f.engine.stop()
      if (reason === 'settings') f.engine.updateConfig(preview ? { voiceCandidatePreview: false } : { voiceEarlyGuard: false })
      assert.equal(session.voiceCandidate, null)
      assert.equal(await f.adjust('end', at), false)
      assert.equal(await f.candidate(), false)
      const status = { stop: 'stopped', takeover: 'paused_takeover', settings: 'completed' }
      assert.equal((await f.done).status, status[reason])
      assert.deepEqual(f.actions.map(a => a.combo), reason === 'settings' ? ['left'] : [])
    })
  }
}

for (const prefix of ['g old target\n', 'z 10 20 old\n']) {
  test('candidate during asynchronous location blocks ' + prefix.trim(), options, async t => {
    const f = await candidateTask(t)
    const locating = Promise.withResolvers(), target = Promise.withResolvers()
    f.engine.native.crop = async () => ({ ok: true, jpegBase64: 'YWJj', width: 200, height: 200 })
    f.engine.grounderImpl = async () => { locating.resolve(); return target.promise }
    f.calls[0].onTextDelta(prefix)
    await locating.promise
    assert.equal(await f.candidate(), true)
    target.resolve({ x: 10, y: 20, text: '10 20' })
    await delay(15)
    assert.deepEqual(f.actions, [])
    const upload = await pending(f.engine)
    f.tail.resolve('done old\n')
    upload.resolve('改到上边')
    await upload.reply
    assert.equal((await f.done).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['up'])
  })
}

test('candidate after a click prevents the following text even when it is already queued', options, async t => {
  const f = await candidateTask(t, {}, { clickToTypeSettleMs: 65 })
  const clicked = Promise.withResolvers()
  const act = f.engine.native.act
  f.engine.native.act = async request => {
    const result = await act(request)
    if (request.action === 'click') clicked.resolve()
    return result
  }
  f.tail.resolve('c 10 20\nt stale\ndone old\n')
  await clicked.promise
  await delay(10)
  assert.equal(await f.candidate(), true)
  await delay(80)
  assert.equal(f.actions.at(-1).action, 'click')
  const upload = await pending(f.engine)
  assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recognizing')
  upload.resolve('改到上边')
  await upload.reply
  assert.equal((await f.done).status, 'completed')
  assert.equal(f.actions.some(a => a.action.startsWith('type')), false)
  assert.equal(f.actions.at(-1).combo, 'up')
})

test('voice onset is opt-in and binds a recording to the running task', options, async t => {
  const f = setup(t)
  const { post, dispose } = voiceServer(f.engine, async () => '改到上边')
  t.after(dispose)
  assert.equal(f.engine.getConfig().voiceOnsetHold, false)
  assert.equal(f.engine.updateConfig({ voiceOnsetHold: 'true' }).voiceOnsetHold, false)
  f.engine.updateConfig({ voiceOnsetHold: true })
  assert.equal(f.engine.getSnapshot().voiceOnsetScope, '')
  const run = await f.engine.start('选择左边')
  await f.ready
  const scope = f.engine.getSnapshot().voiceOnsetScope
  assert.ok(scope)
  const id = 'v2_' + Date.now() + '_hold'
  const onset = await post(onsetUrl(id, scope))
  assert.deepEqual(onset.body, { ok: true, held: true })
  assert.equal(f.engine.getSnapshot().voiceInputPending, true)
  f.tail.resolve('k left\ndone stale\n')
  await delay(35)
  assert.deepEqual(f.actions, [])
  const upload = await post(
    '/skydive/voice/utterance?turn=' + encodeURIComponent(id) + '&scope=' + encodeURIComponent(scope))
  assert.equal(upload.body.intent, 'steer')
  assert.equal((await run.promise).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['up'])
  assert.equal(f.actions[0].expectedFrameGen, 2)
})

test('onset progress distinguishes recording, recognition and a fresh-screen handoff', options, async t => {
  const f = setup(t)
  f.engine.updateConfig({ voiceOnsetHold: true })
  const transcribed = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { post, dispose } = voiceServer(f.engine, () => {
    started.resolve()
    return transcribed.promise
  })
  t.after(dispose)
  const phases = []
  f.engine.on('event', event => {
    if (event.type === 'state' && event.data.voiceProgress?.phase) phases.push(event.data.voiceProgress.phase)
  })
  const run = await f.engine.start('选择左边')
  await f.ready
  const scope = f.engine.getSnapshot().voiceOnsetScope
  const id = 'v2_' + Date.now() + '_progress'
  assert.equal((await post(onsetUrl(id, scope))).body.held, true)
  assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recording')
  f.tail.resolve('k left\ndone stale\n')
  const upload = post('/skydive/voice/utterance?turn=' + encodeURIComponent(id) +
    '&scope=' + encodeURIComponent(scope))
  await started.promise
  assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recognizing')
  transcribed.resolve('改到上边')
  assert.equal((await upload).body.intent, 'steer')
  assert.equal((await run.promise).status, 'completed')
  assert.ok(phases.includes('refreshing'), phases.join(','))
  assert.equal(f.engine.getSnapshot().voiceProgress, null)
  assert.deepEqual(f.actions.map(a => a.combo), ['up'])
})

for (const scenario of ['empty', 'ignored', 'missing notification', 'ordinary onset', 'disabled', 'correction', 'stop']) {
  test('joined recording fallback: ' + scenario, options, async t => {
    const f = setup(t)
    f.engine.updateConfig({ voiceOnsetHold: true, voiceEarlyGuard: true, voiceSplitOnset: scenario !== 'disabled' })
    f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'ignore' })
    const text = ({ empty: '', correction: '改到上边', stop: '停止任务' })[scenario] ?? '登记任务'
    const started = Promise.withResolvers()
    const transcript = Promise.withResolvers()
    const { post, dispose } = voiceServer(f.engine, () => {
      started.resolve()
      return transcript.promise
    })
    t.after(dispose)
    const run = await f.engine.start('选择右边')
    await f.ready
    const path = onsetUrl('v2_' + Date.now() + '_joined', f.engine.voiceOnsetScope()) +
      (scenario === 'ordinary onset' ? '' : '&joined=1')
    if (scenario !== 'missing notification') assert.equal((await post(path)).body.held, true)
    const upload = post(path.replace('/onset', '/utterance'))
    await started.promise
    f.tail.resolve('k enter\ndone obsolete\n')
    await f.tailFinished
    transcript.resolve(text)
    const { body } = await upload
    const result = await run.promise
    const pause = ['empty', 'ignored', 'missing notification'].includes(scenario)
    assert.equal(result.status, pause ? 'paused_takeover' : scenario === 'stop' ? 'stopped' : 'completed')
    if (pause) {
      assert.equal(body.snapshot.preemptReason, 'voice_input_failed')
      assert.equal(body.snapshot.voiceInputPending, false)
      assert.equal(f.calls.length, 1)
    }
    assert.deepEqual(f.actions.map(a => a.combo), pause || scenario === 'stop' ? [] :
      [scenario === 'correction' ? 'up' : 'right'])
  })
}

async function repeatTask(t, texts, config = {}) {
  const f = setup(t)
  f.engine.updateConfig({ voiceOnsetHold: true, voiceEarlyGuard: true, voiceSplitOnset: true, ...config })
  const interpreted = []
  f.engine.voiceInterpretImpl = ({ prompt }) => {
    interpreted.push(prompt)
    return JSON.stringify({ intent: 'ignore' })
  }
  const { post, dispose } = voiceServer(f.engine, typeof texts === 'function' ? texts : async () => texts.shift())
  t.after(dispose)
  const run = await f.engine.start('选择右边')
  await f.ready
  const path = onsetUrl('v2_' + (Date.now() - 100) + '_repeat', f.engine.voiceOnsetScope())
  return { ...f, path, interpreted, post, done: run.promise }
}

for (const [text, key] of [['改改到右边。', 'right'], ['改改到上边！', 'up'], ['改改到左边', 'left'], ['改改到下边.', 'down']]) {
  test('only a joined upload can repair ' + text, options, async t => {
    const f = await repeatTask(t, [text])
    const url = f.path + '&joined=1'
    // Left also exercises an upload arriving without its onset notification.
    if (key !== 'left') assert.equal((await f.post(url)).body.held, true)
    const { body } = await f.post(url.replace('/onset', '/utterance'))
    f.tail.resolve('k enter\ndone obsolete\n')
    assert.equal(body.routeMode, 'joined_voice_direction')
    assert.equal(body.stt.text, text)
    assert.equal(body.text, text.slice(1, 5))
    assert.deepEqual(f.interpreted, [])
    assert.equal((await f.done).status, 'completed')
    assert.match(f.calls[1].turns[0].text, new RegExp('LIVE_USER_VOICE.*"' + body.text + '"'))
    assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [[key, 2]])
  })
}

for (const text of ['不要改改到右边', '改改到左边吗', '改改到上边？', '改改到左边不对改到右边',
  '改改到下边还是上边', '“改改到上边”', '改改改到上边', '改改到上边！！', '改改<|zh|>到右边',
  '改到<|zh|>右边', '<|Noise|>改改到右边', '停停止任务']) {
  test('joined upload keeps ambiguous transcript on semantic route: ' + text, options, async t => {
    const f = await repeatTask(t, [text])
    const { body } = await f.post(f.path.replace('/onset', '/utterance') + '&joined=1')
    f.tail.resolve('k enter\ndone obsolete\n')
    assert.equal(body.intent, 'soft_ignored')
    assert.equal(f.interpreted.length, 1)
    assert.equal((await f.done).status, 'paused_takeover')
    assert.deepEqual(f.actions, [])
  })
}

for (const mode of ['ordinary', 'legacy', 'voiceFastDirection', 'voiceSplitOnset', 'voiceEarlyGuard', 'disabled mid-task']) {
  test('repeated prefix stays on semantic route: ' + mode, options, async t => {
    const flag = mode.startsWith('voice') ? mode : ''
    const f = await repeatTask(t, ['改改到上边'], flag ? { [flag]: false } : {})
    if (flag) f.engine.updateConfig({ [flag]: true })
    if (mode === 'disabled mid-task') f.engine.updateConfig({ voiceFastDirection: false })
    const path = onsetUrl('v2_' + Date.now() + '_current', f.engine.voiceOnsetScope())
    const url = mode === 'legacy' ? '/skydive/voice/utterance?joined=1' :
      path.replace('/onset', '/utterance') + (mode === 'ordinary' ? '' : '&joined=1')
    const { body } = await f.post(url)
    f.tail.resolve('done obsolete\n')
    assert.equal(body.intent, 'soft_ignored')
    assert.equal(f.interpreted.length, 1)
    await f.done
    assert.ok(!f.actions.some(a => a.combo === 'up'))
  })
}

async function manualDirectionPause(t, transcript = '摆到左边。') {
  const f = await repeatTask(t, [transcript])
  const url = f.path + '&joined=1'
  assert.equal(f.engine.voiceDirectionScope(), '')
  assert.equal((await f.post(url)).body.held, true)
  f.tail.resolve('k enter\ndone obsolete\n')
  const { body } = await f.post(url.replace('/onset', '/utterance'))
  assert.equal(body.intent, 'soft_ignored')
  const result = await f.done
  assert.equal(result.status, 'paused_takeover')
  assert.equal(result.preemptReason, 'voice_input_failed')
  assert.deepEqual(f.actions, [])
  const confirm = (scope, direction) => f.post('/skydive/voice/confirm-direction',
    Buffer.from(JSON.stringify({ scope, direction })))
  return { ...f, scope: result.voiceDirectionScope, confirm }
}

test('manual direction accepts one explicit correction on a fresh frame', options, async t => {
  const f = await manualDirectionPause(t)
  assert.ok(f.scope)
  assert.equal((await f.confirm(undefined, '上')).status, 409)
  assert.equal((await f.confirm(f.scope + '_old', '上')).status, 409)
  assert.equal((await f.confirm(f.scope, '上\nk enter')).status, 400)
  assert.equal(f.engine.voiceDirectionScope(), f.scope)
  assert.deepEqual(f.actions, [])
  f.engine.streamImpl = async req => {
    f.calls.push(req)
    const text = 'k up\ndone corrected\n'
    req.onTextDelta(text)
    return { text }
  }
  const responses = await Promise.all([f.confirm(f.scope, '上'), f.confirm(f.scope, '上')])
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
  assert.equal((await f.engine._runPromise).status, 'completed')
  assert.equal(f.engine.voiceDirectionScope(), '')
  assert.equal((await f.confirm(f.scope, '下')).status, 409)
  assert.equal(f.calls.length, 2)
  const turn = f.calls[1].turns[0]
  assert.equal(turn.jpegBuffer.toString(), 'frame-2')
  assert.match(turn.text, /HUMAN_TAKEOVER_NACK:.*"改到上边"/)
  assert.doesNotMatch(turn.text, /LIVE_USER_VOICE|摆到左边/)
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['up', 2]])
})

test('manual direction stays unavailable after toggling the feature off and on', options, async t => {
  const f = await manualDirectionPause(t, '改造左边。')
  assert.ok(f.scope)
  f.engine.updateConfig({ voiceFastDirection: false })
  f.engine.updateConfig({ voiceFastDirection: true })
  assert.equal(f.engine.voiceDirectionScope(), '')
  assert.equal((await f.confirm(f.scope, '上')).status, 409)
  assert.deepEqual(f.actions, [])
})

test('manual direction is hidden for an unrelated joined greeting', options, async t => {
  const f = await manualDirectionPause(t, '你好')
  assert.equal(f.scope, '')
  assert.equal((await f.confirm(f.scope, '上')).status, 409)
  assert.deepEqual(f.actions, [])
})

for (const latestDirection of [true, false]) {
  test('manual direction follows the newer joined recording even if it finishes first, direction=' + latestDirection, options, async t => {
    const first = Promise.withResolvers()
    const started = Promise.withResolvers()
    const direction = '摆到左边。', greeting = '你好'
    let calls = 0
    const f = await repeatTask(t, async () => {
      if (++calls > 1) return latestDirection ? direction : greeting
      started.resolve()
      return first.promise
    })
    const earlier = f.path + '&joined=1'
    const later = onsetUrl('v2_' + Date.now() + '_later', f.engine.voiceOnsetScope()) + '&joined=1'
    for (const url of [earlier, later]) assert.equal((await f.post(url)).body.held, true)
    f.tail.resolve('k enter\ndone obsolete\n')
    const oldUpload = f.post(earlier.replace('/onset', '/utterance'))
    await started.promise
    assert.equal((await f.post(later.replace('/onset', '/utterance'))).body.intent, 'soft_ignored')
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    assert.equal(f.engine.voiceDirectionScope(), '')
    first.resolve(latestDirection ? greeting : direction)
    assert.equal((await oldUpload).body.intent, 'soft_ignored')
    const result = await f.done
    assert.equal(result.status, 'paused_takeover')
    assert.equal(Boolean(result.voiceDirectionScope), latestDirection)
    assert.deepEqual(f.actions, [])
  })
}

test('manual direction stays hidden until input release and after release failure', options, async t => {
  const f = await repeatTask(t, ['摆到左边。'])
  const releasing = Promise.withResolvers(), released = Promise.withResolvers()
  f.engine.native.disarmGuard = async () => { releasing.resolve(); return released.promise }
  const url = f.path + '&joined=1'
  assert.equal((await f.post(url)).body.held, true)
  f.tail.resolve('k enter\ndone obsolete\n')
  const upload = f.post(url.replace('/onset', '/utterance'))
  await releasing.promise
  assert.equal(f.engine.voiceDirectionScope(), '')
  released.resolve({ ok: false })
  assert.equal((await upload).body.intent, 'soft_ignored')
  const result = await f.done
  assert.equal(result.status, 'paused_takeover')
  assert.ok(result.inputReleaseWarning)
  assert.equal(result.voiceDirectionScope, '')
  assert.deepEqual(f.actions, [])
})

for (const echo of ['改改到右边', '改到右前方']) {
  test('joined direction checks raw and repaired text for echo: ' + echo, options, async t => {
    const f = await repeatTask(t, ['改改到右边。'])
    f.engine.recordSpokenReply(echo)
    const { body } = await f.post(f.path.replace('/onset', '/utterance') + '&joined=1')
    f.tail.resolve('done obsolete\n')
    assert.equal(body.intent, 'self_echo')
    assert.deepEqual(f.interpreted, [])
    await f.done
    assert.doesNotMatch(f.calls[1].turns[0].text, /LIVE_USER_VOICE/)
  })
}

test('a pending stop beats a repaired joined direction', options, async t => {
  const f = await repeatTask(t, ['改改到上边。', '停止任务'])
  const joined = f.path + '&joined=1'
  const stop = onsetUrl('v2_' + Date.now() + '_stop', f.engine.voiceOnsetScope())
  for (const url of [joined, stop]) assert.equal((await f.post(url)).body.held, true)
  f.tail.resolve('k enter\ndone obsolete\n')
  assert.equal((await f.post(joined.replace('/onset', '/utterance'))).body.routeMode, 'joined_voice_direction')
  assert.equal(f.engine.getSnapshot().voiceInputPending, true)
  assert.equal((await f.post(stop.replace('/onset', '/utterance'))).body.intent, 'stop')
  assert.equal((await f.done).status, 'stopped')
  assert.deepEqual(f.actions, [])
})

for (const scenario of ['pending stop', 'newer steer', 'older steer', 'older retarget', 'late unclear upload', 'queued old steer']) {
  test('unclear joined recording preserves concurrent voice ordering: ' + scenario, options, async t => {
    const f = setup(t)
    f.engine.updateConfig({ voiceOnsetHold: true, voiceEarlyGuard: true, voiceSplitOnset: true })
    f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'retarget', newGoal: '更换任务' })
    const newerSteer = scenario === 'newer steer' || scenario === 'late unclear upload'
    const otherText = scenario === 'pending stop' ? '停止任务' : scenario === 'older retarget' ? '更换任务' : '改到上边'
    const late = scenario === 'late unclear upload' || scenario === 'queued old steer'
    const texts = late ? [otherText, ''] : ['', otherText]
    const { post, dispose } = voiceServer(f.engine, async () => texts.shift())
    t.after(dispose)
    const run = await f.engine.start('选择右边')
    await f.ready
    const now = Date.now(), scope = f.engine.voiceOnsetScope()
    const joined = onsetUrl('v2_' + (now - (newerSteer ? 500 : 0)) + '_unclear', scope) + '&joined=1'
    const other = onsetUrl('v2_' + (now - (newerSteer ? 0 : 500)) + '_other', scope)
    for (const url of [joined, other]) assert.equal((await post(url)).body.held, true)
    f.tail.resolve('k enter\ndone obsolete\n')
    const send = url => post(url.replace('/onset', '/utterance'))
    await send(late ? other : joined)
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    assert.deepEqual(f.actions, [])
    await send(late ? joined : other)
    assert.equal((await run.promise).status, newerSteer ? 'completed' :
      scenario === 'pending stop' ? 'stopped' : 'paused_takeover')
    assert.deepEqual(f.actions.map(a => a.combo), newerSteer ? ['up'] : [])
    assert.equal(f.engine.state.goal, '选择右边')
    if (scenario === 'older steer' || scenario === 'queued old steer') {
      const resumed = await f.engine.resume()
      assert.equal((await resumed.promise).status, 'completed')
      assert.doesNotMatch(f.calls.at(-1).turns[0].text, /LIVE_USER_VOICE.*改到上边/)
      assert.deepEqual(f.actions.map(a => a.combo), ['right'])
    }
  })
}

function syncRecording(post, turn, scope, cancel = false) {
  return post('/skydive/pet/sync', Buffer.from(JSON.stringify({ voiceOnset: { turn, scope, cancel } })))
}

for (const mode of ['joined', 'continuous', 'split disabled']) {
  test('press keeps the manual direction fallback limited to split speech: ' + mode, options, async t => {
    const f = await repeatTask(t, ['摆到右边。'], { voiceSplitOnset: mode !== 'split disabled' })
    const path = f.path.replace('_repeat&', '_press-manual&')
    assert.equal((await f.post(path)).body.held, true)
    f.tail.resolve('k enter\ndone obsolete\n')
    const url = path.replace('/onset', '/utterance') + (mode === 'continuous' ? '' : '&joined=1')
    assert.equal((await f.post(url)).body.intent, 'soft_ignored')
    const result = await f.done
    assert.equal(result.status, 'paused_takeover')
    assert.equal(Boolean(result.voiceDirectionScope), mode === 'joined')
    assert.deepEqual(f.actions, [])
  })
}

async function pressTask(t, texts, age = 100) {
  const f = await repeatTask(t, texts, { voiceEarlyGuard: false, voiceSplitOnset: false })
  const scope = f.engine.voiceOnsetScope(), id = 'v2_' + (Date.now() - age) + '_press-manual'
  const url = onsetUrl(id, scope)
  assert.equal(f.engine.getSnapshot().voicePressEnabled, true)
  return { ...f, scope, id, url, wav: url.replace('/onset', '/utterance') }
}

for (const first of ['onset', 'sync', 'wav']) {
  test('press before speaking accepts a long recording once via ' + first, options, async t => {
    const started = Promise.withResolvers(), pending = Promise.withResolvers()
    const f = await pressTask(t, () => { started.resolve(); return pending.promise }, 33_000)
    if (first !== 'wav') {
      const r = await (first === 'sync' ? syncRecording(f.post, f.id, f.scope) : f.post(f.url))
      assert.equal(r.body.held, true)
      assert.equal(f.engine.getSnapshot().voicePressTurn, f.id)
    }
    const reply = f.post(f.wav)
    await started.promise
    f.tail.resolve('k enter\ndone obsolete\n')
    assert.equal(f.engine.getSnapshot().voicePressTurn, '')
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    await syncRecording(f.post, f.id, f.scope, true)
    assert.equal((await f.post(f.wav)).body.intent, 'stale_voice')
    assert.deepEqual(f.actions, [])
    pending.resolve('改到上边')
    assert.equal((await reply).body.intent, 'steer')
    assert.equal((await f.done).status, 'completed')
    assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['up', 2]])
    assert.equal(f.engine.getSnapshot().voicePressEnabled, false)
  })
}

for (const scenario of ['cancel', 'cancel first', 'sync cancel first', 'invalid wav first', 'silence', 'ignore', 'clarify', 'echo', 'failure']) {
  test('press leaves the task paused on ' + scenario, options, async t => {
    const f = await pressTask(t, async () => {
      if (scenario === 'failure') throw new Error('ASR offline')
      return scenario === 'silence' ? '' : scenario === 'echo' ? '改到上边' : '你好'
    })
    if (scenario === 'echo') f.engine.recordSpokenReply('改到上边')
    if (scenario === 'clarify') f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'clarify', reply: '哪里？' })
    if (!scenario.endsWith('first')) assert.equal((await f.post(f.url)).body.held, true)
    if (scenario.startsWith('sync')) await syncRecording(f.post, f.id, f.scope, true)
    else if (scenario.startsWith('cancel')) await f.post(f.url + '&cancel=1')
    else await f.post(f.wav, scenario.startsWith('invalid') ? Buffer.alloc(128) : undefined)
    f.tail.resolve('k enter\ndone obsolete\n')
    const result = await f.done
    assert.equal(result.status, 'paused_takeover')
    assert.equal(result.preemptReason, 'voice_input_failed')
    assert.equal(result.voicePressTurn, '')
    assert.equal((await f.post(f.wav)).body.intent, 'stale_voice')
    assert.deepEqual(f.actions, [])
  })
}

test('press expiry is measured from the original press and stale cancellations do nothing', options, async t => {
  const f = await pressTask(t, [])
  const at = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
  const id = 'v2_' + (at - 1000) + '_press-live'
  await syncRecording(f.post, id, 'wrong', true)
  await syncRecording(f.post, 'v2_' + (at - 36_000) + '_press-expired', f.scope, true)
  assert.equal((await f.post(onsetUrl(id, f.scope))).body.held, true)
  t.mock.timers.tick(34_999)
  assert.equal(f.engine.getSnapshot().voicePressTurn, id)
  t.mock.timers.tick(1)
  t.mock.timers.reset()
  f.tail.resolve('k enter\ndone obsolete\n')
  assert.equal((await f.done).status, 'paused_takeover')
  assert.deepEqual(f.actions, [])
})

test('a timed-out press aborts its own recognition while an outstanding stop still wins', options, async t => {
  const started = Promise.withResolvers(), late = Promise.withResolvers()
  let first = true
  const f = await pressTask(t, (_, signal) => {
    if (!first) return '停止任务'
    first = false
    started.resolve(signal)
    return late.promise
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const upload = f.post(f.wav)
  const signal = await started.promise
  assert.equal((await f.post(f.path)).body.held, true)
  t.mock.timers.tick(8000)
  t.mock.timers.reset()
  assert.equal(signal.aborted, true)
  assert.equal((await upload).body.intent, 'stale_voice')
  assert.equal(f.engine.getSnapshot().voiceInputPending, true)
  late.resolve('改到上边')
  f.tail.resolve('k enter\ndone obsolete\n')
  assert.equal((await f.post(f.path.replace('/onset', '/utterance'))).body.intent, 'stop')
  assert.equal((await f.done).status, 'stopped')
  assert.deepEqual(f.actions, [])
})

for (const scenario of ['stop', 'older steer', 'newer steer']) {
  test('press cancellation preserves ordering with a pending ' + scenario, options, async t => {
    const f = await pressTask(t, [scenario === 'stop' ? '停止任务' : '改到上边'], scenario === 'newer steer' ? 500 : 0)
    assert.equal((await f.post(f.url)).body.held, true)
    assert.equal((await f.post(f.path)).body.held, true)
    f.tail.resolve('k enter\ndone obsolete\n')
    await syncRecording(f.post, f.id, f.scope, true)
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    await f.post(f.path.replace('/onset', '/utterance'))
    const expected = { stop: 'stopped', 'older steer': 'paused_takeover', 'newer steer': 'completed' }
    assert.equal((await f.done).status, expected[scenario])
    assert.deepEqual(f.actions.map(a => a.combo), scenario === 'newer steer' ? ['up'] : [])
  })
}

for (const first of ['onset', 'sync']) {
  test(first + ' arriving first creates exactly one hold, late copies cannot restart it', options, async t => {
    const f = setup(t)
    f.engine.updateConfig({ voiceOnsetHold: true })
    const asr = Promise.withResolvers(), pending = Promise.withResolvers()
    const { post, dispose } = voiceServer(f.engine, () => { asr.resolve(); return pending.promise })
    t.after(dispose)
    const run = await f.engine.start('选择左边')
    await f.ready
    const scope = f.engine.voiceOnsetScope(), id = 'v2_' + Date.now() + '_copies'
    const url = onsetUrl(id, scope)
    const register = mode => mode === 'onset' ? post(url) : syncRecording(post, id, scope)
    const original = f.engine.beginVoiceInputHold.bind(f.engine)
    let holds = 0
    f.engine.beginVoiceInputHold = (...args) => { holds++; return original(...args) }
    assert.equal((await register(first)).body.held, true)
    assert.equal((await register('sync')).body.held, false)
    assert.equal((await register('onset')).body.held, false)
    f.tail.resolve('k left\ndone stale\n')
    const wav = post(url.replace('/onset', '/utterance'))
    await asr.promise
    assert.equal((await register('sync')).body.held, false)
    assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recognizing')
    assert.equal(holds, 1)
    assert.deepEqual(f.actions, [])
    pending.resolve('改到上边')
    assert.equal((await wav).body.intent, 'steer')
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.actions.map(x => x.combo), ['up'])
  })
}

test('sync validates scope and expiry, honors cancellation and never mutates the pet', options, async t => {
  const f = setup(t)
  f.engine.updateConfig({ voiceOnsetHold: true })
  const { post, dispose } = voiceServer(f.engine, () => assert.fail('unexpected ASR'))
  t.after(dispose)
  const run = await f.engine.start('选择左边')
  await f.ready
  const scope = f.engine.voiceOnsetScope(), id = 'v2_' + Date.now() + '_cancel'
  const original = { ...f.engine._petUi }
  for (const [turn, epoch] of [[id, 'wrong'], ['bad', scope], [null, scope],
    ['v2_' + (Date.now() - 33000) + '_late', scope]]) {
    assert.equal((await syncRecording(post, turn, epoch)).body.held, false)
  }
  await syncRecording(post, id, scope, true)
  assert.equal((await post(onsetUrl(id, scope))).body.held, false)
  assert.equal((await syncRecording(post, id, scope)).body.held, false)
  assert.equal(f.engine.getSnapshot().voiceInputPending, false)
  const next = id + '_next'
  assert.equal((await syncRecording(post, next, scope)).body.held, true)
  await syncRecording(post, next, 'wrong', true)
  assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recording')
  assert.deepEqual(f.engine._petUi, original)
  await syncRecording(post, next, scope, true)
  f.tail.resolve('k left\ndone stale\n')
  assert.equal((await run.promise).preemptReason, 'voice_input_failed')
  assert.deepEqual(f.actions, [])
})

test('a different scope cannot consume a recording id or cancel a live hold', options, async t => {
  const f = setup(t)
  f.engine.updateConfig({ voiceOnsetHold: true })
  let transcriptions = 0
  const { post, dispose } = voiceServer(f.engine, () => { transcriptions++; return '改到上边' })
  t.after(dispose)
  const run = await f.engine.start('选择左边')
  await f.ready
  const scope = f.engine.voiceOnsetScope(), id = 'v2_' + Date.now() + '_scope'
  const wrong = onsetUrl(id, 'wrong')
  const wrongWav = wrong.replace('/onset', '/utterance')
  await syncRecording(post, id, 'wrong', true)
  await post(wrong + '&cancel=1')
  assert.equal((await post(wrongWav)).body.intent, 'stale_voice')
  assert.equal((await syncRecording(post, id, scope)).body.held, true)
  assert.equal((await post(wrongWav)).body.intent, 'stale_voice')
  assert.equal(f.engine.getSnapshot().voiceProgress.phase, 'recording')
  f.tail.resolve('k left\ndone stale\n')
  assert.equal((await post(onsetUrl(id, scope).replace('/onset', '/utterance'))).body.intent, 'steer')
  assert.equal(transcriptions, 1)
  assert.equal((await run.promise).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['up'])
})

test('overlapping recordings stay paused through the last ignored voice and fresh capture', options, async t => {
  const f = setup(t)
  f.engine.updateConfig({ voiceOnsetHold: true })
  f.engine.voiceInterpretImpl = async () => JSON.stringify({ intent: 'ignore' })
  const pending = [Promise.withResolvers(), Promise.withResolvers()]
  const started = [Promise.withResolvers(), Promise.withResolvers()]
  let count = 0
  const { post, dispose } = voiceServer(f.engine, () => {
    started[count].resolve()
    return pending[count++].promise
  })
  t.after(dispose)
  const run = await f.engine.start('选择左边')
  await f.ready
  const scope = f.engine.voiceOnsetScope(), id = 'v2_' + Date.now() + '_overlap'
  const phase = () => f.engine.getSnapshot().voiceProgress?.phase
  const phases = []
  f.engine.on('event', ev => { if (ev.type === 'state') phases.push(ev.data.voiceProgress?.phase) })
  const primary = onsetUrl(id, scope)
  await post(primary)
  await syncRecording(post, id + '2', scope)
  f.tail.resolve('k left\ndone stale\n')
  const first = post(primary.replace('/onset', '/utterance'))
  await started[0].promise
  assert.equal(phase(), 'recording')
  const second = post(onsetUrl(id + '2', scope).replace('/onset', '/utterance'))
  await started[1].promise
  assert.equal(phase(), 'recognizing')
  pending[1].resolve('嗯嗯')
  await second
  assert.equal(phase(), 'recognizing')
  assert.deepEqual(f.actions, [])
  pending[0].resolve('嗯嗯')
  await first
  assert.equal((await run.promise).status, 'completed')
  assert.ok(phases.includes('refreshing'))
  assert.equal(phase(), undefined)
  assert.deepEqual(f.actions.map(a => a.expectedFrameGen), [2])
})

test('cancelling an onset is fail-closed and rejects a delayed recording', options, async t => {
  const f = setup(t)
  const { post, dispose } = voiceServer(f.engine, async () => '改到右边')
  t.after(dispose)
  f.engine.updateConfig({ voiceOnsetHold: true })
  const run = await f.engine.start('选择左边')
  await f.ready
  const scope = f.engine.getSnapshot().voiceOnsetScope
  const id = 'v2_' + Date.now() + '_cancel'
  assert.equal((await post(onsetUrl(id, scope))).body.held, true)
  f.tail.resolve('k left\ndone stale\n')
  assert.equal((await post(onsetUrl(id, scope, true))).body.held, false)
  assert.equal((await run.promise).status, 'paused_takeover')
  assert.equal(f.engine.state.preemptReason, 'voice_input_failed')
  const delayed = await post(
    '/skydive/voice/utterance?turn=' + encodeURIComponent(id) + '&scope=' + encodeURIComponent(scope))
  assert.equal(delayed.body.intent, 'stale_voice')
  assert.deepEqual(f.actions, [])
})

for (const reason of ['invalid WAV', 'lost upload', 'disconnect', 'settings change', 'takeover']) {
  test('recording ends safely on ' + reason, options, async t => {
    const f = setup(t)
    const { post, dispose } = voiceServer(f.engine, async () => assert.fail('unexpected transcription'))
    t.after(dispose)
    f.engine.updateConfig({ voiceOnsetHold: true })
    const begin = f.engine.beginVoiceInputHold.bind(f.engine)
    f.engine.beginVoiceInputHold = (target, ms, awaitingUpload) => {
      assert.equal(ms, 32000)
      return begin(target, reason === 'lost upload' ? 45 : ms, awaitingUpload)
    }
    const run = await f.engine.start('选择左边')
    await f.ready
    const scope = f.engine.getSnapshot().voiceOnsetScope
    const url = onsetUrl('v2_' + Date.now() + '_guard', scope)
    const wav = url.replace('/onset', '/utterance')
    assert.equal((await post(url)).body.held, true)
    assert.equal((await post(url)).body.held, false)
    f.tail.resolve('k left\ndone stale\n')
    if (reason === 'disconnect') dispose()
    if (reason === 'takeover') f.engine.native.emit('preempt', { reason: 'physical_keyboard_takeover' })
    if (reason === 'settings change') {
      f.engine.updateConfig({ voiceOnsetHold: false })
      assert.equal((await post(wav)).body.intent, 'stale_voice')
    }
    if (reason === 'invalid WAV') assert.equal((await post(wav, Buffer.alloc(128))).body.intent, 'stale_voice')
    const result = await run.promise
    assert.equal(result.status, 'paused_takeover')
    assert.equal(result.voiceInputPending, false)
    assert.deepEqual(f.actions, [])
    const resumed = await f.engine.resume()
    assert.notEqual(f.engine.getSnapshot().voiceOnsetScope, scope)
    assert.equal((await post(url)).body.held, false)
    assert.equal((await post(wav)).body.intent, 'stale_voice')
    assert.equal((await resumed.promise).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['right'])
  })
}

test('out-of-order WAV and cancellation never leave an orphaned recording', options, async t => {
  const f = setup(t)
  const { post, dispose } = voiceServer(f.engine, async () => '改到上边')
  t.after(dispose)
  f.engine.updateConfig({ voiceOnsetHold: true })
  const run = await f.engine.start('选择左边')
  await f.ready
  const scope = f.engine.getSnapshot().voiceOnsetScope
  const now = Date.now()
  const a = onsetUrl('v2_' + (now - 200) + '_cancel', scope)
  const b = onsetUrl('v2_' + now + '_early', scope)
  const c = onsetUrl('v2_' + (now - 100) + '_keep', scope)
  await post(a + '&cancel=1')
  assert.equal((await post(a)).body.held, false)
  assert.equal((await post(c)).body.held, true)
  assert.equal((await post(b.replace('/onset', '/utterance'))).body.intent, 'steer')
  assert.equal((await post(b)).body.held, false)
  assert.equal((await post(c.replace('/onset', '/utterance'))).body.intent, 'stale_voice')
  assert.equal((await run.promise).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['up'])
})

for (const [scenario, earlier, later, expectedIntent, key] of [
  ['late onset', '改到左边', '改到上边', 'stale_voice', 'up'],
  ['missing onset', '改到左边', '改到上边', 'stale_voice', 'up'],
  ['late stop', '停止任务', '改到上边', 'stop', null],
  ['later noise', '改到左边', '', 'steer', 'left'],
  ['older retarget', '更换任务', '改到上边', 'stale_voice', 'up'],
]) {
  test('recording order survives ' + scenario, options, async t => {
    const f = setup(t)
    f.engine.updateConfig({ voiceOnsetHold: true })
    f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'retarget', newGoal: '更换任务' })
    f.engine.planLlmImpl = async () => '[]'
    f.engine.native.releaseInputs = async () => ({ ok: true })
    const texts = [later, earlier]
    const { post, dispose } = voiceServer(f.engine, async () => texts.shift())
    t.after(dispose)
    const run = await f.engine.start('选择右边')
    await f.ready
    const scope = f.engine.getSnapshot().voiceOnsetScope
    const now = Date.now()
    const a = onsetUrl('v2_' + (now - 1200) + '_first', scope)
    const b = onsetUrl('v2_' + now + '_second', scope)
    assert.equal((await post(b)).body.held, true)
    if (scenario !== 'missing onset') assert.equal((await post(a)).body.held, true)
    f.tail.resolve('k enter\ndone obsolete\n')
    const newer = await post(b.replace('/onset', '/utterance'))
    if (later) assert.equal(newer.body.intent, 'steer')
    const older = await post(a.replace('/onset', '/utterance'))
    assert.equal(older.body.intent, expectedIntent)
    assert.equal(texts.length, 0)
    assert.equal((await run.promise).status, key ? 'completed' : 'stopped')
    assert.deepEqual(f.actions.map(a => a.combo), key ? [key] : [])
    assert.doesNotMatch(f.calls.at(-1).turns[0].text, /LIVE_USER_VOICE.*改到左边.*改到上边|LIVE_USER_VOICE.*改到上边.*改到左边/)
  })
}

for (const legacy of ['disabled', 'no micro-turn', 'invalid PCM']) {
  test('voice hold skips ' + legacy, options, async t => {
    const f = setup(t, { enabled: legacy !== 'no micro-turn' })
    if (legacy === 'disabled') f.engine.updateConfig({ voiceInputHold: false })
    const run = await f.engine.start('选择左边')
    await f.ready
    const upload = await pending(f.engine, legacy === 'invalid PCM' ? Buffer.alloc(128) : undefined)
    assert.equal(f.engine.getSnapshot().voiceInputPending, false)
    f.tail.resolve('k left\ndone original\n')
    await run.promise
    upload.resolve('改到上边')
    assert.equal((await upload.reply).body.intent, 'stale_voice')
    assert.deepEqual(f.actions.map(a => a.combo), ['left'])
  })
}

test('a valid WAV blocks old output through both ASR and semantic interpretation', options, async t => {
  const f = setup(t, { maxSteps: 1 })
  const classified = Promise.withResolvers()
  const entered = Promise.withResolvers()
  f.engine.voiceInterpretImpl = () => { entered.resolve(); return classified.promise }
  const run = await f.engine.start('选择左边')
  await f.ready
  const upload = await pending(f.engine)
  assert.equal(f.engine.getSnapshot().voiceInputPending, true)
  assert.equal(f.calls[0].signal.aborted, true)
  f.tail.resolve('k left\ndone original\n')
  await f.tailFinished
  upload.resolve('换一下方向，选上方')
  await entered.promise
  await delay(50)
  assert.equal(f.captures(), 1)
  assert.deepEqual(f.actions, [])
  classified.resolve(JSON.stringify({ intent: 'steer', steer: '改到上边' }))
  const { body } = await upload.reply
  assert.equal(body.intent, 'steer')
  assert.equal(body.snapshot.voiceInputPending, false)
  assert.equal((await run.promise).status, 'completed')
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['up', 2]])
  assert.deepEqual(f.calls.map(c => c.turns[0].step), [1, 1])
})

for (const [first, second, expected] of [
  ['改到左边', '改到上边', 'up'],
  ['改到上边', '', 'up'],
  ['停止任务', '改到上边', null],
]) {
  test('out-of-order recognition preserves intent and stop priority ' + first + '/' + second, options, async t => {
    const f = setup(t)
    const run = await f.engine.start('选择左边')
    await f.ready
    const a = await pending(f.engine)
    const b = await pending(f.engine)
    b.resolve(second)
    assert.equal((await b.reply).body.snapshot.voiceInputPending, true)
    f.tail.resolve('k left\ndone stale\n')
    await delay(40)
    assert.equal(f.captures(), 1)
    assert.deepEqual(f.actions, [])
    a.resolve(first)
    const answer = await a.reply
    assert.equal(answer.body.intent, !expected ? 'stop' : second ? 'stale_voice' : 'steer')
    assert.equal((await run.promise).status, expected ? 'completed' : 'stopped')
    assert.deepEqual(f.actions.map(a => a.combo), expected ? [expected] : [])
  })
}

for (const [firstText, secondText, expected] of [
  ['停止操作', '更换任务', 'stop'],
  ['更换任务', '改到上边', 'steer'],
  ['更换任务', '新的目标', 'retarget'],
]) {
  test('retarget honors overlapping WAVs ' + firstText + '/' + secondText, options, async t => {
    const f = setup(t)
    f.engine.native.releaseInputs = async () => ({ ok: true })
    f.engine.voiceInterpretImpl = ({ prompt }) => JSON.stringify({
      intent: 'retarget', newGoal: prompt.split('USER_SPOKE: ').at(-1),
    })
    f.engine.planLlmImpl = async () => '[]'
    const run = await f.engine.start('选择左边')
    await f.ready
    const first = await pending(f.engine)
    const second = await pending(f.engine)
    if (expected === 'stop') second.resolve(secondText)
    else first.resolve(firstText)
    await delay(35)
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    assert.deepEqual(f.actions, [])
    first.resolve(firstText)
    second.resolve(secondText)
    const [a, b] = await Promise.all([first.reply, second.reply])
    assert.equal(a.body.intent, expected === 'stop' ? 'stop' : 'stale_voice')
    assert.equal(b.body.intent, expected === 'stop' ? 'stale_voice' : expected)
    await run.promise
    await f.engine._runPromise
    assert.deepEqual(f.actions.map(a => a.combo), expected === 'stop' ? [] : [expected === 'steer' ? 'up' : 'right'])
    if (expected === 'retarget') assert.equal(f.engine.state.goal, secondText)
  })
}

for (const newerFirst of [true, false]) {
  test('retarget retires the previous goal correction, newer first=' + newerFirst, options, async t => {
    const f = setup(t)
    f.engine.native.releaseInputs = async () => ({ ok: true })
    const classified = Promise.withResolvers()
    f.engine.voiceInterpretImpl = () => {
      classified.resolve()
      return JSON.stringify({ intent: 'retarget', newGoal: '选择右边' })
    }
    f.engine.planLlmImpl = async () => '[]'
    const run = await f.engine.start('选择左边')
    await f.ready
    const first = await pending(f.engine)
    const second = await pending(f.engine)
    if (newerFirst) {
      second.resolve('更换任务')
      await classified.promise
      await delay(0)
    }
    first.resolve('改到上边')
    const a = await first.reply
    second.resolve('更换任务')
    assert.equal((await second.reply).body.intent, 'retarget')
    await run.promise
    await f.engine._runPromise
    assert.doesNotMatch(f.calls.at(-1).turns[0].text, /LIVE_USER_VOICE.*改到上边/)
    assert.deepEqual(f.actions.map(a => a.combo), ['right'])
    assert.equal(a.body.intent, newerFirst ? 'stale_voice' : 'steer')
    assert.ok(!f.engine.state.voiceCorrection)
  })
}

for (const change of ['retarget', 'ASR failure']) {
  test('resume cannot certify an unobserved final step after ' + change, options, async t => {
    const f = setup(t, { maxSteps: 1 })
    f.engine.native.releaseInputs = async () => ({ ok: true })
    f.engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'retarget', newGoal: '选择右边' })
    f.engine.planLlmImpl = async () => '[]'
    const sent = Promise.withResolvers()
    const act = f.engine.native.act
    f.engine.native.act = async args => {
      const result = await act(args)
      sent.resolve(await pending(f.engine))
      return result
    }
    const run = await f.engine.start('选择左边')
    await f.ready
    f.tail.resolve('k left\nk enter\ndone stale\n')
    const upload = await sent.promise
    if (change === 'retarget') upload.resolve('更换任务')
    else upload.reject(new Error('ASR offline'))
    const response = await upload.reply
    await run.promise
    if (change === 'ASR failure') await f.engine.resume()
    else assert.equal(response.body.intent, 'retarget')
    const result = await f.engine._runPromise
    assert.deepEqual(f.actions.map(a => a.combo), ['left'])
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /尚未确认/)
  })
}

test('repeated capture invalidation never leaves a barrier on resume', options, async t => {
  const f = setup(t)
  const capture = f.engine.native.capture
  let stuck
  f.engine.native.capture = async args => {
    const frame = await capture(args)
    if (frame.frameGen < 3) await postVoice(f.engine, async () => '')
    if (frame.frameGen === 3) stuck = await pending(f.engine)
    return frame
  }
  const run = await f.engine.start('选择左边')
  assert.equal((await run.promise).preemptReason, 'voice_capture_unstable')
  assert.equal(stuck.signal.aborted, true)
  assert.equal((await stuck.reply).body.intent, 'stale_voice')
  const resumed = await f.engine.resume()
  await f.ready
  f.tail.resolve('k left\ndone resumed\n')
  assert.equal((await resumed.promise).status, 'completed')
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['left', 4]])
})

test('exhausting the last step after ignored audio cannot certify a dropped queue', options, async t => {
  const f = setup(t, { maxSteps: 1 })
  const act = f.engine.native.act
  f.engine.native.act = async args => {
    const out = await act(args)
    await postVoice(f.engine, async () => '')
    return out
  }
  const run = await f.engine.start('选择左边')
  await f.ready
  f.tail.resolve('k left\nk enter\ndone stale\n')
  const result = await run.promise
  assert.deepEqual(f.actions.map(a => a.combo), ['left'])
  assert.equal(result.status, 'failed')
  assert.match(result.summary, /尚未确认/)
})

test('a self echo never becomes fresh guidance', options, async t => {
  const f = setup(t)
  const run = await f.engine.start('选择右边')
  await f.ready
  f.engine.recordSpokenReply('改到上边')
  const echo = await postVoice(f.engine, () => '改到上边')
  assert.equal(echo.body.intent, 'self_echo')
  await run.promise
  assert.doesNotMatch(f.calls[1].turns[0].text, /LIVE_USER_VOICE/)
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['right', 2]])
})

for (const scenario of ['error', 'timeout', 'classifier timeout', 'classifier failure', 'mode change', 'takeover', 'stop']) {
  test('input hold retires on ' + scenario, options, async t => {
    const f = setup(t)
    if (scenario.endsWith('timeout')) {
      const begin = f.engine.beginVoiceInputHold.bind(f.engine)
      f.engine.beginVoiceInputHold = target => begin(target, 50)
    }
    const run = await f.engine.start('选择右边')
    await f.ready
    const upload = await pending(f.engine)
    f.tail.resolve('k left\ndone stale\n')
    if (scenario === 'error') upload.reject(new Error('ASR offline'))
    if (scenario === 'classifier timeout') {
      const entered = Promise.withResolvers()
      f.engine.voiceInterpretImpl = () => { entered.resolve(); return new Promise(() => {}) }
      upload.resolve('选一下上面那个')
      await entered.promise
    }
    if (scenario === 'classifier failure') {
      f.engine.voiceInterpretImpl = () => 'malformed'
      upload.resolve('换一下')
    }
    if (scenario === 'mode change') {
      f.engine.updateConfig({ voiceInputHold: false })
      upload.resolve('改到上边')
    }
    if (scenario === 'takeover') f.engine.native.emit('preempt', { reason: 'physical_keyboard_takeover' })
    if (scenario === 'stop') await f.engine.stop()
    const { body, status } = await upload.reply
    assert.equal(status, scenario === 'error' ? 500 : 200)
    if (scenario === 'classifier failure') assert.equal(body.intent, 'unresolved')
    const result = await run.promise
    assert.equal(result.voiceInputPending, false)
    assert.equal(result.status, scenario === 'stop' ? 'stopped' : 'paused_takeover')
    if (scenario !== 'stop') assert.equal(result.preemptReason, scenario === 'takeover' ? 'physical_keyboard_takeover' : 'voice_input_failed')
    assert.deepEqual(f.actions, [])
    assert.equal(upload.signal.aborted, true)
    if (scenario === 'takeover' || scenario.endsWith('timeout')) {
      const resumed = await f.engine.resume()
      upload.resolve('停止任务')
      assert.equal((await resumed.promise).status, 'completed')
      assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['right', 2]])
    }
  })
}

test('a WAV arriving inside capture invalidates that capture even for silence', options, async t => {
  const f = setup(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const capture = f.engine.native.capture
  f.engine.native.capture = async args => {
    const frame = await capture(args)
    if (frame.frameGen === 1) { entered.resolve(); await release.promise }
    return frame
  }
  const run = await f.engine.start('选择左边')
  await entered.promise
  const upload = await pending(f.engine)
  release.resolve()
  await delay(20)
  assert.equal(f.calls.length, 0)
  upload.resolve('')
  await upload.reply
  await f.ready
  f.tail.resolve('k left\ndone original\n')
  await run.promise
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['left', 2]])
})

test('a dispatched key drains once, queued keys are dropped', options, async t => {
  const f = setup(t)
  const started = Promise.withResolvers()
  const ack = Promise.withResolvers()
  const act = f.engine.native.act
  f.engine.native.act = async args => {
    const out = await act(args)
    if (args.combo === 'left') { started.resolve(); await ack.promise }
    return out
  }
  const run = await f.engine.start('选择左边')
  await f.ready
  f.tail.resolve('k left\nk enter\ndone stale\n')
  await started.promise
  const upload = await pending(f.engine)
  upload.resolve('改到上边')
  await upload.reply
  assert.equal(f.captures(), 1)
  ack.resolve()
  assert.equal((await run.promise).status, 'completed')
  assert.deepEqual(f.actions.map(a => a.combo), ['left', 'up'])
})

for (const approval of [true, false]) for (const early of [false, true]) {
  test((early ? 'candidate' : 'audio') + ' during guard release for ' + (approval ? 'approval' : 'completion'), options, async t => {
    const f = setup(t)
    if (early) f.engine.updateConfig({ voiceOnsetHold: true, voiceEarlyGuard: true })
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    f.engine.native.disarmGuard = async () => { started.resolve(); await release.promise; return { ok: true } }
    const run = await f.engine.start('选择左边')
    await f.ready
    f.tail.resolve(approval ? 'confirm Delete everything\nk left\n' : 'done stale\n')
    await started.promise
    if (early) {
      const scope = f.engine.voiceOnsetScope()
      assert.equal(f.engine.deferVoiceCandidate(scope, Date.now()), true)
      release.resolve()
      await delay(15)
      assert.equal(f.engine.state.status, 'running')
      assert.equal(f.engine.state.pendingApproval, null)
      assert.equal(f.engine.voiceOnsetScope(), scope)
    }
    const upload = await pending(f.engine)
    release.resolve()
    await delay(20)
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.engine.state.pendingApproval, null)
    upload.resolve('改到上边')
    assert.equal((await upload.reply).body.intent, 'steer')
    const result = await run.promise
    if (!approval) {
      assert.equal(result.status, 'paused_takeover')
      assert.equal(result.preemptReason, 'voice_during_disarm')
      assert.deepEqual(f.actions, [])
      await (await f.engine.resume()).promise
    }
    assert.deepEqual(f.actions.map(a => a.combo), ['up'])
  })
}
