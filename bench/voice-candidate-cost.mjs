// Run with node bench/voice-candidate-cost.mjs. No microphone or desktop.
import assert from 'node:assert/strict'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

const replyDelayMs = 80
// Same strong frames as the Chrome benchmark, cut off before speech onset.
const burst = Buffer.from(Int16Array.from({ length: 2 * 320 },
  (_, i) => i % 320 < 240 ? 6000 * Math.sin(i * Math.PI / 16) : 0).buffer)

async function sample(early, trial) {
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: true, voiceEarlyGuard: early })
  let onsets = 0, transcriptions = 0, interpretations = 0
  engine.voiceInterpretImpl = async () => { interpretations++; return JSON.stringify({ intent: 'ignore' }) }
  const http = voiceServer(engine, async () => { transcriptions++; return '' })
  const candidates = []
  let timer, watchdog
  async function run() {
    const task = await engine.start('选择右边')
    await f.ready
    const snapshot = engine.getSnapshot()
    assert.ok(snapshot.voiceOnsetScope)
    const start = performance.now()
    const ms = ts => ts == null ? null : +(ts - start).toFixed(2)
    timer = setTimeout(() => f.tail.resolve('k right\ndone original\n'), replyDelayMs)
    const audio = endpoint(burst, snapshot, url => {
      onsets++
      return http.post(url, Buffer.alloc(0))
    }, true, {
      expectUploads: 0,
      onCandidate(url) {
        const time = performance.now()
        const response = http.post(url, Buffer.alloc(0))
        candidates.push({ time, response })
        return response
      },
    })
    const [result, reply] = await Promise.all([task.promise, f.tailFinished, audio])
    assert.equal(result.status, 'completed', result.summary)
    assert.equal(candidates.length, Number(early))
    assert.equal(onsets, 0)
    assert.equal(transcriptions, 0)
    assert.equal(interpretations, 0)
    assert.equal(f.calls.length, 1)
    assert.equal(f.captures(), 1)
    assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['right', 1]])
    const key = f.actions[0].ts
    if (early) {
      const { time, response } = candidates[0]
      assert.equal((await response).body.deferred, true)
      assert.ok(time < reply && reply < time + 200, 'Reply missed the candidate window')
      assert.ok(key >= time + 190, 'Key escaped before the candidate expired')
    }
    return {
      trial, candidateMs: ms(candidates[0]?.time), replyMs: ms(reply), keyMs: ms(key),
      waitMs: +(key - reply).toFixed(2), onsets, transcriptions, interpretations,
      captures: f.captures(), modelCalls: f.calls.length, actions: f.actions.length,
    }
  }
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Candidate trial timed out')), 4000)
    })])
  } finally {
    clearTimeout(timer)
    clearTimeout(watchdog)
    f.tail.resolve('')
    http.dispose()
    await engine.dispose()
  }
}

const runs = [false, true].map(early => ({ early, samples: [] }))
for (let trial = 1; trial <= 5; trial++) {
  for (const arm of runs) arm.samples.push(await sample(arm.early, trial))
}
for (const arm of runs) {
  const median = field => arm.samples.map(s => s[field]).sort((a, b) => a - b)[2]
  arm.medianKeyMs = median('keyMs')
  arm.medianWaitMs = median('waitMs')
}
console.log(JSON.stringify({
  scope: 'Two paced 20 ms tone frames then silence. Timed from client fixture launch. In-memory key and scripted model. Cost per synthetic trigger, not frequency.',
  replyDelayMs, extraMedianKeyMs: +(runs[1].medianKeyMs - runs[0].medianKeyMs).toFixed(2), runs,
}, null, 2))
