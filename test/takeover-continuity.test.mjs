import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'

function latch() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

const stale = { id: 1, r: 'Edit', n: 'Old field', x: 200, y: 400, w: 160, h: 50 }
const current = { id: 1, r: 'Edit', n: 'Target field', x: 700, y: 400, w: 160, h: 50 }

function takeoverFixture(platform, reason, holdTeardown = false) {
  let activeField = stale
  let selected = null
  let value = ''
  let revision = 0
  let priorRevision = -1
  let firstSignal
  const seen = []
  const prompts = []
  const writes = []
  const dispatched = []
  const guard = []
  const inputStarted = latch()
  const doneWithInput = latch()
  const teardownStarted = latch()
  const finishTeardown = latch()
  const native = Object.assign(new EventEmitter(), {
    supportsStreamingType: false,
    async armGuard() {
      guard.push('arm')
      return { ok: true }
    },
    async disarmGuard() {
      const isFirst = !guard.includes('disarm')
      guard.push('disarm')
      if (isFirst && holdTeardown) {
        teardownStarted.release()
        await finishTeardown.promise
        guard.push('teardown settled')
      }
      return { ok: true }
    },
    async dispose() {},
    async capture({ includeZoom = false } = {}) {
      const changed = priorRevision !== revision
      priorRevision = revision
      const image = Buffer.from(JSON.stringify({ field: activeField.n, value }))
      return {
        ok: true, captureTs: Date.now(), frameGen: 1, hash: String(revision),
        hammingDiff: changed ? 8 : 0, changedPixels: changed ? 60 : 0,
        hasZoom: includeZoom, jpegBase64: image.toString('base64'), bytes: image.length,
        foreground: { process: 'fixture', title: 'Takeover form', focusText: value },
        elements: [{ ...activeField, val: value }],
      }
    },
    async act({ action, x, y, text }) {
      if (action === 'move') return { ok: true }
      dispatched.push(action)
      if (action === 'click' && x === activeField.x && y === activeField.y) {
        selected = activeField
        if (selected === stale) {
          // Dispatch has entered the native bridge. Simulate takeover while
          // the bridge is returning, with a later type already in the queue.
          inputStarted.release()
          await doneWithInput.promise
        }
        return { ok: true }
      }
      if (action === 'type') {
        writes.push({ field: selected?.n, text })
        if (selected !== activeField) return { ok: false, error: 'stale_target' }
        value += text
        revision++
        return { ok: true }
      }
      return { ok: false, error: 'unexpected_action' }
    },
  })
  const engine = new SkydiveEngine({}, {
    native, platform,
    config: {
      mode: 'external', showOverlayHud: false, prewarmOnLoad: false,
      verifyBeforeDone: false, maxSteps: 5, clickToTypeSettleMs: 0,
      postActionSettleMs: 20, maxSettleWaitMs: 20,
    },
    async streamImpl({ signal, turns, onTextDelta }) {
      const frame = JSON.parse(turns[0].jpegBuffer.toString())
      seen.push(frame)
      prompts.push(turns[0].text)
      if (seen.length === 1) {
        firstSignal = signal
        onTextDelta('c #1\nt stale text\n')
        await doneWithInput.promise
        // Exercise a callback arriving even after the old signal fired.
        onTextDelta('t more stale text\ndone from stale stream\n')
        return { text: '' }
      }
      assert.ok(!signal.aborted)
      const reply = frame.field !== current.n
        ? 'fail wrong target\n'
        : frame.value === 'cedar'
          ? 'done Target field verified\n'
          : 'c #1\nt cedar\n'
      onTextDelta(reply)
      return { text: reply }
    },
  })
  return {
    engine, inputStarted, seen, prompts, writes, dispatched, guard, teardownStarted, finishTeardown,
    firstSignalAborted: () => firstSignal?.aborted,
    intervene() {
      native.emit('preempt', { reason })
      activeField = current
      selected = null
      revision++
      doneWithInput.release()
    },
    release() {
      doneWithInput.release()
      finishTeardown.release()
    },
  }
}

for (const [platform, reason] of [
  ['darwin', 'mouse_click'],
  ['darwin', 'mouse_move'],
  ['win32', 'physical_mouse_takeover'],
]) {
  test(`${platform} ${reason} pauses, drops obsolete actions, and resumes from a fresh frame`, { timeout: 4000 }, async () => {
    const f = takeoverFixture(platform, reason)
    try {
      const started = await f.engine.start('Fill Target field with cedar')
      await f.inputStarted.promise
      f.intervene()
      const paused = await started.promise
      assert.equal(paused.status, 'paused_takeover')
      assert.equal(paused.preemptReason, 'physical_mouse_takeover')
      assert.equal(f.firstSignalAborted(), true)
      assert.deepEqual(f.dispatched, ['click'])
      assert.deepEqual(f.writes, [])

      const resumed = await f.engine.resume('目标控件已打开')
      assert.equal(resumed.runId, started.runId)
      const result = await resumed.promise
      assert.equal(result.status, 'completed')
      assert.equal(result.summary, 'Target field verified')
      assert.deepEqual(f.seen.slice(0, 2).map(({ field }) => field), [stale.n, current.n])
      assert.match(f.prompts[1], /HUMAN_TAKEOVER_NACK.*目标控件已打开/)
      assert.deepEqual(f.writes, [{ field: current.n, text: 'cedar' }])
    } finally {
      f.release()
      await f.engine.dispose()
    }
  })
}

