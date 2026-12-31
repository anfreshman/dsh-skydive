// Run with node bench/voice-candidate-gap.mjs. No desktop or microphone.
// Add --transport to delay all three notifications on the way to the server.
import assert from 'node:assert/strict'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

// Two strong frames, a brief gap, then continuous speech. A held task
// should not send the old key between the candidate and ordinary onset.
async function sample(gap, trial, adaptive, delayMs = null, split = false, initialFrames = 3) {
  const tone = Int16Array.from({ length: 320 }, (_, i) =>
    i < 240 ? 6000 * Math.sin(i * Math.PI / 16) : 0)
  const pcm = new Int16Array(320 * (18 + gap))
  const first = split ? initialFrames : 2
  const returning = split ? tone.map((x, i) => i < 240 ? x + 3000 * Math.sin(3 * i * Math.PI / 16) : 0) : tone
  for (let i = 0; i < 18 + gap; i++) {
    if (i < first) pcm.set(tone, i * 320)
    else if (i >= first + gap) pcm.set(returning, i * 320)
  }
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: true, voiceEarlyGuard: true, voiceFastDirection: true,
    voiceSplitOnset: split })
  const http = voiceServer(engine, async () => '改到上边')
  let timer, candidateAt, onsetAt, candidate, onset, replyAt
  const updates = []
  const transport = delayMs !== null
  const replyDelayMs = transport ? 70 : 45
  const deliveries = {}
  async function deliver(kind, url) {
    // Delay each request independently without stalling the next audio frame.
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs))
    deliveries[kind] = performance.now()
    return http.post(url, Buffer.alloc(0))
  }
  function adjust(url) {
    const event = url.includes('/resume?') ? 'resume' : 'end'
    const update = { event, time: performance.now(), response: adaptive ? deliver('event', url) : null }
    updates.push(update)
    return update.response
  }
  try {
    const run = await engine.start('选择左边')
    await f.ready
    const start = performance.now()
    const elapsed = ts => ts == null ? null : +(ts - start).toFixed(1)
    const snapshot = engine.getSnapshot()
    if (!adaptive) snapshot.voiceCandidateVersion = 1
    const { path, wav } = await endpoint(Buffer.from(pcm.buffer), snapshot, url => {
      onsetAt = performance.now()
      onset = deliver('onset', url)
      return onset
    }, true, { onCandidateEnd: adjust, onCandidateResume: adjust, onCandidate(url) {
      candidateAt = performance.now()
      candidate = deliver('candidate', url)
      // Keep the model stream open after the obsolete key, so a late
      // correction can still be observed even if that key already escaped.
      timer = setTimeout(() => {
        replyAt = performance.now()
        f.calls[0].onTextDelta('k left\n')
      }, replyDelayMs)
      return candidate
    } })
    const retained = wav.subarray(44).includes(Buffer.from(pcm.buffer))
    if (split) assert.ok(retained, 'Missing initial speech, pause or returning frames')
    const { deferred } = (await candidate).body
    const { held } = (await onset).body
    assert.equal(deferred, true)
    assert.equal(held, true)
    assert.ok(candidateAt < replyAt && replyAt < onsetAt, 'Obsolete reply missed the test window')
    assert.ok(updates.length <= 1)
    const update = updates[0]
    const accepted = update?.response ? (await update.response).body : null
    f.tail.resolve('done stale\n')
    const { body } = await http.post(path, wav)
    assert.equal(body.intent, 'steer')
    assert.equal((await run.promise).status, 'completed')
    const stale = f.actions.find(a => a.combo === 'left')
    const keys = f.actions.map(a => a.combo)
    assert.deepEqual(keys, stale ? ['left', 'up'] : ['up'])
    if (split) assert.equal(stale, undefined, 'A joined phrase must keep the stale action held')
    return { trial, adaptive, gapMs: gap * 20, candidateMs: elapsed(candidateAt), replyMs: elapsed(replyAt),
      event: update?.event ?? null, eventMs: elapsed(update?.time), accepted: accepted?.extended ?? accepted?.released ?? null,
      onsetMs: elapsed(onsetAt), split, firstFrames: first, retained,
      ...(transport && { delayMs, replyDelayMs, candidateDeliveredMs: elapsed(deliveries.candidate), deferred,
        eventDeliveredMs: elapsed(deliveries.event), onsetDeliveredMs: elapsed(deliveries.onset), held,
        keyTimesMs: f.actions.map(a => elapsed(a.ts)) }),
      leadMs: +(onsetAt - candidateAt).toFixed(1), staleKeyMs: elapsed(stale?.ts), keys }
  } finally {
    clearTimeout(timer)
    f.tail.resolve('')
    http.dispose()
    await engine.dispose()
  }
}

const rows = []
for (let trial = 1; trial <= 3; trial++) {
  if (process.argv.includes('--split')) {
    // Sweep all voiced-prefix lengths that can precede split onset. Include
    // the maximum six frames and a 40 ms notification delay at a 240 ms gap.
    for (const initialFrames of [3, 4, 5, 6]) {
      for (const gap of [10, 12]) {
        for (const delayMs of trial % 2 ? [0, 40] : [40, 0]) {
          rows.push(await sample(gap, trial, true, delayMs, true, initialFrames))
        }
      }
    }
    continue
  }
  if (process.argv.includes('--transport')) {
    // Rotate the three delays so that no delay always goes first.
    for (const gapMs of [160, 180, 200, 240]) {
      for (let i = 0; i < 3; i++) {
        const delayMs = ((trial - 1 + i) % 3) * 20
        rows.push(await sample(gapMs / 20, trial, true, delayMs))
      }
    }
    continue
  }
  // Sweep through the full protection window. Longer pauses can expose
  // stale replies at the expiry boundary even when ordinary short pauses pass.
  for (let gap = 0; gap <= 10; gap++) {
    // Negotiate the legacy profile and drop the follow-up for fixed 200 ms.
    const first = (trial + gap) % 2 === 0
    for (const adaptive of [first, !first]) rows.push(await sample(gap, trial, adaptive))
  }
}
console.log(JSON.stringify(rows, null, 2))
