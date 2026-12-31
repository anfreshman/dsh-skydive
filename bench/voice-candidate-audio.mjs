// Run with node bench/voice-candidate-audio.mjs. No physical audio or input.
// Test the full browser-side audio callback including downsampling, residual
// samples and frame boundaries, with a virtual clock and generated waveforms.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
const source = client.slice(client.indexOf('function encodePcm16Wav('), client.indexOf('const STATUS_META ='))
const controller = new vm.Script(source + '\nvoiceController')
const origin = 1700000000000

async function sample(rate, offset, gap, background) {
  let now = origin
  const node = { connect() {}, disconnect() {} }
  const notices = []
  const voice = controller.runInNewContext({
    API: '/skydive',
    Date: class extends Date { static now() { return now } },
    // The simulation ends at confirmed onset, before retries or upload.
    setTimeout() { return 1 }, clearTimeout() {},
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    window: { AudioContext: class {
      sampleRate = rate
      createMediaStreamSource() { return node }
      createScriptProcessor(size) {
        assert.equal(size, 1024)
        return node
      }
      close() {}
    } },
    async fetch(path) {
      const url = new URL(path, 'http://fixture.invalid')
      if (!url.searchParams.has('cancel')) {
        notices.push({ type: url.pathname.split('/').at(-1), at: now - origin })
      }
      return { ok: true, json: async () => ({ ok: true, held: true }) }
    },
  })
  voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceOnsetScope: 'audio' })
  assert.equal((await voice.start()).ok, true)
  const start = 480 + offset
  // A 40 ms 500 Hz tone, a gap, then sustained tone. A low continuous
  // 400 Hz background sits between the quiet and speech thresholds.
  for (let i = 0; i < (start + 500) * rate / 1000 && !voice.getState().speaking; i += 1024) {
    const data = new Float32Array(1024)
    for (let j = 0; j < data.length; j++) {
      const t = (i + j) * 1000 / rate - start
      if (background) data[j] = 0.0045 * Math.sin(0.8 * Math.PI * t)
      if (t >= 0 && (t < 40 || t >= 40 + gap)) data[j] += 0.18 * Math.sin(Math.PI * t)
    }
    now = origin + Math.round((i + data.length) * 1000 / rate)
    node.onaudioprocess({ inputBuffer: { getChannelData: () => data } })
  }
  assert.equal(voice.getState().speaking, true)
  voice.stop()
  const first = notices.find(n => n.type === 'candidate')
  const onset = notices.find(n => n.type === 'onset')
  assert.ok(onset && first && first.at < onset.at)
  const adjustment = notices.find(n => n.type === 'resume' || n.type === 'end')
  const fixed = first.at + 200
  // Conservative estimate for a reply 100 ms after the first tone. Ties
  // count as exposed. All notices get the same simulated one-way delay.
  // Both deadlines are relative to issue time. A missed adjustment leaves
  // the fixed guard in place, even if onset would have fit in 340 ms.
  const margin = (delay, follow) => {
    const adjusted = follow && adjustment && adjustment.at + delay < fixed
    const deadline = !adjusted ? fixed : adjustment.type === 'end' ? adjustment.at + delay : first.at + 340
    return Math.min(start + 100 - first.at - delay, deadline - onset.at - delay)
  }
  return { rate, offset, gap, background, candidateMs: first.at - start, onsetMs: onset.at - start,
    event: adjustment?.type ?? null, eventMs: adjustment ? adjustment.at - start : null,
    fixedMargin: margin(0, false), adaptiveMargin: margin(0, true),
    margin10: margin(10, true), margin20: margin(20, true), margin40: margin(40, true) }
}

const rows = []
const summary = []
for (const gap of [0, 60, 80, 120, 140, 160, 180, 200]) {
  for (const background of [false, true]) {
    const group = []
    for (const rate of [44100, 48000]) {
      for (let offset = 0; offset < 20; offset++) group.push(await sample(rate, offset, gap, background))
    }
    rows.push(...group)
    summary.push({ gap, background, trials: group.length,
      fixedExposed: group.filter(r => r.fixedMargin <= 0).length,
      adaptiveExposed: group.filter(r => r.adaptiveMargin <= 0).length,
      exposed10: group.filter(r => r.margin10 <= 0).length,
      exposed20: group.filter(r => r.margin20 <= 0).length,
      exposed40: group.filter(r => r.margin40 <= 0).length })
  }
}
console.log(JSON.stringify({
  scope: 'Virtual 1024-sample browser callbacks, generated tones, simulated 0/10/20/40 ms delivery. Margins estimate coverage only, not observed writes.',
  summary, rows,
}, null, 2))
