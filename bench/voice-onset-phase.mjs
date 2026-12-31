// Shift identical interrupted audio across all 20 integer frame phases.
// Virtual clock and no actions. No microphone, ASR or network.
import assert from 'node:assert/strict'
import { createSpeechWorkers } from './voice-offline-worker.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

const snapshot = { config: { voiceEarlyGuard: true }, voiceOnsetScope: 'phase',
  voiceCandidateVersion: 2, voiceSplitOnsetEnabled: true }
const ack = { status: 200, body: { ok: true, held: true } }
const latency = 40
const extra = process.argv.includes('--extra')
const background = process.argv.includes('--background')
const phrases = extra
  ? ['改到上边', '改到下边', '停止操作', '你好', '嗯嗯', '改到左边吗', '不要停止任务',
    '停止操作了吗', '改改到右边吗', '改改到左边不对改到上边']
  : ['改到上边还是下边', '改到左边不对改到右边', '改到左边', '改到右边', '停止任务', '不要改到右边']
// Mix the same low stationary background into every phase of an utterance.
// The splice remains anchored to the original clean recording.
function mixBackground(pcm) {
  let seed = 317
  for (let i = 0; i < pcm.length; i += 2) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const sample = pcm.readInt16LE(i) + Math.round((seed / 2 ** 32 - 0.5) * 340)
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i)
  }
}
const rows = []
const { windows } = createSpeechWorkers()
try {
  for (const phrase of phrases) {
    const source = Buffer.from((await windows.request({ phrase })).pcm, 'base64')
    let cut
    await endpoint(source, snapshot, () => ack, false, {
      frameClock: true, onCandidate(url, end) { cut ??= end * 2 },
    })
    assert.ok(cut >= 1280 && cut < source.length)
    for (const gap of [200, 240]) {
      const pcm = Buffer.concat([source.subarray(0, cut), Buffer.alloc(gap * 32), source.subarray(cut)])
      if (background) mixBackground(pcm)
      const prefix = pcm.subarray(cut - 1280, cut + gap * 32 + 4 * 640)
      for (let offset = 0; offset < 20; offset++) {
        const samples = Buffer.concat([Buffer.alloc(offset * 32), pcm])
        const events = []
        const notice = (path, end) => {
          const url = new URL(path, 'http://fixture.invalid')
          events.push({ type: url.pathname.split('/').at(-1), time: end / 16 - offset,
            id: url.searchParams.get('id'), tonal: url.searchParams.get('profile') === 'tonal' })
          return ack
        }
        const upload = await endpoint(samples, snapshot, notice, false, {
          frameClock: true, allowMiss: true, onCandidate: notice, onCandidateResume: notice, onCandidateEnd: notice,
        })
        const first = events.find(e => e.type === 'candidate')
        const onset = events.find(e => e.type === 'onset')?.time
        const reply = cut / 32 + 70
        let until = null
        if (first && first.time + latency < reply) {
          until = first.time + (first.tonal ? 420 : 200)
          const change = events.find(e => e.id === first.id && ['end', 'resume'].includes(e.type))
          if (change && change.time + latency < until) until = change.type === 'end'
            ? change.time + latency : first.time + (first.tonal ? 460 : 340)
        }
        // Only credit uninterrupted coverage by the first candidate.
        // A later candidate cannot recover an already exposed action.
        const directOnset = onset != null && onset + latency < reply
        const covered = !directOnset && onset != null && until != null &&
          until > reply && onset + latency < until
        rows.push({ phrase, gap, offset, reply, first: first?.time, tonal: first?.tonal, until, onset, directOnset, covered,
          prefixRetained: !!upload?.wav.subarray(44).includes(prefix),
          joined: !!upload?.path.includes('joined=1') })
      }
    }
  }
} finally { windows.close() }

const summary = [...new Set(rows.map(r => r.phrase))].map(phrase => {
  const group = rows.filter(r => r.phrase === phrase)
  return { phrase, total: group.length, covered: group.filter(r => r.covered).length,
    directOnset: group.filter(r => r.directOnset).length,
    retained: group.filter(r => r.prefixRetained).length, joined: group.filter(r => r.joined).length }
})
console.log(JSON.stringify({
  scope: 'Huihui synthesis, fixed cut and old reply per phrase, 40 ms delivery, 20 ms virtual frames. First-candidate coverage estimate only. No actions.',
  extra, background, summary, rows,
}, null, 2))
