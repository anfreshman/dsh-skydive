import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { DEFAULT_CONFIG, SkydiveEngine } from '../lib/engine.js'
import { NativeBridge } from '../lib/native-bridge.js'

function fixture(t, { platform = 'win32', arm, act, stream, elements = [] } = {}) {
  const guards = [], frames = [], prompts = [], actions = []
  let captures = 0
  let view = 'original screen'
  const native = Object.assign(new EventEmitter(), {
    supportsStreamingType: false,
    async armGuard(options) {
      guards.push(options)
      return arm ? arm(options) : { ok: true, nativeTakeover: options.nativeTakeover === true, guardId: guards.length }
    },
    async disarmGuard() { guards.push('disarm'); return { ok: true } },
    async dispose() {},
    async act(request) {
      actions.push(request)
      return act ? act(request) : { ok: true }
    },
    async capture({ includeZoom }) {
      const image = Buffer.from(view)
      return {
        ok: true, frameGen: ++captures, captureTs: Date.now(), hash: String(captures),
        changedPixels: 70, hasZoom: includeZoom, jpegBase64: image.toString('base64'),
        bytes: image.length, foreground: { process: 'fixture', title: 'Takeover test' }, elements,
      }
    },
  })
  const engine = new SkydiveEngine({}, {
    platform, native,
    config: {
      mode: 'external', maxSteps: 3, prewarmOnLoad: false, showOverlayHud: false,
      verifyBeforeDone: false, mousePreemptPx: 101,
    },
    async streamImpl(request) {
      frames.push(request.turns[0].jpegBuffer.toString())
      prompts.push(request.turns[0].text)
      if (stream) return stream(request, frames.length)
      const text = 'done observed\n'
      request.onTextDelta(text)
      return { text }
    },
  })
  t.after(() => engine.dispose())
  return { engine, native, guards, frames, prompts, actions, changeView: value => { view = value } }
}

test('native keyboard takeover defaults off and only accepts boolean true', async t => {
  const f = fixture(t)
  assert.equal(DEFAULT_CONFIG.nativeTakeover, false)
  assert.equal(f.engine.getConfig().nativeTakeover, false)
  assert.equal(f.engine.updateConfig({ nativeTakeover: 'true' }).nativeTakeover, false)
  assert.equal((await f.engine.runToCompletion('Inspect screen')).status, 'completed')
  assert.deepEqual(f.guards[0], { mouseThresholdPx: 101, graceMs: 650 })
  assert.equal(f.engine.updateConfig({ nativeTakeover: true }).nativeTakeover, true)
  assert.equal((await f.engine.runToCompletion('Inspect screen again')).status, 'completed')
  assert.deepEqual(f.guards[2], { mouseThresholdPx: 101, graceMs: 650, nativeTakeover: true })
  assert.equal(f.engine.updateConfig({ nativeTakeover: false }).nativeTakeover, false)
})

for (const [label, failure] of [
  ['refused', () => ({ ok: false })],
  ['not released', () => ({ ok: true, released: false })],
  ['still armed', () => ({ ok: true, armed: true })],
  ['disconnected', () => { throw new Error('disconnected') }],
]) {
  test(`completion stays provisional until guard release is confirmed (${label})`, { timeout: 3000 }, async t => {
    const f = fixture(t)
    const start = Promise.withResolvers(), release = Promise.withResolvers()
    t.after(release.resolve)
    const records = []
    f.engine.memory.record = item => records.push(item)
    f.native.disarmGuard = async () => {
      start.resolve()
      await release.promise
      return failure()
    }
    const run = await f.engine.start('Inspect screen')
    await start.promise
    assert.equal(f.engine.getSnapshot().status, 'running')
    assert.equal(f.engine._recentCompleted, null)
    assert.equal(records.some(x => x.kind === 'completed'), false)
    release.resolve()
    const result = await run.promise
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /无法确认.*释放/)
    assert.equal(f.engine._recentCompleted, null)
    assert.equal(records.some(x => x.kind === 'completed'), false)
    assert.equal(result.history.some(x => x.kind === 'done'), false)
  })
}

