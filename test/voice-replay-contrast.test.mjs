import assert from 'node:assert/strict'
import test from 'node:test'
import { shortenGap } from '../bench/voice-replay-contrast.mjs'

// 10 ms per frame, varying energy to make the retained edges observable.
function waveform(...levels) {
  const wav = Buffer.alloc(44 + levels.length * 320)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24)
  wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  levels.forEach((value, frame) => {
    for (let i = 0; i < 160; i++) wav.writeInt16LE(i % 2 ? value : -value, 44 + frame * 320 + i * 2)
  })
  return wav
}

const speech = [800, 1400, 2000, 600]
const quiet = Array(18).fill(95)

test('offline contrast preserves both 10 ms edges, header lengths and original WAV', () => {
  const wav = waveform(...speech, 101, ...quiet, 119, ...speech, ...quiet)
  const original = Buffer.from(wav)
  assert.deepEqual(shortenGap(wav), waveform(...speech, 101, 119, ...speech, ...quiet))
  assert.deepEqual(wav, original)
})

test('offline contrast skips ambiguous, weak, late and out-of-range gaps', () => {
  for (const levels of [
    [...speech, ...quiet, ...speech, ...quiet, ...speech],
    [...speech, ...quiet, 90, 450, 300, 220, 350],
    [...speech, ...speech, ...speech, ...speech, ...quiet, ...speech],
    [...speech, ...quiet.slice(0, 15), ...speech],
    [...speech, ...quiet, ...quiet, ...speech],
    [...quiet, ...speech, ...quiet],
  ]) assert.equal(shortenGap(waveform(...levels)), null)
})
