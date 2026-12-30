import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from './voice-micro-turn.mjs'

const semanticDelayMs = 240
const directions = new Map([['上', 'up'], ['下', 'down'], ['左', 'left'], ['右', 'right']])

async function sample(fastDirection, oldReplyDelayMs, trial) {
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceFastDirection: fastDirection })
  let semanticCalls = 0
  f.engine.voiceInterpretImpl = async ({ prompt }) => {
    semanticCalls++
    await delay(semanticDelayMs)
    const text = prompt.split('USER_SPOKE: ').at(-1) || ''
    const direction = [...text.matchAll(/(上|下|左|右)边/g)].at(-1)?.[1]
    return JSON.stringify({ intent: 'steer', steer: text, direction: directions.get(direction) })
  }

  try {
    const run = await f.engine.start('选择左边')
    await f.ready
    const submittedAt = performance.now()
    const oldReply = delay(oldReplyDelayMs).then(() => f.tail.resolve('k left\ndone stale\n'))
    const [voice, result] = await Promise.all([
      f.engine.handleVoiceText('改到右边'),
      run.promise,
    ])
    await oldReply
    const oldReplyFinishedAt = await f.tailFinished
    const firstAction = f.actions[0]
    const correctedActions = f.actions.filter(action => action.combo === 'right')
    const obsoleteActions = f.actions.filter(action => action.combo === 'left')
    assert.equal(result.status, 'completed')
    assert.equal(semanticCalls, fastDirection ? 0 : 1)
    if (fastDirection || oldReplyDelayMs > semanticDelayMs || !obsoleteActions.length) {
      assert.equal(voice.intent, 'steer')
      assert.match(f.calls[1].turns[0].text, /LIVE_USER_VOICE.*改到右边/)
      assert.deepEqual(f.actions.map(action => action.combo), ['right'])
      assert.equal(firstAction.expectedFrameGen, 2)
    } else {
      assert.equal(voice.intent, 'stale_voice')
      assert.deepEqual(f.actions.map(action => action.combo), ['left'])
      assert.equal(firstAction.expectedFrameGen, 1)
    }
    return {
      trial,
      fastDirection,
      oldReplyDelayMs,
      semanticDelayMs,
      voiceIntent: voice.intent,
      status: result.status,
      semanticCalls,
      correctionToFirstActionMs: firstAction ? +(firstAction.ts - submittedAt).toFixed(2) : null,
      correctionToFirstCorrectActionMs: correctedActions[0]
        ? +(correctedActions[0].ts - submittedAt).toFixed(2) : null,
      oldReplyFinishedMs: +(oldReplyFinishedAt - submittedAt).toFixed(2),
      actionCombos: f.actions.map(action => action.combo),
      actionFrameGens: f.actions.map(action => action.expectedFrameGen),
      corrected: correctedActions.length === 1,
      obsoleteActionCount: obsoleteActions.length,
      captures: f.captures(),
    }
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
}

async function main() {
  const runs = []
  for (const oldReplyDelayMs of [50, 400]) {
    for (const fastDirection of [false, true]) {
      const samples = []
      for (let trial = 1; trial <= 5; trial++) {
        samples.push(await sample(fastDirection, oldReplyDelayMs, trial))
      }
      const elapsed = samples
        .map(sample => sample.correctionToFirstCorrectActionMs)
        .filter(Number.isFinite)
        .sort((a, b) => a - b)
      runs.push({
        fastDirection,
        oldReplyDelayMs,
        n: samples.length,
        corrected: samples.filter(sample => sample.corrected).length,
        obsoleteActions: samples.reduce((sum, sample) => sum + sample.obsoleteActionCount, 0),
        medianCorrectionToFirstCorrectActionMs: elapsed.length ? elapsed[Math.floor(elapsed.length / 2)] : null,
        semanticCalls: samples.reduce((sum, sample) => sum + sample.semanticCalls, 0),
        samples,
      })
    }
  }
  console.log(JSON.stringify({
    scope: 'In-memory mock input and scripted model. The voice semantic route waits 240 ms. The old model reply attempts a stale left key after the configured delay. Time is measured from corrected speech submission to the first dispatched action.',
    runs,
  }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