test('approval cannot be requested or acted on after failed release', { timeout: 3000 }, async t => {
  const f = fixture(t, {
    elements: [{ r: 'Button', n: '确认支付', x: 500, y: 500, pw: false }],
    async stream(request) {
      const text = 'c 500 500\nt obsolete text\ndone obsolete\n'
      request.onTextDelta(text)
      return { text }
    },
  })
  let releases = 0
  f.native.disarmGuard = async () => ({ ok: ++releases !== 1 })
  const result = await f.engine.runToCompletion('点击确认支付')
  assert.equal(result.status, 'failed')
  assert.match(result.summary, /审批前无法确认.*释放/)
  assert.equal(result.pendingApproval, null)
  assert.equal(result.history.some(x => x.kind === 'approval_required'), false)
  assert.deepEqual(f.actions, [])
  assert.equal(releases, 2)
})

for (const [kind, command] of [['model confirmation', 'confirm Continue?'], ['risk approval', 'c 500 500']]) {
  test(`late ${kind} release cannot cancel or log metrics to a replacement run`, { timeout: 3000 }, async t => {
    const releasing = Promise.withResolvers(), released = Promise.withResolvers()
    const replacement = Promise.withResolvers(), finish = Promise.withResolvers()
    t.after(released.resolve)
    t.after(finish.resolve)
    const f = fixture(t, {
      elements: [{ r: 'Button', n: '确认支付', x: 500, y: 500, pw: false }],
      async stream(request, turn) {
        if (turn > 1) {
          replacement.resolve(request.signal)
          await finish.promise
        }
        const text = turn === 1 ? command + '\nt obsolete\n' : 'done observed\n'
        request.onTextDelta(text)
        return { text }
      },
    })
    f.native.disarmGuard = async () => {
      releasing.resolve()
      await released.promise
      return { ok: true }
    }
    const old = await f.engine.start('Old goal')
    await releasing.promise
    f.native.emit('preempt', { reason: 'physical_keyboard_takeover' })
    assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
    const next = await f.engine.start('New goal')
    const nextSignal = await replacement.promise
    released.resolve()
    await old.promise
    assert.equal(nextSignal.aborted, false)
    const snapshot = f.engine.getSnapshot()
    assert.equal(snapshot.status, 'running')
    assert.equal(snapshot.lastMetrics, null)
    assert.equal(snapshot.history.some(x => x.kind === 'step_done' || x.kind === 'approval_required'), false)
    finish.resolve()
    assert.equal((await next.promise).status, 'completed')
    assert.deepEqual(f.actions, [])
  })
}

for (const pause of ['voice', 'stop', 'keyboard', 'escape']) {
  test(`failed release is visible and preserves the ${pause} interrupt`, { timeout: 3000 }, async t => {
    const started = Promise.withResolvers(), finish = Promise.withResolvers()
    t.after(finish.resolve)
    const f = fixture(t, {
      async stream() { started.resolve(); await finish.promise; return { text: '' } },
    })
    f.native.disarmGuard = async () => ({ ok: false })
    f.native.releaseInputs = async () => { throw new Error('disconnected') }
    const run = await f.engine.start('Inspect screen')
    await started.promise
    if (pause === 'voice') assert.equal((await f.engine.voiceBargeIn()).ok, false)
    else if (pause === 'stop') assert.equal((await f.engine.stop()).ok, false)
    else f.native.emit('preempt', { reason: pause === 'escape' ? 'esc_abort' : 'physical_keyboard_takeover' })
    finish.resolve()
    const result = await run.promise
    assert.equal(result.status, pause === 'stop' ? 'stopped' : pause === 'escape' ? 'preempted' : 'paused_takeover')
    assert.match(result.summary, /无法确认.*释放/)
    assert.equal(f.engine._recentCompleted, null)
  })
}

