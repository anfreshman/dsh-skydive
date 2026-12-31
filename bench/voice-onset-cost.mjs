// Run with node bench/voice-onset-cost.mjs. Synthetic background speech only.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'

const uploadMs = 800
const asrMs = 220
const tailMs = 960
const modes = ['quiet', 'upload-only', 'onset', 'lost-onset']

async function sample(mode, trial, keyMs) {
  const f = fixture({ enabled: true })
  const { engine } = f
  const enabled = mode !== 'upload-only'
  const noise = mode !== 'quiet'
  const blocked = mode === 'onset' || (noise && keyMs > uploadMs)
  engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: enabled })
  const marks = {}
  let interpretations = 0
  engine.voiceInterpretImpl = async () => {
    interpretations++
    return JSON.stringify({ intent: 'ignore' })
  }
  const http = voiceServer(engine, async () => {
    marks.asr = performance.now()
    assert.equal(engine.getSnapshot().voiceInputPending, true)
    await delay(asrMs)
    marks.recognized = performance.now()
    return '嗯嗯'
  })
  const stream = engine.streamImpl
  engine.streamImpl = async req => {
    if (!f.calls.length) return stream(req)
    f.calls.push(req)
    marks.restart = performance.now()
    assert.doesNotMatch(req.turns[0].text, /^LIVE_USER_VOICE/m)
    // The scripted model observes whether the mock key already landed.
    const text = (f.actions.length ? '' : 'k right\n') + 'done original\n'
    req.onTextDelta(text)
    return { text }
  }
  let keyTimer, tailTimer, watchdog
  async function run() {
    const task = await engine.start('选择右边')
    await f.ready
    const scope = engine.getSnapshot().voiceOnsetScope
    assert.equal(!!scope, enabled)
    const query = scope ? '?turn=v2_' + Date.now() + '_noise&scope=' + encodeURIComponent(scope) : ''
    const start = performance.now()
    const ms = ts => ts == null ? null : +(ts - start).toFixed(2)
    const old = f.calls[0]
    old.signal.addEventListener('abort', () => { marks.abort = performance.now() }, { once: true })
    // Even an uncooperative provider can finish after cancellation. Keep its
    // final line open through upload so a late WAV cannot start a new task.
    keyTimer = setTimeout(() => {
      marks.key = performance.now()
      old.onTextDelta('k right\n')
    }, keyMs)
    tailTimer = setTimeout(() => f.tail.resolve('done original\n'), tailMs)
    let intent = null
    if (noise) {
      if (mode === 'onset') assert.equal((await http.post('/skydive/voice/onset' + query)).body.held, true)
      await delay(Math.max(0, start + uploadMs - performance.now()))
      assert.equal(engine.state.status, 'running')
      const { status, body } = await http.post('/skydive/voice/utterance' + query)
      assert.equal(status, 200)
      intent = body.intent
      assert.equal(intent, 'soft_ignored')
      assert.equal(marks.key < marks.asr, keyMs < uploadMs)
      assert.ok(marks.key < marks.recognized)
    }
    const result = await task.promise
    const complete = performance.now()
    const end = await f.tailFinished
    assert.equal(result.status, 'completed', result.summary)
    assert.deepEqual(f.actions.map(a => a.combo), ['right'])
    assert.equal(f.actions[0].expectedFrameGen, blocked ? 2 : 1)
    assert.equal(interpretations, Number(noise))
    assert.equal(f.calls.length, noise ? 2 : 1)
    assert.equal(f.captures(), noise ? 2 : 1)
    if (noise) {
      assert.ok(marks.abort <= marks.asr && marks.asr < end)
      assert.ok(marks.recognized <= marks.restart)
      assert.equal(f.actions[0].ts >= marks.recognized, blocked)
      assert.equal(marks.abort < marks.key, blocked)
    }
    return {
      trial, intent, interpretations, taskModelCalls: f.calls.length, captures: f.captures(),
      cancelledBeforeTail: Number(marks.abort < end), cancelledBeforeKey: Number(marks.abort < marks.key),
      abortMs: ms(marks.abort), oldKeyMs: ms(marks.key), oldTailMs: ms(end), asrMs: ms(marks.asr),
      recognizedMs: ms(marks.recognized), restartMs: ms(marks.restart), completeMs: ms(complete),
      actions: f.actions.map(a => ({ key: a.combo, frame: a.expectedFrameGen, ms: ms(a.ts) })),
    }
  }
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Voice onset cost trial timed out')), 4000)
    })])
  } finally {
    clearTimeout(watchdog)
    clearTimeout(keyTimer)
    clearTimeout(tailTimer)
    http.dispose()
    f.tail.resolve('')
    await engine.dispose()
  }
}

const runs = []
for (const keyMs of [220, 900]) {
  const arms = modes.map(mode => ({ mode, keyMs, samples: [] }))
  for (let trial = 1; trial <= 3; trial++) {
    for (const arm of trial % 2 ? arms : [...arms].reverse()) {
      arm.samples.push(await sample(arm.mode, trial, keyMs))
    }
  }
  for (const arm of arms) {
    const median = read => arm.samples.map(read).sort((a, b) => a - b)[1]
    runs.push({ ...arm, medianKeyMs: median(s => s.actions[0].ms), medianCompleteMs: median(s => s.completeMs),
      medianTaskModelCalls: median(s => s.taskModelCalls), medianCaptures: median(s => s.captures) })
  }
}
console.log(JSON.stringify({
  scope: 'From simulated onset. Mock keys, scripted model, tone WAV and scripted ASR (嗯嗯). Same input hold in all arms. Quiet has no upload. No microphone or desktop. Measures cost per false trigger, not trigger frequency.',
  uploadMs, asrMs, tailMs, runs,
}, null, 2))
