import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'
import { checkpointChangeIsOutsideControls, checkpointFingerprint, checkpointStructureChanged } from '../lib/checkpoints.js'
import { NativeBridge } from '../lib/native-bridge.js'

const hex = (value) => value.toString(16).padStart(16, '0')
const control = (n, x, r = 'Edit') => ({ r, n, x, y: 200, w: 80, h: 35 })
const original = { phase: 'original', hash: hex(0), elements: [control('Name', 100), control('Continue', 250, 'Button')] }
const loading = { phase: 'loading', hash: hex(0xff), elements: [control('Loading', 250, 'ProgressBar')] }
const ready = { phase: 'ready', hash: hex(0xffff), elements: [control('Code', 400), control('Notes', 100)] }

function frame(view, previous, options = {}) {
  const changed = view.hash !== previous.hash
  return {
    ok: true,
    frameGen: options.frameGen ?? 1,
    captureTs: Date.now(),
    hash: view.hash,
    hammingDiff: changed ? 8 : 0,
    changedPixels: changed ? 80 : 0,
    jpegBase64: Buffer.from(view.phase).toString('base64'),
    foreground: { process: 'mock', title: 'form', ...view.foreground },
    elements: view.elements,
    ...(view.busy === true ? { busy: true } : {}),
  }
}

async function observe(viewAt, {
  fastHash, hadEarlierActions = false, checkpointFastProbe = true,
  platform = 'win32', signal = new AbortController().signal,
} = {}) {
  let previous = original
  let start
  const captures = []
  const probes = []
  const elapsed = () => performance.now() - start
  const native = Object.assign(new EventEmitter(), {
    async dispose() {},
    async capture() {
      const view = await viewAt(elapsed(), captures.length)
      captures.push(view.phase)
      const cap = frame(view, previous, { frameGen: captures.length + 1 })
      previous = view
      return cap
    },
    ...(fastHash && {
      async fastHash() {
        const probe = await fastHash(elapsed(), probes.length)
        probes.push(probe)
        return probe
      },
    }),
  })
  const engine = new SkydiveEngine({}, { native, platform })
  try {
    start = performance.now()
    const result = await engine._observeCheckpointFrame({
      mode: 'external', postActionSettleMs: 20, checkpointMaxWaitMs: 650, checkpointFastProbe,
    }, signal, { before: frame(original, original), includeZoom: false, hadEarlierActions })
    return { result, captures, probes }
  } finally {
    await engine.dispose()
  }
}

function assertReady({ result, captures }) {
  assert.equal(result.checkpointSettle.outcome, 'stable')
  assert.equal(result.checkpointSettle.samples, captures.length)
  assert.deepEqual(captures.slice(-2), ['ready', 'ready'])
  assert.equal(result.jpegBuffer.toString(), 'ready')
  assert.equal(result.cap.frameGen, captures.length + 1)
}

test('checkpoint observer retains full-frame confirmation when the bridge lacks a probe', async () => {
  const observed = await observe((_ms, index) => index === 0 ? original : ready)
  assertReady(observed)
  assert.equal(observed.result.checkpointSettle.probes, 0)
  assert.equal(observed.result.checkpointSettle.probeFailures, 0)
})

test('a constant cheap probe cannot conceal a delayed control change', async () => {
  // A semantic change may leave the coarse perceptual hash unchanged.
  const changed = { ...ready, hash: original.hash }
  const observed = await observe((ms) => ms < 320 ? original : changed, {
    fastHash: () => ({ ok: true, hash: original.hash, hammingDiff: 0 }),
  })
  assertReady(observed)
  assert.equal(observed.result.checkpointSettle.structureChanged, true)
  assert.ok(observed.probes.length > 0, 'fixture must exercise the probe path')
  assert.equal(observed.result.checkpointSettle.probes, observed.probes.length)
})

test('expensive probes leave time to capture and confirm a late semantic change', async () => {
  const observed = await observe(ms => ms < 500 ? original : ready, {
    async fastHash() {
      await new Promise(resolve => setTimeout(resolve, 58))
      return { ok: true, hash: original.hash }
    },
  })
  assertReady(observed)
  assert.ok(observed.probes.length > 0)
})