test('a late release failure cannot overwrite a replacement run', { timeout: 3000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(release.resolve)
  const f = fixture(t)
  let calls = 0
  f.native.disarmGuard = async () => {
    if (++calls !== 1) return { ok: true }
    entered.resolve()
    await release.promise
    return { ok: false }
  }
  const old = await f.engine.start('Old goal')
  await entered.promise
  await f.engine.stop()
  const next = await f.engine.runToCompletion('New goal')
  assert.equal(next.status, 'completed')
  release.resolve()
  await old.promise
  assert.equal(f.engine.getSnapshot().status, 'completed')
  assert.equal(f.engine._recentCompleted.goal, 'New goal')
  assert.equal(f.engine.getSnapshot().history.some(x => x.kind === 'input_release_failed'), false)
})

for (const platform of ['win32', 'darwin']) {
  test(`${platform} native guard RPC forwards only supported opt-in fields`, async t => {
    const bridge = new NativeBridge({ platform })
    const response = { ok: true }
    const send = t.mock.method(bridge, 'send', async () => response)
    const payload = { mouseThresholdPx: 123, graceMs: 487 }

    assert.equal(await bridge.armGuard(), response)
    assert.equal(await bridge.armGuard({ ...payload, nativeTakeover: true }), response)
    assert.equal(await bridge.armGuard({ ...payload, nativeTakeover: false }), response)
    assert.deepEqual(send.mock.calls.map(({ arguments: args }) => args), [
      ['arm_guard', { mouseThresholdPx: 150, graceMs: 600 }, 2000],
      ['arm_guard', platform === 'win32' ? { ...payload, nativeTakeover: true } : payload, 2000],
      ['arm_guard', payload, 2000],
    ])
  })
}

test('Windows acts retain the chosen guard ID across disarm and daemon restart', async t => {
  const bridge = new NativeBridge({ platform: 'win32' })
  const input = Object.freeze({ action: 'key', combo: 'tab' })
  let daemonGeneration = 1
  const calls = []
  t.mock.method(bridge, 'send', async (cmd, payload) => {
    calls.push({ daemonGeneration, cmd, payload })
    if (cmd === 'arm_guard' && payload.nativeTakeover) {
      return { ok: true, nativeTakeover: true, guardId: 41 }
    }
    if (cmd === 'arm_guard') return { ok: true, nativeTakeover: false }
    return { ok: true }
  })

  await bridge.act(input)
  await bridge.armGuard({ nativeTakeover: true })
  await bridge.act(input)
  await bridge.disarmGuard()
  await bridge.act(input)
  bridge.emit('exit', { code: 0, sig: null })
  daemonGeneration++
  await bridge.act(input)
  await bridge.armGuard()
  await bridge.act(input)

  assert.deepEqual(calls.filter(({ cmd }) => cmd === 'act').map(({ daemonGeneration, payload }) => [daemonGeneration, payload]), [
    [1, input],
    [1, { ...input, guardId: 41 }],
    [1, { ...input, guardId: 41 }],
    [2, { ...input, guardId: 41 }],
    [2, input],
  ])
})

test('macOS keeps its normal guard even if native keyboard takeover is enabled in settings', async t => {
  const f = fixture(t, { platform: 'darwin', arm: () => ({ ok: true }) })
  f.engine.updateConfig({ nativeTakeover: true })
  assert.equal((await f.engine.runToCompletion('Inspect screen')).status, 'completed')
  assert.deepEqual(f.guards, [{ mouseThresholdPx: 101, graceMs: 650 }, 'disarm'])
})

