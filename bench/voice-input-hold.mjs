// Run with node bench/voice-input-hold.mjs. No socket, microphone or desktop.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { postVoice } from './voice-upload-fixture.mjs'
import { fixture } from './voice-micro-turn.mjs'

const asrMs = 220
const oldReplyMs = 50

async function sample(enabled, scenario, trial) {
  const correction = scenario === 'correction'
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({ voiceFastDirection: true, voiceInputHold: enabled })
  let asrStart, asrEnd, replyTimer, watchdog
  const captureTimes = []
  const capture = engine.native.capture.bind(engine.native)
  engine.native.capture = (...args) => {
    captureTimes.push(performance.now())
    return capture(...args)
  }
  // The shared fixture defaults to right on a missing direction. Preserve
  // the original left goal when noise is ignored and the screen is reread.
  const stream = engine.streamImpl
  engine.streamImpl = async req => {
    if (!f.calls.length || correction) return stream(req)
    f.calls.push(req)
    assert.doesNotMatch(req.turns[0].text, /^LIVE_USER_VOICE/m)
    assert.match(req.turns[0].text, /选择左边/)
    const text = 'k left\ndone original\n'
    req.onTextDelta(text)
    return { text }
  }
  let interpretations = 0
  engine.voiceInterpretImpl = async () => {
    interpretations++
    return JSON.stringify({ intent: 'ignore' })
  }
  const run = async () => {
    const task = await engine.start('选择左边')
    await f.ready
    const start = performance.now()
    const elapsed = ts => ts == null ? null : +(ts - start).toFixed(2)
    const { status, body } = await postVoice(engine, async () => {
      asrStart = performance.now()
      replyTimer = setTimeout(() => f.tail.resolve('k left\ndone original\n'), oldReplyMs)
      await delay(asrMs)
      asrEnd = performance.now()
      return correction ? '改到右边' : '嗯嗯'
    })
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.ok, true)
    const result = await task.promise
    const oldReply = await f.tailFinished
    assert.ok(asrStart < oldReply && oldReply < asrEnd, 'Old model reply must land during transcription')
    assert.equal(result.status, 'completed', result.summary)
    const keys = f.actions.map(a => a.combo)
    const duringAsr = f.actions.filter(a => a.ts < asrEnd).length
    const wanted = correction ? 'right' : 'left'
    if (enabled) {
      assert.equal(duringAsr, 0, 'Input escaped before recognition finished')
      assert.equal(body.intent, correction ? 'steer' : 'soft_ignored')
      assert.equal(interpretations, correction ? 0 : 1)
      assert.deepEqual(keys, [wanted])
      const gen = f.actions[0].expectedFrameGen
      assert.ok(gen > 1 && captureTimes[gen - 1] >= asrEnd)
      assert.equal(f.calls.at(-1).turns[0].jpegBuffer.toString(), 'frame-' + gen)
      if (correction) {
        assert.equal(body.routeMode, 'exact_voice_direction')
        assert.match(f.calls.at(-1).turns[0].text, /LIVE_USER_VOICE.*改到右边/)
      }
    } else {
      assert.deepEqual(keys, ['left'])
      assert.equal(f.actions[0].expectedFrameGen, 1)
      assert.equal(duringAsr, 1)
      assert.equal(body.intent, 'stale_voice')
    }
    return {
      trial, status: result.status, intent: body.intent, interpretations, duringAsr,
      unwanted: keys.filter(key => key !== wanted).length,
      asrStartMs: elapsed(asrStart), asrEndMs: elapsed(asrEnd), oldReplyMs: elapsed(oldReply),
      firstActionMs: elapsed(f.actions[0].ts),
      firstCorrectMs: elapsed(f.actions.find(a => a.combo === wanted)?.ts),
      actions: f.actions.map(a => ({ combo: a.combo, frameGen: a.expectedFrameGen, ms: elapsed(a.ts) })),
    }
  }
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Voice input hold trial timed out')), 4000)
    })])
  } finally {
    clearTimeout(watchdog)
    clearTimeout(replyTimer)
    f.tail.resolve('')
    await engine.dispose()
  }
}

const runs = []
for (const scenario of ['correction', 'noise']) {
  for (const voiceInputHold of [false, true]) {
    const samples = []
    for (let trial = 1; trial <= 5; trial++) samples.push(await sample(voiceInputHold, scenario, trial))
    const sorted = samples.map(s => s.firstCorrectMs).filter(Number.isFinite).sort((a, b) => a - b)
    runs.push({
      scenario, voiceInputHold, n: samples.length, correct: sorted.length,
      unwanted: samples.reduce((sum, s) => sum + s.unwanted, 0),
      duringAsr: samples.reduce((sum, s) => sum + s.duringAsr, 0),
      medianFirstCorrectMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
      samples,
    })
  }
}
console.log(JSON.stringify({
  scope: 'In-process HTTP handler with synthetic PCM16 WAV, scripted ASR and model, mock desktop. Times from WAV request to dispatch, excluding recording and endpoint detection.',
  asrMs, oldReplyMs, runs,
}, null, 2))
