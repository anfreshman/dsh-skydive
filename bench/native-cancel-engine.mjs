// Real engine, bridge, cancellation and pipe. Scripted model, frames and input.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { SkydiveEngine } from '../lib/engine.js'
import { PipeFixture } from './native-cancel-fixture.mjs'

let round
class EnginePipe extends PipeFixture {
  async capture() {
    const frameGen = ++round.frames
    if (frameGen > 1) {
      assert.ok(round.released && round.recognized)
      assert.equal(round.pending, 0)
    }
    return { ok: true, frameGen, captureTs: Date.now(), hash: String(frameGen),
      changedPixels: 70, jpegBase64: Buffer.from('frame ' + frameGen).toString('base64'),
      foreground: { process: 'fixture', title: 'Voice cancel test' }, elements: [] }
  }
  async cancelInputs(guardId) {
    round.cancels++
    round.pending++
    const ack = await super.cancelInputs(guardId)
    assert.ok(ack.ok && ack.released && !ack.held)
    assert.equal(ack.sends, round.index)
    assert.equal(ack.releases, round.index + 1)
    round.pending--
    round.released = true
    return ack
  }
  async act(request) {
    const result = await super.act({ ...request, wake: true })
    round.actions.push([request.action, request.combo, request.expectedFrameGen, result.error])
    return result
  }
}

const native = new EnginePipe({ platform: 'win32' })
const engine = new SkydiveEngine({}, {
  platform: 'win32', native,
  config: { mode: 'external', maxSteps: 3, prewarmOnLoad: false, showOverlayHud: false,
    verifyBeforeDone: false, nativeTakeover: true, voiceMicroTurn: true, voiceInputHold: true,
    voiceOnsetHold: true, voiceFastDirection: true },
  async streamImpl(request) {
    const trial = round
    const text = trial.frames === 1 ? 'd 100 100 600 600\n' : 'k up\ndone corrected\n'
    request.onTextDelta(text)
    if (trial.frames === 1) {
      await trial.tail.promise
      request.onTextDelta('k enter\ndone obsolete\n')
    }
    return { text }
  },
})
const trials = 50
const counts = { beforeAck: 0, afterAck: 0 }
try {
  assert.equal((await native.ensureStarted()).fixture, 'simulated-input')
  for (let index = 0; index < 2 * trials; index++) {
    const arm = index % 2 ? 'afterAck' : 'beforeAck'
    round = { index, frames: 0, pending: 0, cancels: 0, actions: [], tail: Promise.withResolvers() }
    const signal = AbortSignal.timeout(3000)
    const started = once(native, 'pet_action', { signal })
    const run = await engine.start('Move the highlighted item')
    const [event] = await started
    assert.equal(event.action, 'fixture_drag_started')
    assert.equal(event.held, true)
    const target = engine.captureVoiceTarget()
    const id = 'v2_' + Date.now() + '_press-manual'
    const hold = engine.beginVoiceInputHold(target, 3000, true, id)
    assert.ok(hold)
    assert.equal(engine.getSnapshot().voicePressTurn, '')
    round.tail.resolve()
    if (arm === 'afterAck') {
      while (engine.getSnapshot().voicePressTurn !== id) await once(engine, 'event', { signal })
    }
    assert.equal(round.released === true, arm === 'afterAck')
    assert.equal(hold.beginRecognition(), true)
    assert.equal((await engine.handleVoiceText('改到上边', { target })).intent, 'steer')
    round.recognized = true
    hold.finish()
    const result = await run.promise
    assert.equal(result.status, 'completed', result.summary)
    assert.equal(round.frames, 2)
    assert.deepEqual(round.actions, [['drag', undefined, 1, 'input_cancelled'], ['key', 'up', 2, undefined]])
    const stats = await native.ping()
    assert.equal(stats.sends, index + 1)
    assert.equal(stats.releases, index + 1)
    assert.equal(stats.held, false)
    assert.equal(round.cancels, 1)
    counts[arm] += round.cancels
  }
} finally {
  round?.tail.resolve()
  await engine.dispose()
}
console.log(JSON.stringify({ scope: 'Local engine and JS/C# pipe, simulated drag, capture, voice text and model.',
  trialsPerArm: trials, cancellationRequests: counts, verifiedCorrections: 2 * trials,
  staleSends: 0, heldAfterCompletion: 0 }, null, 2))