for (const [label, response] of [
  ['older bridge without acknowledgment', { ok: true, armed: true }],
  ['missing guard ID', { ok: true, nativeTakeover: true }],
  ['invalid guard ID', { ok: true, nativeTakeover: true, guardId: 0 }],
  ['bridge that refuses to arm', { ok: false, nativeTakeover: true }],
]) {
  test(`Windows opt-in stops before desktop actions with ${label}`, async t => {
    const f = fixture(t, { arm: () => response })
    f.engine.updateConfig({ nativeTakeover: true })
    const result = await f.engine.runToCompletion('Inspect screen')
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /原生接管保护/)
    assert.deepEqual(f.frames, [])
    assert.deepEqual(f.actions, [])
    assert.deepEqual(f.guards, [{ mouseThresholdPx: 101, graceMs: 650, nativeTakeover: true }, 'disarm'])
  })
}

test('physical keyboard takeover pauses queued input and resumes on a fresh frame', { timeout: 3000 }, async t => {
  const dispatch = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(release.resolve)
  let oldRequest
  const f = fixture(t, {
    async act(request) {
      if (request.action === 'key') {
        dispatch.resolve()
        await release.promise
      }
      return { ok: true }
    },
    async stream(request, turn) {
      if (turn === 1) {
        oldRequest = request
        request.onTextDelta('k tab\nt obsolete text\n')
        await release.promise
        request.onTextDelta('t late obsolete text\ndone obsolete\n')
        return { text: '' }
      }
      const text = 'done verified current screen\n'
      request.onTextDelta(text)
      return { text }
    },
  })
  f.engine.updateConfig({ nativeTakeover: true })
  const started = await f.engine.start('Inspect the screen')
  await dispatch.promise
  f.native.emit('preempt', { reason: 'physical_keyboard_takeover' })
  assert.equal(oldRequest.signal.aborted, true)
  f.changeView('screen changed by the user')
  release.resolve()
  const paused = await started.promise
  assert.equal(paused.status, 'paused_takeover')
  assert.equal(paused.preemptReason, 'physical_keyboard_takeover')
  assert.deepEqual(f.actions.map(({ action }) => action), ['key'])

  const resumed = await f.engine.resume('Inspect the updated screen')
  assert.equal(resumed.runId, started.runId)
  const result = await resumed.promise
  assert.equal(result.status, 'completed')
  assert.equal(result.summary, 'verified current screen')
  assert.deepEqual(f.frames, ['original screen', 'screen changed by the user'])
  assert.match(f.prompts[1], /HUMAN_TAKEOVER_NACK.*Inspect the updated screen/)
  assert.deepEqual(f.actions.map(({ action }) => action), ['key'])
  assert.deepEqual(f.guards, [
    { mouseThresholdPx: 101, graceMs: 650, nativeTakeover: true }, 'disarm',
    { mouseThresholdPx: 101, graceMs: 650, nativeTakeover: true }, 'disarm',
  ])
})

for (const followup of ['resumed run', 'new run']) {
  test(`a hotkey upgrade is ignored during a ${followup}`, { timeout: 3000 }, async t => {
    const first = Promise.withResolvers(), second = Promise.withResolvers()
    const releaseFirst = Promise.withResolvers(), releaseSecond = Promise.withResolvers()
    t.after(() => { releaseFirst.resolve(); releaseSecond.resolve() })
    const f = fixture(t, {
      async stream(request, turn) {
        const [entered, release] = turn === 1 ? [first, releaseFirst] : [second, releaseSecond]
        entered.resolve(request.signal)
        await release.promise
        const text = 'done observed\n'
        request.onTextDelta(text)
        return { text }
      },
    })
    f.engine.updateConfig({ nativeTakeover: true })
    const presser = { reason: 'physical_keyboard_takeover', guardId: 1 }
    const hotkey = { reason: 'hotkey_abort', upgrade: true, guardId: 1 }

    const started = await f.engine.start('Inspect the screen')
    await first.promise
    f.native.emit('preempt', presser)
    assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
    if (followup === 'new run') {
      f.native.emit('preempt', hotkey)
      assert.equal(f.engine.getSnapshot().status, 'preempted')
      assert.equal(f.engine.getSnapshot().preemptReason, 'hotkey_abort')
    }
    releaseFirst.resolve()
    const previous = await started.promise
    if (followup === 'new run') {
      assert.equal(previous.status, 'preempted')
      await assert.rejects(f.engine.resume(), /没有处于人工接管暂停状态/)
    }

    const next = followup === 'new run'
      ? await f.engine.start('Inspect the new screen')
      : await f.engine.resume('Inspect the updated screen')
    const signal = await second.promise
    f.native.emit('preempt', hotkey)
    assert.equal(f.engine.getSnapshot().status, 'running')
    assert.equal(signal.aborted, false)
    releaseSecond.resolve()
    assert.equal((await next.promise).status, 'completed')
  })
}

