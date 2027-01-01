// Replay v28 browser timings against the in-memory engine.
// This is a virtual timing simulation. It measures whether the stale key is
// emitted, not an end-to-end microphone, browser, or desktop result.
//
// Supply trace arrays captured with bench/checkpoint-window-handoff.mjs.
// Historical local traces are not included in this repository.
//   node bench/voice-preview-replay.mjs <trace-8ms.json> <trace-11ms.json>

import { mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'

const files = process.argv.slice(2)
assert.ok(files.length, 'Usage: node bench/voice-preview-replay.mjs verified.json [verified2.json ...]')
const rows = []
for (const file of files) {
  const source = basename(file)
  const values = JSON.parse(await readFile(file, 'utf8'))
  assert.ok(Array.isArray(values) && values.length, 'Expected a non-empty trace array in ' + source)
  for (const [index, value] of values.entries()) {
    for (const key of ['previewAt', 'previewReceived', 'candidateAt', 'candidateReceived', 'oldReply']) {
      assert.ok(Number.isFinite(value?.[key]) && value[key] >= 0, source + '[' + index + '] invalid ' + key)
    }
    rows.push({ ...value, source, index })
  }
}

const scenarios = [
  { name: 'preview_delay_0ms', previewDelayMs: 0 },
  { name: 'preview_delay_10ms', previewDelayMs: 10 },
  { name: 'preview_delay_15ms', previewDelayMs: 15 },
  { name: 'preview_delay_16ms', previewDelayMs: 16 },
  { name: 'preview_delay_20ms', previewDelayMs: 20 },
  { name: 'preview_delay_32ms', previewDelayMs: 32 },
  { name: 'preview_lost', previewDelayMs: Infinity },
  // The user presses before speaking. The onset request is delivered 40 ms
  // after the press, while the preview request is deliberately dropped.
  { name: 'manual_press_early_preview_lost', manualPressOffsetMs: -100, transportDelayMs: 40 },
  // This is the boundary case. The same delayed press arrives after the old
  // reply on many v28 rows and therefore cannot retract an already sent key.
  { name: 'manual_press_late_preview_lost', manualPressOffsetMs: 30, transportDelayMs: 40 },
]

async function replay(row, scenario, serial) {
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({
    voiceInputHold: true,
    voiceOnsetHold: true,
    voiceEarlyGuard: true,
    voiceFastDirection: true,
    voiceCandidatePreview: true,
    voiceSplitOnset: true,
  })
  const http = voiceServer(engine, async () => '改到左边')
  const run = await engine.start('选择左边')
  await f.ready
  const base = Date.now() + 100
  const scope = engine.voiceOnsetScope()
  const events = []
  const add = (at, kind, action) => events.push({ at, kind, action })

  if (scenario.previewDelayMs !== undefined && Number.isFinite(scenario.previewDelayMs)) {
    add(row.previewReceived + scenario.previewDelayMs, 'preview', async () => {
      const at = base + Math.round(row.previewAt)
      return http.post('/skydive/voice/candidate?scope=' + encodeURIComponent(scope) +
        '&profile=preview&id=preview-' + serial + '&at=' + at, Buffer.alloc(0))
    })
  }
  // Ordinary candidate delivery is retained from the v28 observation. The
  // preview-loss cases therefore exercise the actual fallback path.
  add(row.candidateReceived, 'candidate', async () => {
    const at = base + Math.round(row.candidateAt)
    return http.post('/skydive/voice/candidate?scope=' + encodeURIComponent(scope) +
      '&profile=tonal&id=candidate-' + serial + '&at=' + at, Buffer.alloc(0))
  })
  if (scenario.manualPressOffsetMs !== undefined) {
    const pressAt = row.previewAt + scenario.manualPressOffsetMs
    const deliveryAt = pressAt + scenario.transportDelayMs
    const stamp = String(base + Math.round(pressAt)).padStart(13, '0')
    const id = 'v2_' + stamp + '_press-' + serial
    add(deliveryAt, 'manual_onset', async () => http.post(
      '/skydive/voice/onset?turn=' + encodeURIComponent(id) + '&scope=' + encodeURIComponent(scope),
      Buffer.alloc(0)))
  }
  add(row.oldReply, 'stale_reply', async () => {
    f.calls[0].onTextDelta('k left\n')
  })
  // Sort by the recorded fractional millisecond, then advance the virtual
  // clock in integer ms. For ties a notice is processed before the key.
  events.sort((a, b) => a.at - b.at)
  let previewResponse = null
  let candidateResponse = null
  let manualResponse = null
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: base - 100 })
  try {
    for (const event of events) {
      mock.timers.tick(base + Math.floor(event.at) - Date.now())
      const response = await event.action()
      // Drain the simulated native dispatch even when the next notice is
      // less than a millisecond away in the original recording.
      if (event.kind === 'stale_reply') {
        await new Promise(resolve => setImmediate(resolve))
        continue
      }
      assert.equal(response.status, 200)
      assert.equal(response.body.ok, true)
      if (event.kind === 'preview') previewResponse = response?.body ?? null
      if (event.kind === 'candidate') candidateResponse = response?.body ?? null
      if (event.kind === 'manual_onset') manualResponse = response?.body ?? null
    }
    if (scenario.manualPressOffsetMs !== undefined) assert.equal(manualResponse?.held, true)
    const stale = f.actions.filter(action => action.combo === 'left')
    return {
      source: row.source,
      row: row.index,
      phrase: row.phrase,
      gap: row.gap,
      scenario: scenario.name,
      previewAt: row.previewAt,
      previewReceived: Number.isFinite(scenario.previewDelayMs) ? row.previewReceived + scenario.previewDelayMs : null,
      candidateAt: row.candidateAt,
      candidateReceived: row.candidateReceived,
      oldReply: row.oldReply,
      staleKey: stale.length > 0,
      staleKeyCount: stale.length,
      actionCombos: f.actions.map(action => action.combo),
      previewDeferred: previewResponse?.deferred ?? null,
      candidateDeferred: candidateResponse?.deferred ?? null,
      manualHeld: manualResponse?.held ?? null,
      manualPressOffsetMs: scenario.manualPressOffsetMs ?? null,
      manualReceived: events.find(e => e.kind === 'manual_onset')?.at ?? null,
      transportDelayMs: scenario.transportDelayMs ?? null,
    }
  } finally {
    mock.timers.reset()
    await engine.stop()
    f.tail.resolve('')
    await run.promise
    http.dispose()
    await engine.dispose()
  }
}

const output = []
for (const [index, row] of rows.entries()) {
  for (const scenario of scenarios) output.push(await replay(row, scenario, index))
}
const summary = scenarios.map(scenario => {
  const group = output.filter(row => row.scenario === scenario.name)
  return {
    scenario: scenario.name,
    trials: group.length,
    previewDeferred: group.filter(row => row.previewDeferred === true).length,
    candidateDeferred: group.filter(row => row.candidateDeferred === true).length,
    staleKeys: group.filter(row => row.staleKey).length,
    staleKeyRate: group.length ? +(group.filter(row => row.staleKey).length / group.length).toFixed(4) : 0,
    manualHeld: scenario.manualPressOffsetMs === undefined
      ? null
      : group.filter(row => row.manualHeld === true).length,
  }
})
const result = {
  scope: 'Virtual replay of v28 verified JSON timings against the in-memory engine. It measures stale key leakage only, not end-to-end speech, browser, or native desktop behavior.',
  inputs: files.map(file => basename(file)),
  scenarios: summary,
  rows: output,
}
console.log(JSON.stringify(result, null, 2))
