// node bench/voice-preview-cost.mjs. Synthetic PCM, virtual time, no devices.
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { fixture } from './voice-micro-turn.mjs'
import { endpoint } from './voice-vad-fixture.mjs'
import { mixBackground } from './voice-background.mjs'

const horizon = 1500
const clips = {
  quietNoise: [],
  strongOnly: [6000],
  weakStrong: [900, 6000],
  strongPair: [6000, 6000],
  risingChime: [900, 6000, 6000],
  repeatedChime: Array(8).fill([900, 6000, 0, 0, 0]).flat(),
}

function audio(name, offset) {
  const levels = clips[name]
  const samples = new Int16Array(40 * 320 + 320)
  for (let i = 0; i < levels.length * 320; i++) {
    samples[i + offset * 16] = levels[Math.floor(i / 320)] * Math.sin(i * Math.PI / 16)
  }
  const pcm = Buffer.from(samples.buffer)
  if (name === 'quietNoise') mixBackground(pcm, 317 + offset)
  return pcm
}

async function measure(engine, pcm) {
  const events = []
  const record = (path, end) => {
    const url = new URL(path, 'http://fixture.invalid')
    const params = url.searchParams
    events.push({ time: end / 16, type: url.pathname.split('/').at(-1),
      profile: params.get('profile'), scope: params.get('scope'), id: params.get('id'),
      issued: Number(params.get('at')) - 1700000000000 })
  }
  let onsets = 0
  const upload = await endpoint(pcm, engine.getSnapshot(), () => {
    onsets++
    return { status: 200, body: { ok: true, held: true } }
  }, false, { frameClock: true, allowMiss: true, onPreview: record, onCandidate: record,
    onCandidateEnd: record, onCandidateResume: record })
  // Replay the notices through the actual engine deadlines. The previous
  // clip always ends well after the longest candidate cooldown.
  const origin = Date.now()
  const waits = []
  let next = 0
  for (let ms = 0; ms < horizon; ms++) {
    while (events[next]?.time === ms) {
      const { type, profile, scope, issued, id } = events[next++]
      if (type === 'candidate') engine.deferVoiceCandidate(scope, origin + issued, id, profile)
      else engine.adjustVoiceCandidate(scope, origin + issued, type, id)
    }
    waits.push(engine._sessionCtx.voiceCandidate ? 1 : 0)
    mock.timers.tick(1)
  }
  assert.equal(next, events.length)
  assert.equal(waits.at(-1), 0)
  const heldMs = waits.reduce((a, b) => a + b)
  // At each possible arrival, count through contiguous guarded intervals.
  for (let i = waits.length - 2; i >= 0; i--) if (waits[i]) waits[i] += waits[i + 1]
  const ordinary = events.filter(e => e.profile !== 'preview').map(({ id, scope, ...e }) => e)
  return { waits, heldMs, ordinary, notices: events.length, onsets, uploads: Number(!!upload) }
}

async function arm(enabled) {
  const { engine, ready, tail } = fixture({ enabled: true })
  try {
    engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: true, voiceEarlyGuard: true,
      voiceSplitOnset: true, voiceCandidatePreview: enabled })
    const run = await engine.start('选择左边')
    await ready
    assert.equal(engine.getSnapshot().voiceCandidatePreviewEnabled, enabled)
    const results = []
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    try {
      for (const name of Object.keys(clips)) {
        for (let offset = 0; offset < 20; offset++) {
          results.push({ name, offset, ...await measure(engine, audio(name, offset)) })
        }
      }
    } finally {
      mock.timers.reset()
    }
    tail.resolve('done original\n')
    await run.promise
    return results
  } finally {
    tail.resolve('')
    await engine.dispose()
  }
}

const off = await arm(false)
const on = await arm(true)
const rows = off.map((a, i) => {
  const b = on[i]
  assert.deepEqual(a.ordinary, b.ordinary)
  const delta = b.waits.map((v, j) => v - a.waits[j])
  assert.ok(delta.every(v => v >= 0))
  return { name: a.name, offset: a.offset, noticesOff: a.notices, extraNotices: b.notices - a.notices,
    heldOffMs: a.heldMs, extraHeldMs: b.heldMs - a.heldMs,
    maxExtraWaitMs: Math.max(...delta), meanExtraWaitMs: delta.reduce((x, y) => x + y) / horizon,
    onsetsOff: a.onsets, onsetsOn: b.onsets, uploadsOff: a.uploads, uploadsOn: b.uploads }
})
const summary = Object.keys(clips).map(name => {
  const group = rows.filter(r => r.name === name)
  const sum = key => group.reduce((n, r) => n + r[key], 0)
  return { name, trials: group.length, noticesOff: sum('noticesOff'), extraNotices: sum('extraNotices'),
    meanExtraHeldMs: sum('extraHeldMs') / group.length, maxExtraWaitMs: Math.max(...group.map(r => r.maxExtraWaitMs)),
    meanExtraWaitMs: +(sum('meanExtraWaitMs') / group.length).toFixed(3),
    onsetsOff: sum('onsetsOff'), onsetsOn: sum('onsetsOn'), uploadsOff: sum('uploadsOff'), uploadsOn: sum('uploadsOn') }
})
console.log(JSON.stringify({
  scope: '500 Hz bursts at offsets 0-19 ms or stationary noise with seeds 317-336. In-memory VAD and engine, zero delivery delay. Held = guard coverage. Wait = predicted delay for an unsent action arriving uniformly each ms after notices, not observed key latency.',
  horizonMs: horizon, summary, rows,
}, null, 2))
assert.ok(summary.every(r => !r.onsetsOff && !r.onsetsOn && !r.uploadsOff && !r.uploadsOn))
assert.ok(rows.some(r => r.extraNotices && r.extraHeldMs))
