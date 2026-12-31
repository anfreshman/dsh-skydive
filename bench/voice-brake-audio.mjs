// Score acoustic eligibility separately from whether a drag is in progress.
// Synthesized PCM only. No microphone, real input, or speech recognition.
import assert from 'node:assert/strict'
import { endpoint } from './voice-vad-fixture.mjs'
import { createSpeechWorkers } from './voice-offline-worker.mjs'
import { mixBackground } from './voice-background.mjs'

const snapshot = { config: { voiceEarlyGuard: true, voiceDragBrake: true },
  voiceOnsetScope: 'brake', voiceCandidateVersion: 2 }
const rows = []
async function sweep(kind, name, source) {
  for (const noise of [false, true]) {
    const pcm = Buffer.from(source)
    if (noise) mixBackground(pcm)
    for (let offset = 0; offset < 20; offset++) {
      const row = { kind, name, noise, offset, candidate: false, brake: false, onset: false }
      const samples = Buffer.concat([Buffer.alloc(offset * 32), pcm])
      await endpoint(samples, snapshot, () => {
        row.onset = true
        return { status: 200, body: { ok: true, held: true } }
      }, false, {
        allowMiss: true, frameClock: true,
        onCandidate(path, end) {
          row.candidate = true
          if (new URL(path, 'http://fixture.invalid').searchParams.get('brake') === '1') {
            row.brake = true
            row.atMs ??= end / 16 - offset
          }
        },
      })
      rows.push(row)
    }
  }
}

const { windows } = createSpeechWorkers()
try {
  for (const phrase of ['改到左边', '改到右边', '改到上边', '改到下边', '停止任务', '停止操作', '你好', '嗯嗯']) {
    const { pcm } = await windows.request({ phrase })
    await sweep(phrase.startsWith('改到') ? 'steer' : phrase.startsWith('停止') ? 'stop' : 'unrelated',
      phrase, Buffer.from(pcm, 'base64'))
  }
} finally { windows.close() }
for (let j = 0; j < 8; j++) {
  let seed = 12345 + j
  const samples = new Int16Array(640)
  for (let i = 0; i < samples.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    samples[i] = Math.round(6000 * (seed / 2 ** 31 - 1))
  }
  await sweep('burst', 12345 + j, Buffer.from(samples.buffer))
}
for (const low of [250, 400, 500, 697, 770, 852, 941, 1200]) {
  for (const gain of [0, 0.6, 1]) {
    const samples = new Int16Array(640)
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 6000 * (Math.sin(2 * Math.PI * low * i / 16000) + gain * Math.sin(2 * Math.PI * 1477 * i / 16000))
    }
    await sweep(gain ? 'dual' : 'single', [low, gain], Buffer.from(samples.buffer))
  }
}
const summary = [...new Set(rows.map(r => r.kind))].map(kind => {
  const group = rows.filter(r => r.kind === kind)
  return { kind, trials: group.length, candidates: group.filter(r => r.candidate).length,
    eligible: group.filter(r => r.brake).length, onsets: group.filter(r => r.onset).length }
})
console.log(JSON.stringify({ scope: '20 frame offsets, with and without synthetic noise. Huihui and 40 ms tones. Eligibility only, no actions.',
  summary, rows }, null, 2))
assert.ok(rows.every(r => !r.brake || r.candidate))
assert.ok(summary.filter(g => ['steer', 'stop'].includes(g.kind)).every(g => g.eligible === g.trials))
assert.ok(summary.filter(g => ['single', 'dual', 'burst'].includes(g.kind)).every(g => !g.eligible))