test('aborting a stalled checkpoint probe releases the observer before the probe returns', { timeout: 1500 }, async () => {
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  const stalled = Promise.withResolvers()
  const observation = observe(() => original, {
    signal: controller.signal,
    fastHash() { entered.resolve(); return stalled.promise },
  })
  await entered.promise
  controller.abort()
  const nextTick = new Promise(resolve => setImmediate(() => resolve(null)))
  const aborted = await Promise.race([observation, nextTick])
  assert.ok(aborted, 'must detach on abort instead of waiting for the probe deadline')
  const { result, captures } = aborted
  assert.equal(result, null)
  assert.deepEqual(captures, ['original'])
  stalled.reject(new Error('late probe error'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(captures, ['original'])
})

test('a stalled probe forfeits its slot to a full capture and cannot replace the confirmed frame', { timeout: 1500 }, async () => {
  const stalled = Promise.withResolvers()
  let calls = 0
  const observed = await observe((_ms, index) => index === 0 ? original : ready, {
    fastHash() { calls++; return stalled.promise },
  })
  assert.equal(calls, 1)
  assert.equal(observed.result.checkpointSettle.probeFailures, 1)
  assertReady(observed)
  stalled.resolve({ ok: true, hash: original.hash, frameGen: 999 })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(observed.captures, ['original', 'ready', 'ready'])
  assertReady(observed)
})

test('abort drains a pending full capture before returning and never publishes its frame', { timeout: 1500 }, async () => {
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  const capture = Promise.withResolvers()
  const observation = observe(() => {
    entered.resolve()
    return capture.promise
  }, { signal: controller.signal })
  await entered.promise
  controller.abort()
  const nextTick = new Promise(resolve => setImmediate(() => resolve('pending')))
  assert.equal(await Promise.race([observation, nextTick]), 'pending')
  capture.resolve(ready)
  const { result, captures } = await observation
  assert.equal(result, null)
  assert.deepEqual(captures, ['ready'])
})

test('the probe switch and macOS both preserve full-only scheduling', async () => {
  const fastHash = () => { throw new Error('probe should stay off') }
  for (const opts of [{ platform: 'darwin' }, { checkpointFastProbe: false }]) {
    const observed = await observe((_ms, index) => index === 0 ? original : ready, { fastHash, ...opts })
    assertReady(observed)
    assert.equal(observed.result.checkpointSettle.probes, 0)
  }
})

test('a stable-looking progress indicator does not confirm the resulting layout', async () => {
  const observed = await observe((ms) => ms < 320 ? loading : ready, { hadEarlierActions: true })
  assert.ok(observed.captures.includes('loading'), 'fixture must sample the intermediate layout')
  assertReady(observed)
})

test('a capture-local busy signal does not need an interactive progress node', async () => {
  const loadingWithoutControls = {
    ...loading,
    busy: true,
    elements: [control('Cancel', 100, 'Button'), control('Help', 250, 'Button')],
  }
  const observed = await observe((ms) => ms < 320 ? loadingWithoutControls : ready)
  assert.ok(observed.captures.includes('loading'), 'fixture must sample the intermediate layout')
  assertReady(observed)
})

test('a visual flash back to the baseline remains unconfirmed at the default deadline', async () => {
  const flash = { ...original, phase: 'flash', hash: hex(0xffff_ffff) }
  const { result, captures } = await observe((_ms, index) => index === 0 ? flash : original)
  assert.deepEqual(captures.slice(0, 2), ['flash', 'original'])
  assert.equal(result.checkpointSettle.outcome, 'timed_out')
  assert.equal(result.checkpointSettle.structureChanged, false)
  assert.equal(result.jpegBuffer.toString(), 'original')
})

test('probe evidence is followed by a quiet full frame and delivers that full frame', async () => {
  const observed = await observe((ms) => ms < 180 ? original : ready, {
    fastHash: (ms) => ({ ok: true, hash: ms < 180 ? original.hash : ready.hash, hammingDiff: ms < 180 ? 0 : 8 }),
  })
  assertReady(observed)
  assert.ok(observed.probes.length > 0, 'fixture must exercise the probe path')
})

test('a failed probe falls back to full captures before returning a protected frame', async () => {
  const protectedView = { ...ready, phase: 'protected', foreground: { isSecureDesktop: true } }
  const observed = await observe((ms) => ms < 250 ? original : protectedView, {
    fastHash: () => ({ ok: false, error: 'unknown command' }),
  })
  assert.equal(observed.result.checkpointSettle.outcome, 'protected')
  assert.ok(observed.result.checkpointSettle.probeFailures > 0)
  assert.equal(observed.result.cap.foreground.isSecureDesktop, true)
  assert.equal(observed.result.jpegBuffer.toString(), 'protected')
})

test('a changed control size participates in stability even if its centre did not move', () => {
  const resized = { ...original, elements: [{ ...original.elements[0], w: 200 }, original.elements[1]] }
  assert.equal(checkpointStructureChanged(checkpointFingerprint(original), checkpointFingerprint(resized)), true)
})

test('a single missing control invalidates a matching visual confirmation', async () => {
  const premature = { ...ready, phase: 'premature', hash: original.hash }
  const missing = { ...premature, phase: 'missing', elements: [ready.elements[1]] }
  const final = { ...ready, hash: original.hash, elements: [{ ...ready.elements[0], x: 700 }, ready.elements[1]] }
  const observed = await observe((_ms, index) => index === 0 ? premature : index === 1 ? missing : final)
  assert.deepEqual(observed.captures, ['premature', 'missing', 'ready', 'ready'])
  assertReady(observed)
})

test('animation filtering requires known geometry away from controls and the action point', () => {
  const target = { x: 250, y: 200 }
  const before = frame(original, original)
  const after = frame(ready, original)
  assert.equal(checkpointChangeIsOutsideControls(before, { ...after, diffBox: [700, 50, 900, 120] }, target), true)
  assert.equal(checkpointChangeIsOutsideControls(before, { ...after, diffBox: { x1: 700, y1: 50, x2: 900, y2: 120 } }, target), true)
  assert.equal(checkpointChangeIsOutsideControls(before, { ...after, diffBox: [390, 190, 420, 215] }, target), false)
  assert.equal(checkpointChangeIsOutsideControls(before, { ...after, diffBox: [700, 50, 900, 120] }, null), false)
  assert.equal(checkpointChangeIsOutsideControls(before, { ...after, diffBox: [750, 50, 700, 120] }, target), false)
})

test('the native bridge requests checkpoint signals only for opted-in captures', async () => {
  const capture = NativeBridge.prototype.capture
  const payloads = []
  const bridge = { send: (command, payload) => payloads.push({ command, payload }) }
  await capture.call(bridge)
  await capture.call(bridge, { includeCheckpointSignals: true })
  assert.deepEqual(payloads.map(({ command, payload }) => [command, payload.includeCheckpointSignals]), [
    ['capture', undefined], ['capture', true],
  ])
})
