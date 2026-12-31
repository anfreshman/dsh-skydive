// Synthesized pairs only. Exercise the client encoder, including the
// post-speech hangover, without a microphone or a running service.
import assert from 'node:assert/strict'
import { endpoint } from './voice-vad-fixture.mjs'
import { mixBackground } from './voice-background.mjs'

const background = process.argv.includes('--background')
// --unequal attenuates the upper tone in both bursts by about 4.4 dB.
const highGain = process.argv.includes('--unequal') ? 0.6 : 1

const snapshot = { config: { voiceEarlyGuard: true }, voiceOnsetScope: 'tones',
  voiceCandidateVersion: 2, voiceSplitOnsetEnabled: true }
const rows = []
for (const low of [250, 400, 500, 550, 697, 770, 852, 941]) {
  for (const high of [750, 1000, 1209, 1336, 1477, 1600]) {
    if (low >= high) continue
    for (const offset of [2, 4, 8, 10, 12, 14, 16, 18]) {
      function pair(gains) {
        const samples = new Int16Array(320 * (gains.length + 1))
        for (let j = 0; j < gains.length * 320; j++) {
          samples[j + offset * 16] = gains[Math.floor(j / 320)] *
            (Math.sin(2 * Math.PI * low * j / 16000) + highGain * Math.sin(2 * Math.PI * high * j / 16000))
        }
        return Buffer.from(samples.buffer)
      }
      const prefix = Buffer.concat([pair([2500, 6900]), Buffer.alloc(10 * 640)])
      const pcm = Buffer.concat([prefix, pair([6900, 5200, 4100, 2900, 600])])
      if (background) mixBackground(pcm)
      let onsetFrame = null, candidate = false
      const upload = await endpoint(pcm, snapshot, (_, end) => {
        onsetFrame = (end - prefix.length / 2) / 320
        return { status: 200, body: { ok: true, held: true } }
      }, false, { frameClock: true, allowMiss: true, onCandidate() { candidate = true } })
      rows.push({ low, high, offset, candidate, onsetFrame, uploaded: !!upload })
    }
  }
}
const summary = { trials: rows.length, candidates: rows.filter(r => r.candidate).length,
  onsets: rows.filter(r => r.onsetFrame != null).length, uploads: rows.filter(r => r.uploaded).length }
console.log(JSON.stringify({ scope: '16 kHz synthetic rising and fading two-tone pairs. In-memory uploads only.',
  background, highGain, summary, rows }, null, 2))
assert.equal(summary.trials, 360)
assert.ok(summary.candidates > 0)
assert.equal(summary.onsets, 0)
assert.equal(summary.uploads, 0)
