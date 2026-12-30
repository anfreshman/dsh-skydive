import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'

const field = { id: 2, r: 'Edit', n: 'Confirmation code', x: 640, y: 400, w: 180, h: 45 }
const button = { id: 1, r: 'Button', n: 'Continue', x: 160, y: 200, w: 120, h: 45 }

function latch() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

function waitForTail(gate, signal) {
  let cancel
  return new Promise((resolve, reject) => {
    cancel = () => reject(new DOMException('Scripted stream was cancelled', 'AbortError'))
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    gate.promise.then(resolve)
  }).finally(() => signal.removeEventListener('abort', cancel))
}

async function runCase({ checkpointStopStream, dispatchFails = false, releaseTailAt }) {
  const events = []
  const actions = []
  const modelFrames = []
  const tail = latch()
  const submitAttempt = latch()
  const failedSubmit = latch()
  let revision = 0
  let seenRevision = -1
  let phase = 'start'
  let focused = false
  let value = ''
  const native = Object.assign(new EventEmitter(), {
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    async capture({ includeZoom, includeCheckpointSignals }) {
      events.push(`capture:${phase}`)
      const changed = seenRevision !== revision
      seenRevision = revision
      if (releaseTailAt === 'capture' && includeCheckpointSignals &&
          events.filter(event => event === 'capture:details').length >= 2) tail.release()
      const jpeg = Buffer.from(JSON.stringify({ phase, value }))
      return {
        ok: true, frameGen: 1, captureTs: Date.now(), hash: String(revision), hasZoom: Boolean(includeZoom),
        jpegBase64: jpeg.toString('base64'), bytes: jpeg.length,
        changedPixels: changed ? 80 : 0, hammingDiff: changed ? 8 : 0,
        foreground: { process: 'test', title: phase, focusText: focused ? value : '' },
        elements: phase === 'start' ? [button] : [{ ...field, val: value }],
      }
    },
    async act({ action, x, y, text }) {
      actions.push({ action, x, y, text })
      if (action === 'move') return { ok: true }
      if (action === 'click' && x === button.x && y === button.y && phase === 'start') {
        submitAttempt.release()
        if (dispatchFails) {
          await failedSubmit.promise
          return { ok: false, error: 'scripted_dispatch_rejected' }
        }
        phase = 'details'
        revision++
        events.push('dispatch:checkpoint')
        return { ok: true }
      }
      if (action === 'click' && x === field.x && y === field.y && phase === 'details') {
        focused = true
        return { ok: true }
      }
      if (action === 'type' && focused) {
        value += text
        revision++
        return { ok: true }
      }
      return { ok: false, error: 'unexpected_fixture_action' }
    },
  })
  const engine = new SkydiveEngine({}, {
    native,
    config: {
      mode: 'external', actionCheckpoints: true, checkpointStopStream, verifyBeforeDone: false,
      maxSteps: 6, showOverlayHud: false, prewarmOnLoad: false, postActionSettleMs: 20,
      maxSettleWaitMs: 20, clickToTypeSettleMs: 0,
    },
    async streamImpl({ signal, turns, onTextDelta }) {
      const frame = JSON.parse(turns[0].jpegBuffer.toString())
      modelFrames.push(frame)
      events.push(`model:${modelFrames.length}`)
      assert.equal(signal.aborted, false)
      if (modelFrames.length === 1) {
        onTextDelta('c #1\n')
        if (dispatchFails) {
          await submitAttempt.promise
          events.push('tail:failure')
          failedSubmit.release()
          throw new Error('scripted transport failure')
        }
        onTextDelta('c 370 ')
        onTextDelta('450\nt outdated text\ndone stale claim\n')
        try {
          await waitForTail(tail, signal)
          events.push('tail:close')
          return { text: 'c #1\nc 370 450\nt outdated text\ndone stale claim\n' }
        } catch (error) {
          events.push('tail:abort')
          throw error
        }
      }
      if (modelFrames.length === 2) {
        if (releaseTailAt === 'next-model') tail.release()
        const text = frame.phase === 'details' ? 'c #2\nt cedar\n' : 'fail stale listing\n'
        onTextDelta(text)
        return { text }
      }
      const text = frame.value === 'cedar' ? 'done verified code\n' : 'fail missing code\n'
      onTextDelta(text)
      return { text }
    },
  })
  // A broken optimization should fail with an observed natural tail closure,
  // not leave the suite hanging. Passing tests do not depend on this timer.
  const watchdog = setTimeout(tail.release, 2000)
  try {
    const result = await engine.runToCompletion('Open details and enter confirmation code cedar')
    return { events, actions, modelFrames, result, value }
  } finally {
    clearTimeout(watchdog)
    failedSubmit.release()
    await engine.dispose()
  }
}

