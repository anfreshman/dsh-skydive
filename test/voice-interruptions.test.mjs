import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from '../bench/voice-micro-turn.mjs'

function setup(t, prefix = '') {
  const f = fixture({ enabled: true, prefix })
  f.engine.updateConfig({ interruptibleWaits: true })
  t.after(async () => {
    f.tail.resolve('')
    await f.engine.dispose()
  })
  return f
}

test('steer during capture cannot pair a new instruction with an old image or element list', async t => {
  const f = setup(t)
  const capture = f.engine.native.capture
  const first = Promise.withResolvers(), release = Promise.withResolvers()
  f.engine.native.capture = async options => {
    const frame = await capture(options)
    if (frame.frameGen === 1) {
      first.resolve()
      await release.promise
    }
    return frame
  }
  const run = await f.engine.start('选择左边')
  await first.promise
  await f.engine.handleVoiceText('改到上边')
  release.resolve()
  await f.ready
  f.tail.resolve('k up\ndone corrected\n')
  const result = await run.promise
  assert.equal(result.status, 'completed')
  assert.equal(f.calls.length, 1)
  const prompt = f.calls[0].turns[0]
  assert.equal(prompt.step, 1)
  assert.equal(prompt.jpegBuffer.toString(), 'frame-2')
  assert.match(prompt.text, /LIVE_USER_VOICE.*改到上边/)
  assert.match(prompt.text, /target-2/)
  assert.doesNotMatch(prompt.text, /target-1/)
  assert.equal(f.actions[0].expectedFrameGen, 2)
})

test('repeated corrections during capture pause safely and retain the newest intent for resume', async t => {
  const f = setup(t)
  const capture = f.engine.native.capture
  f.engine.native.capture = async options => {
    const frame = await capture(options)
    if (frame.frameGen <= 3) await f.engine.handleVoiceText('改到上边' + frame.frameGen)
    return frame
  }
  f.tail.resolve('k up\ndone corrected\n')
  const result = await f.engine.runToCompletion('选择左边')
  assert.equal(result.status, 'paused_takeover')
  assert.equal(f.calls.length, 0)
  assert.equal(f.actions.length, 0)
  const resumed = await f.engine.resume()
  assert.equal((await resumed.promise).status, 'completed')
  assert.match(f.calls[0].turns[0].text, /LIVE_USER_VOICE.*改到上边3/)
  assert.equal(f.actions[0].expectedFrameGen, 4)
})

for (const [command, expected] of [['w 4000', ['up']], ['k ctrl+s', ['ctrl+s', 'up']]]) {
  test('a confirmed correction interrupts the local timer after ' + command, { timeout: 1800 }, async t => {
    const f = setup(t, command + '\nk down\n')
    const waiting = Promise.withResolvers()
    f.engine.on('event', e => {
      if (e.type === 'wait_started') waiting.resolve()
    })
    const run = await f.engine.start('选择左边')
    await waiting.promise
    f.tail.resolve('fail stale\n')
    await f.tailFinished
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await f.engine.handleVoiceText('改到上边')).intent, 'steer')
    const result = await run.promise
    assert.equal(result.status, 'completed', result.summary)
    assert.deepEqual(f.actions.map(a => a.combo), expected)
    assert.equal(f.actions.at(-1).expectedFrameGen, 2)
    assert.equal(f.engine.history.some(e => e.kind === 'ui_wait'), false)
    assert.equal(f.engine.history.some(e => e.kind === 'batch_held'), false)
  })
}

test('a correction during final disarm requires deliberate resume and gets a fresh frame', async t => {
  const f = setup(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  f.engine.native.disarmGuard = async () => {
    entered.resolve()
    await release.promise
    return { ok: true, released: true }
  }
  const run = await f.engine.start('选择左边')
  f.tail.resolve('done obsolete\n')
  await entered.promise
  await f.engine.handleVoiceText('改到上边')
  release.resolve()
  const paused = await run.promise
  assert.equal(paused.status, 'paused_takeover')
  assert.equal(paused.preemptReason, 'voice_during_disarm')
  assert.deepEqual(f.actions, [])
  const resumed = await f.engine.resume()
  assert.equal((await resumed.promise).status, 'completed')
  assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['up', 2]])
})

