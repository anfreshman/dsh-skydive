// Windows only. Real bridge framing and concurrent C# reader, simulated input.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setImmediate as flushWrites } from 'node:timers/promises'
import { PipeFixture } from './native-cancel-fixture.mjs'

const bridge = new PipeFixture({ platform: 'win32', log: s => console.error(s) })
const latency = { sleep: [], wake: [] }
const trials = 100
const arms = ['control', 'sleep', 'wake']
let sends = 0
let releases = 0
let cancelledOldSends = 0
let freshActions = 0
try {
  assert.equal((await bridge.ensureStarted()).fixture, 'simulated-input')
  const { guardId } = await bridge.armGuard({ nativeTakeover: true })
  for (let i = 0; i < trials; ++i) {
    // Rotate order within each triplet to spread out startup and timing effects.
    for (let j = 0; j < arms.length; ++j) {
      const arm = arms[(i + j) % arms.length]
      const interrupt = arm !== 'control'
      const started = once(bridge, 'pet_action', { signal: AbortSignal.timeout(2500) })
      const active = bridge.act({ action: 'drag', wake: arm !== 'sleep' })
      const [event] = await started
      assert.equal(event.action, 'fixture_drag_started')
      assert.equal(event.held, true)
      const queued = bridge.act({ action: 'click' })
      await flushWrites()
      const t0 = performance.now()
      const command = interrupt ? bridge.cancelInputs(guardId) : bridge.ping()
      const [drag, click, ack] = await Promise.all([active, queued, command])
      if (interrupt) {
        latency[arm].push(performance.now() - t0)
        cancelledOldSends += ack.sends - sends
        for (const result of [drag, click]) {
          assert.equal(result.error, 'input_cancelled')
          assert.equal(result.released, true)
        }
        assert.equal(ack.released, true)
        releases++
      } else {
        assert.ok(drag.ok && click.ok)
        sends += 2
      }
      assert.equal(ack.ok, true)
      assert.equal(ack.held, false)
      assert.equal(ack.releases, releases)
      assert.equal(ack.sends, sends)
      const fresh = await bridge.act({ action: 'key', combo: 'up' })
      assert.equal(fresh.ok, true)
      assert.equal(fresh.sends, ++sends)
      freshActions++
    }
  }
  assert.equal((await bridge.disarmGuard()).ok, true)
} finally {
  await bridge.dispose()
}
function summary(samples) {
  assert.equal(samples.length, trials)
  samples.sort((a, b) => a - b)
  const percentile = p => +samples[Math.ceil(p * samples.length) - 1].toFixed(2)
  return { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) }
}
console.log(JSON.stringify({
  scope: 'Local JS-to-C# pipes. Simulated drag delays of 20/8/8/8 ms and queued click. No desktop or microphone.',
  trialsPerArm: trials, controlOldSends: sends - freshActions, cancelledOldSends, ownedReleases: releases,
  verifiedFreshActions: freshActions,
  cancelToAckMs: { sleep: summary(latency.sleep), wake: summary(latency.wake) },
}, null, 2))
