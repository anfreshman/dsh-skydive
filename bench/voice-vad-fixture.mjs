import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import vm from 'node:vm'

const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
const voiceSource = client.slice(client.indexOf('function encodePcm16Wav('), client.indexOf('const STATUS_META ='))
  .replace('function process20msFrame(frame)', 'globalThis.feed = process20msFrame; function process20msFrame(frame)')

// Simulated 20 ms frames use the real client VAD, pre-roll and encoder.
export async function endpoint(pcm, snapshot, onStart, paced = false, {
  onSync, onCandidate, onCandidateEnd, onCandidateResume, flushAfterMs, expectUploads = 1, allowMiss = false,
  frameClock = false, onPreview, beforeSpeech, onSpeaking,
} = {}) {
  const uploads = []
  let frameEnd = 0
  const node = { connect() {}, disconnect() {} }
  const sandbox = {
    API: '/skydive',
    ...(frameClock && { Date: class extends Date { static now() { return 1700000000000 + frameEnd / 16 } } }),
    setTimeout, clearTimeout,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    window: { AudioContext: class {
      createMediaStreamSource() { return node }
      createScriptProcessor() { return node }
      close() {}
    } },
    async fetch(path, options) {
      if (path.includes('/voice/candidate?profile=preview&')) await onPreview?.(path, frameEnd)
      else if (path.includes('/voice/candidate?')) {
        const response = await onCandidate?.(path, frameEnd)
        if (response?.status != null) {
          return { ok: response.status >= 200 && response.status < 300, status: response.status, json: async () => response.body }
        }
      }
      if (path.includes('/voice/candidate/end?')) await onCandidateEnd?.(path, frameEnd)
      if (path.includes('/voice/candidate/resume?')) await onCandidateResume?.(path, frameEnd)
      if (path.includes('/voice/onset?')) {
        const { status, body } = await onStart(path, frameEnd)
        return { ok: status === 200, json: async () => body }
      }
      if (path.endsWith('/pet/sync')) await onSync?.(path, options.body)
      if (path.includes('/voice/utterance')) uploads.push({ wav: Buffer.from(options.body), path })
      return { ok: true, json: async () => ({ ok: true, intent: 'ignore' }) }
    },
  }
  const voice = vm.runInNewContext(voiceSource + '\nvoiceController', sandbox)
  voice.setVoiceSnapshot(snapshot)
  assert.equal((await voice.start()).ok, true)
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)
  const start = performance.now()
  for (let i = -24 * 320; i < samples.length + 32 * 320; i += 320) {
    if (i === 0) beforeSpeech?.(voice)
    if (paced && i >= 0) await delay(Math.max(0, start + (i / 320 + 1) * 20 - performance.now()))
    const frame = new Int16Array(320)
    if (i >= 0) frame.set(samples.subarray(i, i + 320))
    frameEnd = i + 320
    sandbox.feed(frame)
    if (onSpeaking && voice.getState().speaking) {
      onSpeaking()
      onSpeaking = null
    }
    if (flushAfterMs != null && i + 320 === samples.length + flushAfterMs * 16) {
      assert.equal(voice.flushNow(), true)
      assert.equal(voice.getState().listening, true)
    }
    if (paced && expectUploads > 0 && uploads.length >= expectUploads) break
  }
  voice.stop()
  if (allowMiss && !uploads.length) return null
  assert.equal(uploads.length, expectUploads, 'Unexpected client VAD segment count')
  return uploads[0]
}