function assertFreshCompletion({ actions, modelFrames, result, value }) {
  assert.equal(result.status, 'completed')
  assert.equal(result.summary, 'verified code')
  assert.equal(value, 'cedar')
  assert.deepEqual(modelFrames, [
    { phase: 'start', value: '' },
    { phase: 'details', value: '' },
    { phase: 'details', value: 'cedar' },
  ])
  assert.deepEqual(actions.filter(({ action }) => action !== 'move'), [
    { action: 'click', x: button.x, y: button.y, text: undefined },
    { action: 'click', x: field.x, y: field.y, text: undefined },
    { action: 'type', x: undefined, y: undefined, text: 'cedar' },
  ])
  assert.ok(!actions.some(({ x, y }) => x === 370 && y === 450), 'discarded tail must not pre-move')
}

test('checkpoint baseline waits for natural tail closure even after new frames are captured', async () => {
  const outcome = await runCase({ checkpointStopStream: false, releaseTailAt: 'capture' })
  assertFreshCompletion(outcome)
  const compared = outcome.events.filter(event => event !== 'capture:start')
  assert.deepEqual(compared.slice(0, 6), [
    'model:1', 'dispatch:checkpoint', 'capture:details', 'capture:details', 'tail:close', 'model:2',
  ])
  assert.ok(!outcome.events.includes('tail:abort'))
})

test('a successful checkpoint stops only its own transport and starts the next model turn before natural closure', async () => {
  const outcome = await runCase({ checkpointStopStream: true, releaseTailAt: 'next-model' })
  assertFreshCompletion(outcome)
  const { events } = outcome
  assert.ok(events.includes('tail:abort'), 'the first transport must be intentionally aborted')
  assert.ok(!events.includes('tail:close'), 'the second turn does not wait for the tail to close')
  assert.ok(events.indexOf('dispatch:checkpoint') < events.indexOf('tail:abort'))
  assert.ok(events.indexOf('tail:abort') < events.indexOf('model:2'))
  assert.ok(events.slice(0, events.indexOf('model:2')).filter(event => event === 'capture:details').length >= 2)
})

test('an unexpected transport failure before a successful checkpoint still fails the run', async () => {
  const { events, actions, modelFrames, result, value } = await runCase({ checkpointStopStream: true, dispatchFails: true })
  assert.equal(result.status, 'failed')
  assert.equal(result.summary, 'scripted transport failure')
  assert.equal(modelFrames.length, 1)
  assert.equal(value, '')
  assert.deepEqual(actions.filter(({ action }) => action !== 'move').map(({ action }) => action), ['click'])
  assert.ok(!events.includes('tail:abort'))
  assert.ok(!events.includes('dispatch:checkpoint'))
})

test('user cancellation detaches a provider that ignores abort and rejects late actions', { timeout: 2500 }, async () => {
  const entered = latch()
  const tail = latch()
  const lateEmission = latch()
  const actions = []
  const native = Object.assign(new EventEmitter(), {
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    async capture() {
      return { ok: true, jpegBase64: 'eA==', frameGen: 1, elements: [button] }
    },
    async act(action) { actions.push(action); return { ok: true } },
  })
  const engine = new SkydiveEngine({}, {
    native,
    config: { mode: 'external', verifyCompletionEvidence: true, showOverlayHud: false, prewarmOnLoad: false },
    async streamImpl({ onTextDelta }) {
      onTextDelta('t unfinished')
      entered.release()
      await tail.promise
      onTextDelta(' text\nc #1\ndone stale\n')
      lateEmission.release()
      throw new Error('late provider disconnect')
    },
  })
  native.supportsStreamingType = false
  const fallback = setTimeout(tail.release, 2000)
  try {
    const { promise } = await engine.start('Enter a fixture value')
    await entered.promise
    await engine.stop()
    assert.equal((await promise).status, 'stopped')
    tail.release()
    await lateEmission.promise
    assert.deepEqual(actions, [])
    assert.equal(engine.getSnapshot().status, 'stopped')
  } finally {
    clearTimeout(fallback)
    tail.release()
    await engine.dispose()
  }
})
