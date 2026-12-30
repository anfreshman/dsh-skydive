import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from '../bench/voice-micro-turn.mjs'
import { exactVoiceDirection } from '../lib/voice.js'

test('exactVoiceDirection admits only a complete direction correction', () => {
  for (const [input, expected] of [
    ['改到上边', '改到上边'], ['再改到下边。', '再改到下边'],
    ['改到左边！', '改到左边'], ['<|zh|><|NEUTRAL|><|Speech|>改到右边', '改到右边'],
  ]) assert.equal(exactVoiceDirection(input), expected)
  for (const input of [
    '', '改到右边吗', '别改到右边', '改到右边，然后提交', '“改到右边”',
    '改成右边', '改到右边吧', '<|zh|>改到右边吗',
  ]) assert.equal(exactVoiceDirection(input), '')
})

test('voiceFastDirection is opt-in and still replans with a fresh image', async () => {
  const f = fixture({ enabled: true })
  assert.equal(f.engine.getConfig().voiceFastDirection, false)
  assert.equal(f.engine.updateConfig({ voiceFastDirection: 'true' }).voiceFastDirection, false)
  f.engine.updateConfig({ voiceFastDirection: true })
  let interpretations = 0
  f.engine.voiceInterpretImpl = async () => {
    interpretations++
    return JSON.stringify({ intent: 'ignore' })
  }
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    const voice = await f.engine.handleVoiceText('改到右边')
    assert.equal(voice.routeMode, 'exact_voice_direction')
    assert.equal(voice.intent, 'steer')
    assert.equal(interpretations, 0)
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.actions.map(action => action.combo), ['right'])
    assert.equal(f.actions[0].expectedFrameGen, 2)
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('voiceFastDirection keeps self-echo filtering ahead of local recognition', async () => {
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceFastDirection: true })
  f.engine.recordSpokenReply('改到右边')
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    const voice = await f.engine.handleVoiceText('改到右边', { provider: 'sensevoice-local' })
    assert.equal(voice.intent, 'self_echo')
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.actions, [])
    f.tail.resolve('done original\n')
    assert.equal((await run.promise).status, 'completed')
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('fast directions cannot override a newer instruction or race an old queued key', { timeout: 2000 }, async () => {
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceFastDirection: true })
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    const target = f.engine.captureVoiceTarget()
    f.tail.resolve('k left\ndone original\n')
    const voice = f.engine.handleVoiceText('再改到上边。')
    assert.equal(f.calls[0].signal.aborted, true)
    assert.equal((await voice).routeMode, 'exact_voice_direction')
    assert.equal((await f.engine.handleVoiceText('改到右边', { target })).intent, 'stale_voice')
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['up'])
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('fast directions never resolve or skip a pending approval', { timeout: 2000 }, async () => {
  const f = fixture({ enabled: true, prefix: 'confirm Send this message\n' })
  f.engine.updateConfig({ voiceFastDirection: true })
  const pending = Promise.withResolvers()
  f.engine.on('event', () => {
    if (f.engine.state.status === 'awaiting_approval') pending.resolve()
  })
  let calls = 0
  f.engine.voiceInterpretImpl = () => {
    calls++
    return JSON.stringify({ intent: 'ignore' })
  }
  try {
    const run = await f.engine.start('等待批准')
    await pending.promise
    const id = f.engine.state.pendingApproval.id
    const voice = await f.engine.handleVoiceText('改到右边')
    assert.equal(calls, 1)
    assert.equal(voice.intent, 'ignore')
    assert.equal(f.engine.state.status, 'awaiting_approval')
    assert.equal(f.engine.state.pendingApproval.id, id)
    assert.deepEqual(f.actions, [])
    await f.engine.stop()
    await run.promise
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('compound direction instructions keep the semantic route', async () => {
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceFastDirection: true })
  let interpretations = 0
  f.engine.voiceInterpretImpl = async () => {
    interpretations++
    return JSON.stringify({ intent: 'steer', steer: '改到右边' })
  }
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    assert.equal((await f.engine.handleVoiceText('改到右边，然后确认')).intent, 'steer')
    assert.equal(interpretations, 1)
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.actions.map(action => action.combo), ['right'])
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('voiceMicroTurn is opt-in and keeps legacy hot injection by default', async () => {
  const f = fixture()
  assert.equal(f.engine.getConfig().voiceMicroTurn, false)
  assert.equal(f.engine.updateConfig({ voiceMicroTurn: 'true' }).voiceMicroTurn, false)
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    await f.engine.handleVoiceText('改到右边')
    f.tail.resolve('k left\ndone stale\n')
    const result = await run.promise
    assert.equal(result.status, 'completed')
    assert.equal(f.actions.filter(a => a.combo === 'left').length, 1)
    assert.equal(f.actions.filter(a => a.combo === 'right').length, 1)
  } finally {
    await f.engine.dispose()
  }
})

test('voiceMicroTurn recaptures the frame and suppresses a late old stream', async () => {
  const f = fixture({ enabled: true })
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    await f.engine.handleVoiceText('改到右边')
    const result = await run.promise
    assert.equal(result.status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['right'])
    f.tail.resolve('k left\ndone stale\n')
    await f.tailFinished
    assert.equal(f.calls.length, 2)
    assert.notEqual(f.calls[0].turns[0].jpegBase64, f.calls[1].turns[0].jpegBase64)
    assert.match(f.calls[1].turns[0].text, /改到右边/)
    assert.equal(f.actions.filter(a => a.combo === 'left').length, 0)
    assert.equal(f.actions.filter(a => a.combo === 'right').length, 1)
  } finally {
    await f.engine.dispose()
  }
})

