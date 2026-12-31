// Run with node bench/voice-candidate-cost.mjs. No microphone or desktop.
import assert from 'node:assert/strict'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

const replyDelayMs = 80
// Same strong frames as the Chrome benchmark, cut off before speech onset.
const tone = Buffer.from(Int16Array.from({ length: 2 * 320 },
  (_, i) => i % 320 < 240 ? 6000 * Math.sin(i * Math.PI / 16) : 0).buffer)

// Same envelope and comparable energy, with a deterministic four-sample
// moving average of aperiodic noise instead of the repeating 500 Hz tone.
function noiseBurst() {
  const pcm = new Int16Array(2 * 320)
  let seed = 0x39e72a64
  for (let offset = 0; offset < pcm.length; offset += 320) {
    const history = [0, 0, 0, 0]
    for (let i = 0; i < 240; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      history[i % 4] = ((seed >>> 16) - 32768) * 0.125
      pcm[offset + i] = Math.round(history.reduce((sum, value) => sum + value, 0))
    }
  }
  return Buffer.from(pcm.buffer)
}

async function sample(arm, trial, burst) {
  const early = arm !== 'disabled'
  const adaptive = arm === 'adaptive'
  const tonal = adaptive && burst === tone
  const deadline = tonal ? 420 : 200
  const floor = tonal ? 260 : 180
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
    assert.equal(snapshot.voiceCandidateVersion, 2)
    if (arm === 'fixed') snapshot.voiceCandidateVersion = 1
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
    // A batched or late audio callback can skip the release window.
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
      assert.equal(candidateUrl.searchParams.get('profile'), tonal ? 'tonal' : null)
      assert.equal((await response).body.deferred, true)
      assert.ok(time < reply && reply < time + deadline, 'Reply missed the candidate window')
      if (end) {
        const endUrl = new URL(end.url, candidateUrl)
        assert.equal(endUrl.pathname, candidateUrl.pathname + '/end')
        for (const field of ['at', 'scope', 'id']) {
          assert.ok(candidateUrl.searchParams.get(field), 'Missing candidate ' + field)
          assert.equal(endUrl.searchParams.get(field), candidateUrl.searchParams.get(field))
        }
        assert.equal(endUrl.searchParams.get('profile'), candidateUrl.searchParams.get('profile'))
        assert.ok(end.time >= time + floor - 1, 'End notification arrived before the release floor')
        if (adaptive) {
          released = (await end.response).body.released
          assert.equal(typeof released, 'boolean')
          if (released) assert.ok(key >= end.time, 'Key escaped before the end notification')
        }
      }
      if (!released) assert.ok(key >= time + deadline - 10, 'Key escaped before the candidate expired')
    }
    return {
      trial, candidateMs: ms(candidates[0]?.time), endMs: ms(ends[0]?.time), replyMs: ms(reply), keyMs: ms(key),
      profile: early ? (tonal ? 'tonal' : 'default') : null,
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

const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [0, 2, 1], [1, 0, 2]]
async function compare(burst) {
  const runs = ['disabled', 'fixed', 'adaptive'].map(arm => ({ arm, samples: [] }))
  for (const [index, order] of orders.entries()) {
    for (const armIndex of order) {
      const run = runs[armIndex]
      run.samples.push(await sample(run.arm, index + 1, burst))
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
  return {
    fixedExtraMedianKeyMs: difference(fixed, disabled),
    adaptiveExtraMedianKeyMs: difference(adaptive, disabled),
    adaptiveGainVsFixedMs: difference(fixed, adaptive),
    runs,
  }
}
console.log(JSON.stringify({
  scope: 'Two paced 20 ms frames then silence. Top-level runs use a 500 Hz tone. Noise uses a smoothed aperiodic burst. In-memory key and scripted model. Timed from client fixture launch. Fixed arm advertises v1 and drops follow-ups.',
  replyDelayMs,
  ...await compare(tone),
  noise: await compare(noiseBurst()),
}, null, 2))