test('a hotkey upgrade can only stop the pause with a matching guard ID', { timeout: 3000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(release.resolve)
  const f = fixture(t, {
    arm: () => ({ ok: true, nativeTakeover: true, guardId: 41 }),
    async stream() {
      entered.resolve()
      await release.promise
      return { text: '' }
    },
  })
  f.engine.updateConfig({ nativeTakeover: true })
  const started = await f.engine.start('Inspect the screen')
  await entered.promise
  f.native.emit('preempt', { reason: 'physical_keyboard_takeover', guardId: 41 })
  release.resolve()
  assert.equal((await started.promise).status, 'paused_takeover')

  const upgrade = { reason: 'hotkey_abort', upgrade: true }
  f.native.emit('preempt', { ...upgrade, guardId: 40 })
  assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
  assert.equal(f.engine.getSnapshot().preemptReason, 'physical_keyboard_takeover')
  f.native.emit('preempt', { ...upgrade, guardId: 41 })
  assert.equal(f.engine.getSnapshot().status, 'preempted')
  assert.equal(f.engine.getSnapshot().preemptReason, 'hotkey_abort')
  await assert.rejects(f.engine.resume(), /没有处于人工接管暂停状态/)
})

for (const failure of [
  { ok: false, error: 'input_guard_expired' },
  { ok: false, error: 'input_deadline_exceeded', released: true },
  { ok: false, error: 'input_incomplete', released: false },
]) {
  test(`${failure.error} fails the task despite a streamed completion`, { timeout: 3000 }, async t => {
    const f = fixture(t, {
      act: () => failure,
      async stream(request) {
        const text = 'k tab\nt must never be sent\ndone must never complete\n'
        request.onTextDelta(text)
        return { text }
      },
    })
    f.engine.updateConfig({ nativeTakeover: true })
    const result = await f.engine.runToCompletion('Inspect the screen')
    assert.equal(result.status, 'failed')
    assert.doesNotMatch(result.summary, /must never complete/)
    assert.equal(f.frames.length, 1)
    assert.deepEqual(f.actions.map(({ action }) => action), ['key'])
    assert.equal(f.guards.at(-1), 'disarm')
  })
}

test('approval re-arm failure blocks approved input while model output is pending', { timeout: 3000 }, async t => {
  const approval = Promise.withResolvers(), finishReply = Promise.withResolvers(), rearmed = Promise.withResolvers()
  t.after(finishReply.resolve)
  let modelReturned = false
  let modelSignal
  const f = fixture(t, {
    elements: [{ r: 'Button', n: '确认支付', x: 500, y: 500, pw: false }],
    arm(options) {
      if (options.graceMs === 650) return { ok: true, nativeTakeover: true, guardId: 1 }
      rearmed.resolve()
      return { ok: false }
    },
    async stream(request) {
      modelSignal = request.signal
      request.onTextDelta('c 500 500\nt obsolete text\n')
      await finishReply.promise
      modelReturned = true
      request.onTextDelta('done obsolete\n')
      return { text: '' }
    },
  })
  f.engine.updateConfig({ nativeTakeover: true })
  f.engine.on('event', event => { if (event.type === 'approval') approval.resolve(event.data) })
  const started = await f.engine.start('点击确认支付')
  assert.equal((await approval.promise).category, 'payment')
  assert.equal(f.engine.getSnapshot().status, 'awaiting_approval')
  assert.equal(f.guards.at(-1), 'disarm')
  // Guard setup must use the settings saved with the run.
  f.engine.updateConfig({ nativeTakeover: false, mousePreemptPx: 222 })
  assert.equal(f.engine.resolveApproval('approve').ok, true)
  await rearmed.promise
  const result = await started.promise
  assert.equal(modelReturned, false)
  assert.equal(modelSignal.aborted, true)
  finishReply.resolve()

  assert.equal(result.status, 'failed')
  assert.match(result.summary, /原生接管保护/)
  assert.equal(result.pendingApproval, null)
  assert.deepEqual(f.actions, [])
  assert.deepEqual(f.guards, [
    { mouseThresholdPx: 101, graceMs: 650, nativeTakeover: true }, 'disarm',
    { mouseThresholdPx: 101, graceMs: 500, nativeTakeover: true }, 'disarm',
  ])
})

