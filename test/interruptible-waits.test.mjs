import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { SkydiveEngine } from '../lib/engine.js'

function fixture(t, { first = 'w 4000', config, platform = 'win32', fastHash, holdStream = false, independentWaitProbe = true } = {}) {
  const actions = [], frames = [], prompts = [], guards = []
  const waiting = Promise.withResolvers(), tail = Promise.withResolvers()
  let old, captures = 0
  const native = Object.assign(new EventEmitter(), {
    supportsStreamingType: false,
    async armGuard(options) { guards.push(options) },
    async disarmGuard() { guards.push('disarm') },
    async releaseInputs() { guards.push('release') },
    async dispose() {},
    async act(req) { actions.push(req); return { ok: true } },
    fastHash,
    independentWaitProbe,
    async capture({ includeZoom }) {
      captures++
      return {
        ok: true, frameGen: captures, captureTs: Date.now(), hash: String(captures),
        jpegBase64: Buffer.from('view-' + captures).toString('base64'),
        changedPixels: 70, hasZoom: !!includeZoom,
        foreground: { process: 'fixture', title: 'Wait test' }, elements: [],
      }
    },
  })
  const engine = new SkydiveEngine({}, {
    platform, native,
    config: {
      mode: 'external', maxSteps: 4, prewarmOnLoad: false, showOverlayHud: false,
      verifyBeforeDone: false, interruptibleWaits: true, ...config,
    },
    async streamImpl(req) {
      frames.push(req.turns[0].jpegBuffer.toString())
      prompts.push(req.turns[0].text)
      if (frames.length === 1) {
        old = req
        const text = first + '\nt obsolete\nn +obsolete\ndone obsolete\n'
        req.onTextDelta(text)
        if (holdStream) await tail.promise
        return { text }
      }
      old.onTextDelta('t stale after new frame\n')
      const text = 'done verified\n'
      req.onTextDelta(text)
      return { text }
    },
  })
  engine.on('event', ev => { if (ev.type === 'wait_started') waiting.resolve(ev.data) })
  t.after(async () => { tail.resolve(); await engine.dispose() })
  return { engine, native, actions, frames, prompts, guards, waiting: waiting.promise, tail, get old() { return old } }
}

for (const [platform, reason] of [
  ['win32', 'physical_mouse_takeover'], ['darwin', 'mouse_click'], ['win32', 'voice_barge_in'],
]) {
  test(platform + ' ' + reason + ' cancels the wait and resumes without old input', { timeout: 2000 }, async t => {
    const stalled = Promise.withResolvers()
    const f = fixture(t, { platform, fastHash: () => stalled.promise, holdStream: true })
    const first = await f.engine.start('Read the page after loading')
    assert.equal((await f.waiting).ms, 4000)
    if (reason === 'voice_barge_in') assert.equal((await f.engine.voiceBargeIn()).bargedIn, true)
    else f.native.emit('preempt', { reason })
    assert.equal(f.old.signal.aborted, true)
    f.old.onTextDelta('t late during pause\n')
    const pending = f.engine.resume('check updated page')
    assert.equal((await first.promise).status, 'paused_takeover')
    const resumed = await pending
    assert.equal(resumed.runId, first.runId)
    assert.equal((await resumed.promise).summary, 'verified')
    stalled.reject(new Error('late probe failure'))
    assert.deepEqual(f.frames, ['view-1', 'view-2'])
    assert.match(f.prompts[1], /HUMAN_TAKEOVER_NACK.*check updated page/)
    assert.deepEqual(f.actions, [])
    assert.equal(f.engine.history.some(row => row.kind === 'ui_wait'), false)
    assert.equal(f.guards.filter(g => g === 'disarm').length, 2)
    if (reason === 'voice_barge_in') assert.ok(f.guards.includes('release'))
  })
}

for (const reason of ['esc_abort', 'manual_stop']) {
  test(reason + ' during an explicit wait does not allow resume', { timeout: 1500 }, async t => {
    const f = fixture(t, { fastHash: async () => ({ ok: false }) })
    const first = await f.engine.start('Wait for the page')
    await f.waiting
    if (reason === 'manual_stop') await f.engine.stop()
    else f.native.emit('preempt', { reason })
    assert.equal((await first.promise).status, reason === 'manual_stop' ? 'stopped' : 'preempted')
    await assert.rejects(f.engine.resume())
    assert.deepEqual(f.frames, ['view-1'])
    assert.deepEqual(f.actions, [])
  })
}

for (const [key, ms, smart] of [['ctrl+s', 550, false], ['cmd+o', 380, true], ['ctrl+l', 160, false]]) {
  test(key + ' retains the key acknowledgement but cancels its buffer', { timeout: 1500 }, async t => {
    const f = fixture(t, { first: 'k ' + key })
    const first = await f.engine.start('Open and inspect the form')
    assert.deepEqual(await f.waiting, { ms, smart })
    f.native.emit('preempt', { reason: 'physical_mouse_takeover' })
    assert.equal((await first.promise).status, 'paused_takeover')
    assert.deepEqual(f.actions.map(a => a.action), ['key'])
  })
}

