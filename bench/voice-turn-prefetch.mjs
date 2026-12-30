/**
 * Compare voice ingress to first native action in a simulated desktop.
 * Usage: node bench/voice-turn-prefetch.mjs [--baseline-only]
 * Simulated speech and silence drive HTTP timing. No recording or real input.
 * Optional timing inputs: SKYDIVE_BENCH_STT_MS, SKYDIVE_BENCH_CAPTURE_MS,
 * SKYDIVE_BENCH_INTERPRET_MS, SKYDIVE_BENCH_MODEL_MS, SKYDIVE_BENCH_PAIRS.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'
import { registerHttp } from '../lib/http.js'

function input(name, fallback, min, max) {
  const value = process.env[name] == null ? fallback : Number(process.env[name])
  assert.ok(Number.isInteger(value) && value >= min && value <= max, `${name} must be an integer from ${min} to ${max}`)
  return value
}

const delays = {
  stt: input('SKYDIVE_BENCH_STT_MS', 100, 1, 2000),
  capture: input('SKYDIVE_BENCH_CAPTURE_MS', 55, 1, 2000),
  interpret: input('SKYDIVE_BENCH_INTERPRET_MS', 35, 0, 2000),
  model: input('SKYDIVE_BENCH_MODEL_MS', 25, 0, 2000),
}
const pairs = input('SKYDIVE_BENCH_PAIRS', 10, 1, 100)
const baselineOnly = process.argv.includes('--baseline-only')
const arms = baselineOnly ? ['legacy'] : ['legacy', 'ingress', 'tail']
const silenceMs = 480
const leadMs = 180
const defaultTimings = delays.stt === 100 && delays.capture === 55 && delays.interpret === 35 && delays.model === 25
const goal = 'Click the blue button'
const button = { id: 1, r: 'Button', n: 'Blue button', x: 240, y: 180, w: 100, h: 36 }
function makePcm16Wav() {
  const samples = 160
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8)
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40)
  return wav
}
const rounded = value => +value.toFixed(3)
const median = values => {
  const ordered = [...values].sort((a, b) => a - b)
  const middle = Math.floor(ordered.length / 2)
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2
}

async function trial({ arm, index, scenario = 'short-speech' }) {
  const enabled = arm !== 'legacy'
  const collision = scenario === 'same-hash-move'
  const movesDuringAsr = scenario === 'changed-during-asr' || collision
  const marks = {}
  const actions = []
  const captures = []
  const modelFrames = []
  const captureJobs = []
  let clicked = false
  let ingress
  let route
  const now = () => performance.now() - ingress
  const expectsStart = !['ignore', 'invalid-wav'].includes(scenario)
  const speechMs = scenario === 'short-speech' ? 350
    : scenario === 'long-speech' ? 1800
      : (movesDuringAsr || ['changed-target', 'slow-capture'].includes(scenario)) ? 620 : 0
  const tail = speechMs > 0 && arm === 'tail'
  const onset = speechMs > 0 && arm === 'legacy'
  const turn = 'voice_' + scenario + '_' + (index || 0)
  const times = scenario === 'stale' ? { stt: 530, capture: 115, interpret: 10, model: 5 }
    : scenario === 'stalled' ? { stt: 100, capture: 55, interpret: 10, model: 5 }
      : scenario === 'slow-capture' ? { ...delays, capture: 350 } : delays

  const ctx = {
    webServer: { register(spec) { route = spec.handler; return () => {} } },
    speechToText: {
      snapshot: () => ({ providers: [{ id: 'sensevoice-local', phase: 'ready' }] }),
      listProviders: () => [{ id: 'sensevoice-local' }],
      resolve: spec => spec,
      async transcribe() {
        marks.sttStart = now()
        await sleep(times.stt)
        if (movesDuringAsr) moveTarget()
        marks.sttEnd = now()
        return scenario === 'ignore' ? 'The room sounds quiet' : goal
      },
    },
  }
  const foreground = { process: 'fixture', title: 'Voice benchmark', pid: 101, handle: '1234' }
  // Moving a button inside the same window does not advance frameGen.
  const frameGen = 1
  const coarseHash = (version, pressed) => pressed ? 'pressed' : collision ? 'same' : 'unpressed-' + version
  const probes = []
  let targetVersion = 1
  let activeButton = { ...button }
  function moveTarget() {
    targetVersion++
    activeButton = { ...button, x: 360, y: 260 }
  }
  const native = Object.assign(new EventEmitter(), {
    async armGuard() {
      // The stock native command loop serializes guard setup behind a capture.
      // Keep 'stalled' as the separate concurrent-bridge failure case.
      if (scenario !== 'stalled') await Promise.all(captureJobs)
      return { ok: true }
    },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    capture({ includeZoom, includeVoiceSignature } = {}) {
      const capture = { id: captures.length + 1, start: now(), targetVersion, clicked,
        hash: coarseHash(targetVersion, clicked), voiceSignature: includeVoiceSignature ? String(targetVersion) : null }
      const target = activeButton
      const captureTs = Date.now()
      const captureDelay = scenario === 'stalled' && capture.id === 1 ? 350 : times.capture
      captures.push(capture)
      const job = (async () => {
        await sleep(captureDelay)
        capture.end = now()
        return {
          ok: true, frameGen, captureTs, hash: capture.hash,
          ...(includeVoiceSignature ? { voiceSignature: capture.voiceSignature } : {}),
          hasZoom: Boolean(includeZoom), width: 800, height: 600, foreground,
          elements: [{ ...target, n: capture.clicked ? 'Blue button pressed' : button.n }],
          jpegBase64: Buffer.from(JSON.stringify({ captureId: capture.id, clicked: capture.clicked,
            targetVersion: capture.targetVersion, x: target.x, y: target.y })).toString('base64'),
        }
      })()
      captureJobs.push(job)
      return job
    },
    async fastHash() {
      await sleep(5)
      const hash = coarseHash(targetVersion, clicked)
      const hint = { ok: true, frameGen, hash, hammingDiff: hash === captures.at(-1)?.hash ? 0 : 10,
        voiceSignature: String(targetVersion), foregroundHandle: foreground.handle }
      probes.push(hint)
      return hint
    },
    async act({ action, x, y, expectedFrameGen }) {
      const correct = x === activeButton.x && y === activeButton.y
      actions.push({ action, x, y, expectedFrameGen, targetVersion, correct, at: now() })
      if (expectedFrameGen !== frameGen) return { ok: false, error: 'wrong_fixture_frame' }
      if (!correct) return { ok: false, error: 'wrong_fixture_target' }
      if (action === 'move') return { ok: true }
      if (action === 'click' && !clicked) {
        clicked = true
        return { ok: true }
      }
      return { ok: false, error: 'unexpected_fixture_action' }
    },
  })
  const engine = new SkydiveEngine(ctx, {
    native,
    config: {
      voiceTurnPrefetch: enabled, prewarmOnLoad: false, showOverlayHud: false,
      verifyBeforeDone: false, verifyCompletionEvidence: true, maxSteps: 3,
      postActionSettleMs: 20, maxSettleWaitMs: 20,
    },
    async voiceInterpretImpl() {
      marks.interpretStart = now()
      await sleep(times.interpret)
      marks.interpretEnd = now()
      return JSON.stringify(scenario === 'ignore' ? { intent: 'ignore' } : { intent: 'start', newGoal: goal })
    },
    async streamImpl({ turns, onTextDelta }) {
      const frame = JSON.parse(turns[0].jpegBuffer.toString())
      modelFrames.push({ ...frame, at: now(), goalMatches: turns[0].text.includes(`GOAL: ${goal}`) })
      await sleep(times.model)
      const text = frame.clicked ? 'done The blue button is pressed\n' : `c ${frame.x} ${frame.y}\n`
      onTextDelta(text)
      return { text }
    },
  })
  const http = registerHttp(ctx, { engine })
  let finish
  const completed = new Promise(resolve => { finish = resolve })
  engine.on('event', ({ type, data }) => {
    if (type === 'state' && data.status === 'running' && data.goal === goal) marks.accepted ??= now()
    if (type === 'state' && ['completed', 'failed', 'stopped', 'preempted'].includes(data.status)) finish(data)
  })

  try {
    assert.equal(http.ok, true)
    ingress = performance.now()
    // Model the time after speech onset was detected. Keep the same silence
    // interval for each arm. The warmup response must not delay WAV ingress.
    marks.speechStart = now()
    const warmup = suffix => route(Object.assign(Readable.from([]), {
      method: 'POST', url: '/skydive/voice/warmup' + suffix, headers: {},
    }), {
      writeHead(code) { marks.warmupStatus = code },
      end(text) { marks.warmup = JSON.parse(text) },
    })
    let warmed = onset ? warmup('') : Promise.resolve()
    if (speechMs) {
      await sleep(Math.floor(speechMs / 2))
      if (scenario === 'changed-target') moveTarget()
      await sleep(speechMs - Math.floor(speechMs / 2))
    }
    marks.speechEnd = now()
    if (speechMs) {
      await sleep(silenceMs - leadMs)
      if (tail) warmed = warmup('?phase=tail&turn=' + turn)
      await sleep(leadMs)
    }
    marks.wavIngress = now()
    const req = Object.assign(Readable.from([scenario === 'invalid-wav' ? Buffer.alloc(16) : makePcm16Wav()]), {
      method: 'POST', url: '/skydive/voice/utterance' + (tail ? '?turn=' + turn : ''), headers: { 'content-type': 'audio/wav' },
    })
    let status
    let body
    await route(req, {
      writeHead(code) { status = code },
      end(text) { body = JSON.parse(text) },
    })

    if (!expectsStart) {
      await warmed
      await Promise.all(captureJobs)
      assert.equal(status, scenario === 'invalid-wav' ? 400 : 200)
      if (scenario === 'invalid-wav') {
        assert.equal(body.ok, false)
        assert.equal(marks.sttStart, undefined)
        assert.equal(captures.length, 0, 'invalid audio must be rejected before speculative capture')
      } else {
        assert.equal(body.ok, true)
        assert.equal(body.intent, 'ignore')
      }
      assert.equal(engine.state.status, 'idle')
      assert.equal(marks.accepted, undefined)
      assert.deepEqual(modelFrames, [])
      assert.deepEqual(actions, [])
      assert.equal(clicked, false)
      return { arm, enabled, scenario, status, intent: body.intent ?? null, captures: captures.length, actions: actions.length }
    }

    assert.equal(status, 200, body?.error)
    assert.equal(body.ok, true)
    assert.equal(body.intent, 'start')
    assert.equal(body.goal, goal)
    const watchdog = AbortSignal.timeout(10_000)
    const result = await Promise.race([completed, new Promise((_, reject) => {
      watchdog.addEventListener('abort', () => reject(new Error('Fixture run never finished')), { once: true })
    })])
    await Promise.all(captureJobs)
    assert.equal(result.status, 'completed', result.summary)
    assert.ok(clicked, 'the fixture must confirm the goal')
    assert.ok([2, 3].includes(modelFrames.length))
    assert.equal(modelFrames[0].clicked, false)
    assert.equal(modelFrames.at(-1).clicked, true)
    assert.ok(modelFrames.every(frame => frame.goalMatches))
    const correctClicks = actions.filter(action => action.action === 'click' && action.correct)
    assert.equal(correctClicks.length, 1, 'the task must click the live target exactly once')
    assert.ok(actions.every(action => action.expectedFrameGen === frameGen), 'the fixture never changes displays')
    assert.ok(actions.every(action => action.at >= marks.accepted), 'no native action may precede accepted goal')
    assert.ok(marks.accepted >= marks.interpretEnd && marks.interpretStart >= marks.sttEnd)

    const firstAction = actions[0]
    const firstModel = modelFrames[0]
    await warmed
    if (onset || tail) {
      assert.equal(marks.warmupStatus, 200)
      assert.equal(marks.warmup.ok, true)
      if (onset) assert.equal(marks.warmup.warmed, true)
    }
    const firstCapture = captures[0]
    const firstModelCapture = captures.find(capture => capture.id === firstModel.captureId)
    assert.ok(firstModelCapture?.end <= firstModel.at && firstModel.at >= marks.accepted && firstAction.at >= firstModel.at)
    if (enabled) {
      assert.ok(firstCapture.start < marks.sttEnd, 'prefetch must start before STT returns')
      if (tail) {
        assert.ok(firstCapture.start >= marks.speechEnd && firstCapture.start < marks.wavIngress,
          'tail capture must start during the simulated silence interval')
      } else {
        assert.ok(firstCapture.start >= marks.wavIngress, 'ingress-only prefetch must wait for WAV')
      }
      if (scenario === 'stale' || scenario === 'stalled' || movesDuringAsr) {
        assert.equal(firstModel.captureId, 2, 'an unusable speculative frame must be replaced by a fresh capture')
        assert.ok(firstModelCapture.start >= marks.accepted)
        assert.ok(modelFrames.every(frame => frame.captureId !== firstCapture.id), 'discarded capture must never reach the model')
        if (scenario === 'stalled') {
          assert.ok(firstModelCapture.start < firstCapture.end, 'request a fresh frame without waiting for the stalled result')
        }
        if (movesDuringAsr && defaultTimings) {
          assert.ok(probes.length, 'the changed target must be checked before reuse')
          assert.equal(probes[0].hash === firstCapture.hash, collision)
          if (collision) {
            assert.equal(firstCapture.voiceSignature, '1')
            assert.equal(probes[0].voiceSignature, '2')
          }
        }
      } else if (defaultTimings && scenario !== 'slow-capture') {
        assert.equal(firstModel.captureId, firstCapture.id, 'first vision turn must reuse the ready speculative capture')
      }
    } else if (speechMs) {
      assert.ok(firstCapture.start < marks.speechEnd, 'baseline capture should originate at speech onset')
      if (defaultTimings && scenario === 'long-speech') assert.notEqual(firstModel.captureId, firstCapture.id)
    } else {
      assert.ok(firstCapture.start >= marks.accepted)
    }
    if (enabled || (!movesDuringAsr && scenario !== 'changed-target')) {
      assert.ok(actions.every(action => action.correct))
      assert.equal(firstModel.targetVersion, targetVersion)
    }
    const firstClick = actions.find(action => action.action === 'click')
    return {
      trial: index ?? null, scenario, arm, enabled, firstAction: firstAction.action, firstActionMs: rounded(firstAction.at - marks.wavIngress),
      simulatedDelayMs: { ...times, firstCapture: scenario === 'stalled' ? 350 : times.capture },
      firstClickMs: rounded(firstClick.at - marks.wavIngress), firstClickCorrect: firstClick.correct,
      firstValidClickMs: rounded(correctClicks[0].at - marks.wavIngress), speechStartToClickMs: rounded(firstClick.at),
      speechEndToValidClickMs: speechMs ? rounded(correctClicks[0].at - marks.speechEnd) : null,
      speechMs, simulatedSilenceMs: speechMs ? rounded(marks.wavIngress - marks.speechEnd) : null,
      tailLeadMs: tail ? rounded(marks.wavIngress - firstCapture.start) : null,
      utteranceIngressMs: rounded(marks.wavIngress), firstModelCurrent: firstModel.targetVersion === targetVersion,
      firstModelAgeMs: rounded(firstModel.at - firstModelCapture.start), captureCount: captures.length,
      firstModelMs: rounded(firstModel.at - marks.wavIngress), modelCaptureId: firstModel.captureId,
      acceptedMs: rounded(marks.accepted), sttStartMs: rounded(marks.sttStart), sttEndMs: rounded(marks.sttEnd),
      interpretEndMs: rounded(marks.interpretEnd), captureStartMs: rounded(firstCapture.start), modelCaptureStartMs: rounded(firstModelCapture.start),
      captureEndMs: rounded(firstCapture.end), capturedBeforeAcceptance: firstCapture.start < marks.accepted,
      legacyWarmupReused: Boolean(onset && marks.warmup?.warmed && firstModel.captureId === firstCapture.id),
      firstCaptureEvidence: { frameGen, hash: firstCapture.hash, voiceSignature: firstCapture.voiceSignature },
      firstProbe: probes[0] ?? null,
      correctActions: actions.filter(action => action.correct).length,
      incorrectActions: actions.filter(action => !action.correct).length,
      captureSttOverlapMs: rounded(Math.max(0, Math.min(firstCapture.end, marks.sttEnd) - Math.max(firstCapture.start, marks.sttStart))),
      usedSpeculativeCapture: enabled && firstModel.captureId === firstCapture.id,
      fixtureGoalVerified: clicked,
    }
  } finally {
    http.dispose()
    await engine.dispose()
    await Promise.all(captureJobs)
  }
}

// Rotate the starting arm to reduce systematic warm-up bias.
const results = []
const guards = []
const fallbacks = []
const scenarios = ['short-speech', 'long-speech', 'slow-capture', 'changed-target',
  'changed-during-asr', 'same-hash-move', 'no-warmup']
for (const scenario of scenarios) {
  const repeats = scenario === 'short-speech' ? pairs : Math.min(pairs, 5)
  for (let index = 1; index <= repeats; index++) {
    const rotate = (index - 1) % arms.length
    for (const arm of [...arms.slice(rotate), ...arms.slice(0, rotate)]) {
      results.push(await trial({ arm, index, scenario }))
    }
  }
}
for (const arm of arms) {
  for (const scenario of ['ignore', 'invalid-wav']) guards.push(await trial({ arm, scenario }))
}
if (!baselineOnly) {
  for (const scenario of ['stale', 'stalled']) fallbacks.push(await trial({ arm: 'ingress', scenario }))
}

const comparisons = []
for (const scenario of scenarios) {
  const group = results.filter(row => row.scenario === scenario)
  for (const arm of arms) {
    const rows = group.filter(row => row.arm === arm)
    const middle = key => rounded(median(rows.map(row => row[key])))
    const savings = rows.map(row => group.find(base => base.arm === 'legacy' && base.trial === row.trial)
      .firstValidClickMs - row.firstValidClickMs)
    comparisons.push({
      scenario, arm, n: rows.length,
      medianFirstClickMs: middle('firstClickMs'), medianFirstValidClickMs: middle('firstValidClickMs'),
      medianSpeechEndToValidClickMs: rows[0].speechMs ? middle('speechEndToValidClickMs') : null,
      medianPairedSavingsMs: rounded(median(savings)),
      medianFirstModelAgeMs: middle('firstModelAgeMs'), medianCaptures: middle('captureCount'),
      probes: rows.filter(row => row.firstProbe).length,
      firstModelCurrent: rows.filter(row => row.firstModelCurrent).length,
      firstClickCorrect: rows.filter(row => row.firstClickCorrect).length,
      confirmed: rows.filter(row => row.fixtureGoalVerified).length,
      reuses: rows.filter(row => row.legacyWarmupReused || row.usedSpeculativeCapture).length,
    })
  }
}

console.log(JSON.stringify({
  routes: ['/skydive/voice/warmup', '/skydive/voice/utterance'],
  timing: 'First action, first click, first valid click and first model latencies start at WAV ingress. Speech end metrics include the 480 ms silence. Probe delay is simulated at 5 ms.',
  scope: 'In-process HTTP routes. Simulated STT, capture, model and desktop. Guard setup queues behind capture except in the stalled case. The fixture rejects wrong positions. No microphone, network or real desktop execution.',
  arms, comparisons,
  acceptanceMarker: 'The engine emits its running state for the interpreted voice goal.',
  simulatedDelayMs: delays,
  guards, fallbacks, results,
}, null, 2))