test('a matching keyboard preempt arriving before the arm reply pauses before the first model turn', { timeout: 3000 }, async t => {
  const f = fixture(t, {
    arm() {
      f.native.emit('preempt', { reason: 'physical_mouse_takeover', guardId: 40 })
      f.native.emit('preempt', { reason: 'physical_keyboard_takeover', guardId: 41 })
      return { ok: true, nativeTakeover: true, guardId: 41 }
    },
  })
  f.engine.updateConfig({ nativeTakeover: true })
  const result = await f.engine.runToCompletion('Inspect the screen')
  assert.equal(result.status, 'paused_takeover')
  assert.equal(result.preemptReason, 'physical_keyboard_takeover')
  assert.deepEqual(f.frames, [])
  assert.deepEqual(f.actions, [])
  assert.equal(f.guards.at(-1), 'disarm')
})

test('a normal takeover from an older guard cannot pause an active model turn', { timeout: 3000 }, async t => {
  let signal
  const f = fixture(t, {
    arm: () => ({ ok: true, nativeTakeover: true, guardId: 41 }),
    async stream(request) {
      signal = request.signal
      f.native.emit('preempt', { reason: 'physical_keyboard_takeover', guardId: 40 })
      const text = 'done observed current screen\n'
      request.onTextDelta(text)
      return { text }
    },
  })
  f.engine.updateConfig({ nativeTakeover: true })
  const result = await f.engine.runToCompletion('Inspect the screen')
  assert.equal(result.status, 'completed')
  assert.equal(result.summary, 'observed current screen')
  assert.equal(signal.aborted, false)
  assert.deepEqual(f.actions, [])
})

for (const [phase, first, expected, failure] of [
  ['pointer pre-move', 'c 650 880 ', ['move'], { ok: false, error: 'input_guard_expired' }],
  ['shortcut wait', 'k ctrl+f', ['key', 'wait'], { ok: false, error: 'input_incomplete', released: false }],
]) {
  test(`fatal input error during ${phase} blocks the remaining action queue`, { timeout: 3000 }, async t => {
    const f = fixture(t, {
      act: request => request.action === expected.at(-1) ? failure : { ok: true },
      async stream(request) {
        // The parser can request a pointer move before receiving a line break.
        request.onTextDelta(first)
        await Promise.resolve()
        const tail = '\nt obsolete text\ndone obsolete\n'
        request.onTextDelta(tail)
        return { text: first + tail }
      },
    })
    f.engine.updateConfig({ nativeTakeover: true, interruptibleWaits: false })
    const result = await f.engine.runToCompletion('Inspect the screen')
    assert.equal(result.status, 'failed')
    assert.ok(result.summary.includes(failure.error))
    assert.deepEqual(f.actions.map(({ action }) => action), expected)
    assert.equal(f.frames.length, 1)
    assert.equal(f.guards.at(-1), 'disarm')
  })
}
