import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from './voice-micro-turn.mjs'

const waitMs = 900
const steerAfterMs = 100
const roundMs = n => +n.toFixed(2)

async function sample(enabled, trial) {
  const f = fixture({ enabled, prefix: 'w 900\nk left\n' })
  f.engine.updateConfig({ interruptibleWaits: true })
  const waiting = Promise.withResolvers()
  f.engine.on('event', event => {
    if (event.type === 'wait_started') waiting.resolve(performance.now())
  })
  try {
    const run = await f.engine.start('选择左边')
    const waitStart = await waiting.promise
    await delay(steerAfterMs)
    const start = performance.now()
    assert.equal((await f.engine.handleVoiceText('改到上边')).intent, 'steer')
    f.tail.resolve('done stale\n')
    await f.tailFinished
    const result = await run.promise
    assert.equal(result.status, 'completed', result.summary)
    assert.deepEqual(f.actions.map(a => [a.action, a.combo, a.expectedFrameGen]), [['key', 'up', 2]])
    assert.equal(f.captures(), 2)
    assert.equal(f.calls.length, 2)
    assert.match(f.calls[1].turns[0].text, /LIVE_USER_VOICE.*改到上边/)
    assert.equal(f.calls[1].turns[0].jpegBuffer.toString(), 'frame-2')
    const action = f.actions[0]
    assert.ok(action.ts >= start)
    const expired = f.engine.history.some(e => e.kind === 'ui_wait')
    assert.equal(expired, !enabled)
    return {
      trial, steerAtMs: roundMs(start - waitStart), ms: roundMs(action.ts - start),
      combo: action.combo, frameGen: action.expectedFrameGen, waitCompleted: expired,
    }
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
}

const runs = [false, true].map(enabled => ({ enabled, samples: [] }))
for (let trial = 1; trial <= 5; trial++) {
  for (const run of runs) run.samples.push(await sample(run.enabled, trial))
}
for (const run of runs) {
  const times = run.samples.map(s => s.ms).sort((a, b) => a - b)
  Object.assign(run, { n: times.length, minMs: times[0], medianMs: times[2], maxMs: times.at(-1) })
}
console.log(JSON.stringify({
  scope: 'In-memory input and scripted intents/model. Time from steer text submission to corrected key dispatch. Enabled refers to voiceMicroTurn.',
  interruptibleWaits: true, waitMs, steerAfterMs, runs,
}, null, 2))