test('the default dispatch path retains native waits including fixed buffers', async t => {
  const f = fixture(t, { config: { interruptibleWaits: false } })
  f.engine.updateConfig({ interruptibleWaits: 'true' })
  assert.equal(f.engine.config.interruptibleWaits, false)
  const dispatch = act => f.engine._dispatchNativeAction(act, { frameGen: 1 }, f.engine.config)
  await dispatch({ a: 'wait', ms: 900 })
  for (const k of ['cmd+s', 'ctrl+o', 'alt+d']) await dispatch({ a: 'key', k })
  assert.deepEqual(f.actions.filter(a => a.action === 'wait'), [
    { action: 'wait', ms: 900 }, { action: 'wait', ms: 550, smart: false },
    { action: 'wait', ms: 380, smart: true }, { action: 'wait', ms: 160, smart: false },
  ])
})

for (const actionCheckpoints of [false, true]) {
  test('wait ends old reply and captures once, actionCheckpoints=' + actionCheckpoints, { timeout: 1500 }, async t => {
    const f = fixture(t, { first: 'w 30', holdStream: true, config: { actionCheckpoints } })
    const result = await f.engine.runToCompletion('Observe once more')
    assert.equal(result.status, 'completed')
    assert.equal(result.summary, 'verified')
    assert.equal(f.old.signal.aborted, true)
    assert.match(f.prompts[1], /WAIT_CHECKPOINT/)
    assert.deepEqual(f.frames, ['view-1', 'view-2'])
    assert.deepEqual(f.actions, [])
    assert.equal(f.engine.history.some(row => row.kind === 'task_note_add' || row.kind === 'checkpoint_observation'), false)
  })
}

test('a wait at the last step cannot report an unobserved success', async t => {
  const f = fixture(t, { first: 'w 20', config: { maxSteps: 1 } })
  assert.equal((await f.engine.runToCompletion('Inspect after loading')).status, 'failed')
  assert.deepEqual(f.actions, [])
})

test('a broken stream after wait starts cannot fail the next observation', async t => {
  const f = fixture(t, { first: 'w 120', holdStream: true })
  const first = await f.engine.start('Check readiness')
  await f.waiting
  assert.equal(f.old.signal.aborted, true)
  f.tail.reject(new Error('discarded stream disconnected'))
  assert.equal((await first.promise).summary, 'verified')
  assert.deepEqual(f.frames, ['view-1', 'view-2'])
  assert.deepEqual(f.actions, [])
})

test('serial probes cannot block release behind a read when the user speaks', { timeout: 1500 }, async t => {
  const pending = Promise.withResolvers()
  let serial = Promise.resolve(), reads = 0
  const f = fixture(t, { independentWaitProbe: false, fastHash() {
    reads++
    return serial = serial.then(() => pending.promise)
  } })
  f.native.releaseInputs = () => serial.then(() => f.guards.push('release'))
  const first = await f.engine.start('Wait for a window')
  await f.waiting
  try {
    assert.equal(reads, 0)
    await f.engine.voiceBargeIn()
    assert.ok(f.guards.includes('release'))
    assert.equal((await first.promise).status, 'paused_takeover')
  } finally { pending.resolve() }
})

for (const maxSteps of [1, 2]) {
  test('a skipped wait is distinguished from an unsent window switch, steps=' + maxSteps, async t => {
    const f = fixture(t, { first: 'k tab\nw 1000', config: { maxActionsPerStep: 1, maxSteps } })
    const result = await f.engine.runToCompletion('Check readiness')
    assert.deepEqual(f.actions.map(a => a.action), ['key'])
    if (maxSteps === 1) {
      assert.equal(result.status, 'failed')
      assert.match(result.summary, /未执行等待/)
    } else {
      assert.match(f.prompts[1], /WAIT_NOT_EXECUTED/)
      assert.doesNotMatch(f.prompts[1], /A UI transition was beyond/)
    }
  })
}

test('a real change followed by a quiet probe wakes early, ignoring absolute hammingDiff', { timeout: 1800 }, async t => {
  const hashes = ['0000', 'ffff', '0000', '0000', 'aaaa', 'bbbb', 'bbbb']
  const f = fixture(t, { fastHash: async () => ({ ok: true, hash: hashes.shift().repeat(4), hammingDiff: 64 }) })
  const result = await f.engine.runToCompletion('Observe once more')
  assert.equal(result.summary, 'verified')
  const wait = f.engine.history.find(row => row.kind === 'ui_wait')
  assert.equal(wait.outcome, 'changed')
  assert.equal(wait.probes, 7)
  assert.deepEqual(f.frames, ['view-1', 'view-2'])
})

for (const failure of ['invalid', 'throws', 'stalled']) {
  test('probe ' + failure + ' falls back to the original deadline', { timeout: 1500 }, async t => {
    const f = fixture(t, { first: 'w 300', async fastHash() {
      if (failure === 'throws') throw new Error('fixture failure')
      if (failure === 'stalled') return new Promise(() => {})
      return { ok: true, hash: 'not-a-probe' }
    } })
    const result = await f.engine.runToCompletion('Observe once more')
    assert.equal(result.summary, 'verified')
    const wait = f.engine.history.find(row => row.kind === 'ui_wait')
    assert.equal(wait.outcome, 'elapsed')
    assert.equal(wait.probes, 1)
    assert.ok(wait.elapsedMs >= 290)
    assert.deepEqual(f.actions, [])
  })
}

test('stopping synchronously when a wait starts cannot start a late probe', { timeout: 1000 }, async t => {
  let probes = 0
  const f = fixture(t, { fastHash() { probes++ } })
  f.engine.on('event', ev => { if (ev.type === 'wait_started') void f.engine.stop() })
  assert.equal((await f.engine.runToCompletion('Wait for readiness')).status, 'stopped')
  assert.equal(probes, 0)
  assert.deepEqual(f.actions, [])
})