for (const prefix of ['g old target\n', 'z 10 20 old\n']) {
  test('feedback tracks fresh action without waiting for an obsolete locator ' + prefix.trim(), { timeout: 1500 }, async t => {
    const f = setup(t, prefix)
    const started = Promise.withResolvers(), late = Promise.withResolvers()
    const states = []
    f.engine.on('event', e => {
      if (e.type === 'state' && e.data.correctionFeedback) states.push(e.data)
    })
    f.engine.native.crop = async () => ({ ok: true, jpegBase64: 'YWJj', width: 200, height: 200 })
    f.engine.grounderImpl = async () => {
      started.resolve()
      return late.promise
    }
    const run = await f.engine.start('选择左边')
    await started.promise
    f.tail.resolve('done old\n')
    await f.tailFinished
    await f.engine.handleVoiceText('改到上边')
    const result = await run.promise
    late.resolve({ x: 10, y: 20, text: '10 20' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(result.status, 'completed', result.summary)
    assert.deepEqual(f.actions.map(a => a.combo), ['up'])
    assert.match(states[0].correctionFeedback, /等待新画面/)
    assert.equal(states[0].voiceCorrection.frameMs, null)
    assert.ok(states.some(s => s.voiceCorrection.frameMs != null && s.voiceCorrection.actionMs == null))
    assert.match(states.at(-1).correctionFeedback, /首个动作已返回/)
    assert.ok(result.voiceCorrection.actionMs >= result.voiceCorrection.frameMs)
    assert.equal(result.correctionFeedback, '')
  })
}

test('IME restore failure tells the user to check the field and prevents replay', async t => {
  const f = setup(t)
  f.engine.native.act = async a => {
    f.actions.push(a)
    return { ok: false, error: 'input_ime_restore_unconfirmed', released: true }
  }
  f.tail.resolve('t hello\nk enter\ndone stale\n')
  const result = await f.engine.runToCompletion('输入文字')
  assert.equal(result.status, 'failed')
  assert.match(result.summary, /输入法.*避免重复输入/)
  assert.deepEqual(f.actions.map(a => a.action), ['type'])
})

for (const phase of ['audit', 'replan']) {
  test('a voice correction overtakes an unresponsive ' + phase + ' without accepting its stale answer', { timeout: 2000 }, async t => {
    const f = setup(t)
    const started = Promise.withResolvers(), stale = Promise.withResolvers()
    const audit = phase === 'audit'
    f.engine.updateConfig({ verifyBeforeDone: audit })
    f.engine[audit ? 'reflectLlmImpl' : 'planLlmImpl'] = async ({ signal }) => {
      started.resolve(signal)
      return stale.promise
    }
    const run = await f.engine.start('选择左边')
    await f.ready
    const session = f.engine._sessionCtx
    session.plan = ['Find an option', 'Choose it']
    session.planIdx = 1
    f.tail.resolve(audit ? 'done obsolete\n' : 'replan obsolete\n')
    const oldSignal = await started.promise
    try {
      await f.engine.handleVoiceText('改到上边')
      assert.equal(oldSignal.aborted, true)
      const result = await run.promise
      assert.equal(result.status, 'completed', result.summary)
      assert.equal(result.summary, 'corrected')
      assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['up', 2]])
    } finally {
      stale.resolve(audit ? '{"completed":true}' : '{"plan":["obsolete"],"activeIndex":0}')
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(session.plan, ['Find an option', 'Choose it'])
    assert.equal(f.engine.history.some(e => ['reflect_audit', 'plan_updated'].includes(e.kind)), false)
    if (audit) assert.equal(session.reflectCount, 0)
  })
}

for (const releaseOk of [true, false]) {
  test('steer stops pointer replay, waits for cleanup and checks release=' + releaseOk, { timeout: 2000 }, async t => {
    const f = setup(t, 'p Drag the handle\nk down\n')
    const entered = Promise.withResolvers()
    const cleanup = Promise.withResolvers()
    const release = Promise.withResolvers()
    f.engine._ensureDexter = () => ({
      async runPointer({ signal, isCurrent }) {
        const stopped = Promise.withResolvers()
        signal.addEventListener('abort', () => stopped.resolve(), { once: true })
        entered.resolve()
        await stopped.promise
        cleanup.resolve(isCurrent())
        await release.promise
        return { ok: false, status: 'aborted', released: releaseOk }
      },
    })
    const run = await f.engine.start('移动手柄')
    await entered.promise
    f.tail.resolve('done obsolete\n')
    await f.tailFinished
    await new Promise(resolve => setImmediate(resolve))
    await f.engine.handleVoiceText('改到上边')
    assert.equal(await cleanup.promise, true)
    assert.equal(f.captures(), 1)
    assert.deepEqual(f.actions, [])
    release.resolve()
    const result = await run.promise
    assert.equal(result.status, releaseOk ? 'completed' : 'failed', result.summary)
    assert.deepEqual(f.actions.map(a => a.combo), releaseOk ? ['up'] : [])
    if (!releaseOk) assert.match(result.summary, /释放/)
  })
}
