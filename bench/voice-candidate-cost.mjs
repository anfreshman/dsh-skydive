// Run with node bench/voice-candidate-cost.mjs. No microphone or desktop.
import assert from 'node:assert/strict'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

const replyDelayMs = 80
// Same strong frames as the Chrome benchmark, cut off before speech onset.
const burst = Buffer.from(Int16Array.from({ length: 2 * 320 },
  (_, i) => i % 320 < 240 ? 6000 * Math.sin(i * Math.PI / 16) : 0).buffer)

async function sample(arm, trial) {
  const early = arm !== 'disabled'
  const adaptive = arm === 'adaptive'
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: true, voiceEarlyGuard: early })
  let onsets = 0, transcriptions = 0, interpretations = 0
  engine.voiceInterpretImpl = async () => { interpretations++; return JSON.stringify({ intent: 'ignore' }) }
  const http = voiceServer(engine, async () => { transcriptions++; return '' })
  const candidates = []
  const ends = []
  let resumes = 0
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
        candidates.push({ url, time, response })
        return response
      },
      onCandidateEnd(url) {
        const time = performance.now()
        const response = adaptive ? http.post(url, Buffer.alloc(0)) : undefined
        ends.push({ url, time, response })
        return response
      },
      onCandidateResume(url) {
        resumes++
        if (adaptive) return http.post(url, Buffer.alloc(0))
      },
    })
    const [result, reply] = await Promise.all([task.promise, f.tailFinished, audio])
    assert.equal(result.status, 'completed', result.summary)
    assert.equal(candidates.length, Number(early))
    // A batched or late audio callback can skip the 180–200 ms window.
    // Keep those trials and check that the fixed guard still held.
    assert.ok(ends.length <= Number(early))
    assert.equal(resumes, 0)
    assert.equal(onsets, 0)
    assert.equal(transcriptions, 0)
    assert.equal(interpretations, 0)
    assert.equal(f.calls.length, 1)
    assert.equal(f.captures(), 1)
    assert.deepEqual(f.actions.map(a => [a.combo, a.expectedFrameGen]), [['right', 1]])
    const key = f.actions[0].ts
    let released = false
    if (early) {
      const { url, time, response } = candidates[0]
      const end = ends[0]
      const candidateUrl = new URL(url, 'http://fixture.invalid')
      assert.equal((await response).body.deferred, true)
      assert.ok(time < reply && reply < time + 200, 'Reply missed the candidate window')
      if (end) {
        const endUrl = new URL(end.url, candidateUrl)
        assert.equal(endUrl.pathname, candidateUrl.pathname + '/end')
        for (const field of ['at', 'scope', 'id']) {
          assert.ok(candidateUrl.searchParams.get(field), 'Missing candidate ' + field)
          assert.equal(endUrl.searchParams.get(field), candidateUrl.searchParams.get(field))
        }
        assert.ok(end.time >= time + 179, 'End notification arrived before the 180 ms floor')
        if (adaptive) {
          released = (await end.response).body.released
          assert.equal(typeof released, 'boolean')
          if (released) assert.ok(key >= end.time, 'Key escaped before the end notification')
        }
      }
      if (!released) assert.ok(key >= time + 190, 'Key escaped before the fixed candidate expired')
    }
    return {
      trial, candidateMs: ms(candidates[0]?.time), endMs: ms(ends[0]?.time), replyMs: ms(reply), keyMs: ms(key),
      released, fixedFallback: adaptive && !released,
      waitMs: +(key - reply).toFixed(2), resumes, onsets, transcriptions, interpretations,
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

const runs = ['disabled', 'fixed', 'adaptive'].map(arm => ({ arm, samples: [] }))
const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [0, 2, 1], [1, 0, 2]]
for (const [index, order] of orders.entries()) {
  for (const armIndex of order) {
    const run = runs[armIndex]
    run.samples.push(await sample(run.arm, index + 1))
  }
}
for (const run of runs) {
  const median = field => {
    const sorted = run.samples.map(s => s[field]).sort((a, b) => a - b)
    return +((sorted[2] + sorted[3]) / 2).toFixed(2)
  }
  run.medianKeyMs = median('keyMs')
  run.medianWaitMs = median('waitMs')
}
const [disabled, fixed, adaptive] = runs
const difference = (a, b) => +(a.medianKeyMs - b.medianKeyMs).toFixed(2)
console.log(JSON.stringify({
  scope: 'Two paced 20 ms tone frames then silence. In-memory key and scripted model. Timed from client fixture launch. Fixed arm drops end and resume messages.',
  replyDelayMs,
  fixedExtraMedianKeyMs: difference(fixed, disabled),
  adaptiveExtraMedianKeyMs: difference(adaptive, disabled),
  adaptiveGainVsFixedMs: difference(fixed, adaptive),
  runs,
}, null, 2))