test('late steer classification and late transcription never supersede the latest correction', async () => {
  const f = fixture({ enabled: true })
  const delayed = Promise.withResolvers()
  const interpret = f.engine.voiceInterpretImpl
  f.engine.voiceInterpretImpl = req => req.prompt.endsWith('改到上边') ? delayed.promise : interpret(req)
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    const transcription = f.engine.captureVoiceTarget()
    const old = f.engine.handleVoiceText('改到上边')
    assert.equal((await f.engine.handleVoiceText('改到下边')).intent, 'steer')
    delayed.resolve(JSON.stringify({ intent: 'steer', steer: '改到上边', reply: '错误回复' }))
    assert.equal((await old).intent, 'stale_voice')
    assert.equal((await f.engine.handleVoiceText('改到右边', { target: transcription })).intent, 'stale_voice')
    assert.equal((await run.promise).status, 'completed')
    assert.doesNotMatch(f.calls[1].turns[0].text, /改到上边|改到右边/)
    assert.notEqual(f.engine.state.lastPetReply, '错误回复')
    assert.deepEqual(f.actions.map(a => a.combo), ['down'])
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('later noise cannot suppress a pending correction', async () => {
  const f = fixture({ enabled: true })
  const delayed = Promise.withResolvers()
  f.engine.voiceInterpretImpl = req => req.prompt.endsWith('改到上边')
    ? delayed.promise : JSON.stringify({ intent: 'ignore' })
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    const steer = f.engine.handleVoiceText('改到上边')
    assert.equal((await f.engine.handleVoiceText('嗯嗯')).intent, 'soft_ignored')
    delayed.resolve(JSON.stringify({ intent: 'steer', steer: '改到上边' }))
    assert.equal((await steer).intent, 'steer')
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['up'])
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('older exact stop wins during correction coalescing', async () => {
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceFastStop: true })
  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    const target = f.engine.captureVoiceTarget()
    await f.engine.handleVoiceText('改到右边')
    assert.equal((await f.engine.handleVoiceText('停止任务', { target })).routeMode, 'exact_voice_stop')
    f.tail.resolve('k left\n')
    await f.tailFinished
    assert.equal((await run.promise).status, 'stopped')
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.actions, [])
  } finally {
    await f.engine.dispose()
  }
})

// Hold each provider independently, even after abort, and observe all late callbacks.
function holdReplies(f, n) {
  const gates = Array.from({ length: n }, () => ({
    ready: Promise.withResolvers(), release: Promise.withResolvers(), finished: Promise.withResolvers(),
  }))
  const stream = f.engine.streamImpl
  f.engine.streamImpl = async req => {
    const gate = gates[f.calls.length]
    if (!gate) return stream(req)
    f.calls.push(req)
    gate.ready.resolve()
    await gate.release.promise
    try {
      req.onTextDelta('c 100 200 ')
      req.onTextDelta('\nt obsolete')
      req.onTextDelta('\nk left\ndone stale\n')
      throw new Error('late provider failure')
    } finally {
      gate.finished.resolve()
    }
  }
  return gates
}

for (const count of [2, 3]) {
  test('successive corrections cut obsolete providers, with bounded retries: ' + count, async () => {
    const f = fixture({ enabled: true, streaming: true })
    const gates = holdReplies(f, count)
    try {
      const run = await f.engine.start('选择左边')
      for (const [i, gate] of gates.entries()) {
        await gate.ready.promise
        await f.engine.handleVoiceText(['改到右边', '改到上边', '改到下边'][i])
        assert.equal(f.calls[i].signal.aborted, true)
      }
      assert.equal((await run.promise).status, 'completed')
      for (const gate of gates.reverse()) {
        gate.release.resolve()
        await gate.finished.promise
      }
      assert.deepEqual(f.calls.map(c => c.turns[0].step), count === 2 ? [1, 1, 1] : [1, 1, 1, 2])
      assert.equal(new Set(f.calls.map(c => c.turns[0].jpegBase64)).size, count + 1)
      assert.match(f.calls.at(-1).turns[0].text, /改到右边.*改到上边/)
      assert.deepEqual(f.actions.map(a => a.combo), [count === 2 ? 'up' : 'down'])
    } finally {
      for (const gate of gates) gate.release.resolve()
      await f.engine.dispose()
    }
  })
}