for (const reason of ['esc', 'hotkey']) {
  test(`macOS ${reason} still ends the task and discards queued actions`, { timeout: 4000 }, async () => {
    const f = takeoverFixture('darwin', reason)
    try {
      const started = await f.engine.start('Fill Target field with cedar')
      await f.inputStarted.promise
      f.intervene()
      const interrupted = await started.promise
      assert.equal(interrupted.status, 'preempted')
      assert.equal(interrupted.preemptReason, reason)
      assert.equal(f.firstSignalAborted(), true)
      assert.deepEqual(f.dispatched, ['click'])
      assert.deepEqual(f.writes, [])
      await assert.rejects(f.engine.resume())
    } finally {
      f.release()
      await f.engine.dispose()
    }
  })
}

test('a resume requested from the pause event waits for old guard teardown and arms only once', { timeout: 4000 }, async () => {
  const f = takeoverFixture('darwin', 'mouse_click', true)
  let resumeFromEvent
  const onEvent = ({ type, data }) => {
    if (type === 'state' && data.status === 'paused_takeover' && !resumeFromEvent) {
      resumeFromEvent = f.engine.resume()
    }
  }
  f.engine.on('event', onEvent)
  try {
    const started = await f.engine.start('Fill Target field with cedar')
    await f.inputStarted.promise
    f.intervene()
    await f.teardownStarted.promise
    assert.ok(resumeFromEvent, 'pause event must initiate resume')
    assert.equal(f.engine.getSnapshot().status, 'paused_takeover')
    const duplicate = assert.rejects(f.engine.resume())
    assert.deepEqual(f.guard, ['arm', 'disarm'])
    assert.equal(f.seen.length, 1)

    f.finishTeardown.release()
    assert.equal((await started.promise).status, 'paused_takeover')
    const resumed = await resumeFromEvent
    await duplicate
    assert.equal(resumed.runId, started.runId)
    assert.equal((await resumed.promise).status, 'completed')
    assert.deepEqual(f.guard.slice(0, 4), ['arm', 'disarm', 'teardown settled', 'arm'])
    assert.deepEqual(f.writes, [{ field: current.n, text: 'cedar' }])
  } finally {
    f.engine.off('event', onEvent)
    f.release()
    await f.engine.dispose()
  }
})

test('stop invalidates a pending resume before the old guard finishes', { timeout: 4000 }, async () => {
  const f = takeoverFixture('win32', 'physical_mouse_takeover', true)
  try {
    const started = await f.engine.start('Fill Target field with cedar')
    await f.inputStarted.promise
    f.intervene()
    await f.teardownStarted.promise
    const resumeRejected = assert.rejects(f.engine.resume())
    assert.equal((await f.engine.stop()).status, 'stopped')
    f.finishTeardown.release()
    await resumeRejected
    assert.equal((await started.promise).status, 'stopped')
    assert.equal(f.guard.filter(phase => phase === 'arm').length, 1)
    assert.deepEqual(f.writes, [])
  } finally {
    f.release()
    await f.engine.dispose()
  }
})

for (const [command, kind] of [['g Target field', 'system1'], ['z 200 400 Target field', 'crop_zoom']]) {
  test(`a preempted ${kind} result cannot click stale coordinates`, { timeout: 4000 }, async () => {
    const groundingStarted = latch()
    const finishGrounding = latch()
    const actions = []
    let cropCalls = 0
    const native = Object.assign(new EventEmitter(), {
      async armGuard() { return { ok: true } },
      async disarmGuard() { return { ok: true } },
      async dispose() {},
      async capture() {
        return {
          ok: true, frameGen: 1, captureTs: Date.now(), hash: 'initial',
          jpegBase64: Buffer.from('snapshot').toString('base64'),
          changedPixels: 80, foreground: { process: 'fixture', title: 'Target' },
          elements: [stale],
        }
      },
      async crop() {
        cropCalls++
        return {
          ok: true, width: 750, height: 750, monitorW: 1920, monitorH: 1080,
          jpegBase64: Buffer.from('zoomed').toString('base64'),
        }
      },
      async act({ action }) {
        actions.push(action)
        return { ok: true }
      },
    })
    const engine = new SkydiveEngine({}, {
      native, platform: 'darwin',
      config: { mode: 'external', showOverlayHud: false, prewarmOnLoad: false },
      async streamImpl({ onTextDelta }) {
        onTextDelta(command + '\n')
        return { text: command }
      },
      async grounderImpl(request) {
        assert.equal(request.kind, kind)
        groundingStarted.release()
        await finishGrounding.promise
        assert.equal(request.signal.aborted, true)
        return { x: 200, y: 400, text: 'c 200 400' }
      },
    })
    try {
      const started = await engine.start('Click Target field')
      await groundingStarted.promise
      native.emit('preempt', { reason: 'mouse_click' })
      finishGrounding.release()
      assert.equal((await started.promise).status, 'paused_takeover')
      assert.deepEqual(actions, [])
      assert.equal(cropCalls, kind === 'crop_zoom' ? 1 : 0)
    } finally {
      finishGrounding.release()
      await engine.dispose()
    }
  })
}
