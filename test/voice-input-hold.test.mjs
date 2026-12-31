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
  const a = onsetUrl('v2_' + Date.now() + '_cancel', scope)
  const b = onsetUrl('v2_' + Date.now() + '_early', scope)
  const c = onsetUrl('v2_' + Date.now() + '_keep', scope)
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

for (const approval of [true, false]) {
  test('audio during guard release for ' + (approval ? 'approval' : 'completion'), options, async t => {
    const f = setup(t)
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    f.engine.native.disarmGuard = async () => { started.resolve(); await release.promise; return { ok: true } }
    const run = await f.engine.start('选择左边')
    await f.ready
    f.tail.resolve(approval ? 'confirm Delete everything\nk left\n' : 'done stale\n')
    await started.promise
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