async function correctInFlightBatch({ prefix, returned = false }) {
  const f = fixture({ enabled: true, prefix })
  const sent = Promise.withResolvers(), ack = Promise.withResolvers()
  const act = f.engine.native.act
  f.engine.native.act = async request => {
    const result = await act(request)
    if (request.combo === 'left') {
      sent.resolve()
      await ack.promise
    }
    return result
  }
  try {
    const run = await f.engine.start('选择左边')
    await sent.promise
    if (returned) {
      f.tail.resolve('fail obsolete\n')
      await f.tailFinished
      // Let the model promise settle and flush its parser while the key is pending.
      await new Promise(resolve => setImmediate(resolve))
    }
    await f.engine.handleVoiceText('改到上边')
    f.tail.resolve('k down\ndone stale\n')
    await f.tailFinished
    assert.equal(f.calls.length, 1)
    assert.equal(f.captures(), 1)
    ack.resolve()
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.calls.map(c => c.turns[0].step), [1, 2])
    assert.deepEqual(f.actions.map(a => a.combo), ['left', 'up'])
    assert.notEqual(f.calls[0].turns[0].jpegBase64, f.calls[1].turns[0].jpegBase64)
  } finally {
    ack.resolve()
    f.tail.resolve('')
    await f.engine.dispose()
  }
}

test('an in-flight key is acknowledged once before a correction runs on a fresh step',
  () => correctInFlightBatch({ prefix: 'k left\n' }))

test('already parsed keys are discarded when corrected during the first key',
  () => correctInFlightBatch({ prefix: 'k left\nk down\n' }))

test('correction after model return discards queued keys and stale terminal failure',
  () => correctInFlightBatch({ prefix: 'k left\nk down\n', returned: true }))

test('voice correction suppresses a late zoom result after the model has returned', async () => {
  const f = fixture({ enabled: true, prefix: 'z 10 20 old\n' })
  const refinementStarted = Promise.withResolvers()
  const releaseRefinement = Promise.withResolvers()
  f.engine._refineClickWithCropZoom = async (...args) => {
    refinementStarted.resolve(args.at(-1))
    await releaseRefinement.promise
    return { ok: true, x: 100, y: 100, ms: 0 }
  }
  try {
    const run = await f.engine.start('选择旧目标')
    await f.ready
    const signal = await refinementStarted.promise
    f.tail.resolve('done stale\n')
    await f.tailFinished
    await new Promise(resolve => setImmediate(resolve))
    await f.engine.handleVoiceText('改到右边')
    assert.equal(signal.aborted, true)
    releaseRefinement.resolve()
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['right'])
  } finally {
    releaseRefinement.resolve()
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('voice correction cancels pre-native ground targeting', async () => {
  const f = fixture({ enabled: true, prefix: 'g old target\n' })
  const targetingStarted = Promise.withResolvers()
  const releaseTargeting = Promise.withResolvers()
  f.engine.grounderImpl = async ({ signal }) => {
    targetingStarted.resolve(signal)
    await releaseTargeting.promise
    signal.throwIfAborted()
    return { ok: true, x: 100, y: 100, provider: 'fixture', ms: 0 }
  }
  try {
    const run = await f.engine.start('选择旧目标')
    await f.ready
    const signal = await targetingStarted.promise
    await f.engine.handleVoiceText('改到右边')
    assert.equal(signal.aborted, true)
    releaseTargeting.resolve()
    f.tail.resolve('done stale\n')
    assert.equal((await run.promise).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['right'])
  } finally {
    releaseTargeting.resolve()
    f.tail.resolve('')
    await f.engine.dispose()
  }
})

test('a correction after partial typing withholds the old suffix and requests verification', async () => {
  const f = fixture({ enabled: true, prefix: 't alpha', streaming: true })
  const stream = f.engine.streamImpl
  f.engine.streamImpl = async req => {
    if (!f.calls.length) return stream(req)
    f.calls.push(req)
    req.onTextDelta('done verified\n')
    return { text: 'done verified\n' }
  }
  try {
    const run = await f.engine.start('输入英文')
    await f.ready
    await f.engine.handleVoiceText('保留已经输入的部分')
    f.tail.resolve('beta\nk enter\n')
    await f.tailFinished
    assert.equal((await run.promise).status, 'completed')
    assert.match(f.calls[1].turns[0].text, /TYPE_INTERRUPTED/)
    assert.deepEqual(f.actions.map(a => [a.action, a.text]), [['type_delta', 'alpha']])
  } finally {
    await f.engine.dispose()
  }
})
