// Run with node bench/voice-candidate-gap.mjs. No desktop or microphone.
import assert from 'node:assert/strict'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

// Two strong frames, a brief gap, then continuous speech. A held task
// should not send the old key between the candidate and ordinary onset.
async function sample(gap, trial, adaptive) {
  const tone = Int16Array.from({ length: 320 }, (_, i) =>
    i < 240 ? 6000 * Math.sin(i * Math.PI / 16) : 0)
  const pcm = new Int16Array(320 * (18 + gap))
  for (let i = 0; i < 18 + gap; i++) if (i < 2 || i >= 2 + gap) pcm.set(tone, i * 320)
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: true, voiceEarlyGuard: true, voiceFastDirection: true })
  const http = voiceServer(engine, async () => '改到上边')
  let timer, candidateAt, onsetAt, candidate, onset, replyAt
  const updates = []
  function adjust(url) {
    const event = url.includes('/resume?') ? 'resume' : 'end'
    const update = { event, time: performance.now(), response: adaptive ? http.post(url, Buffer.alloc(0)) : null }
    updates.push(update)
    return update.response
  }
  try {
    const run = await engine.start('选择左边')
    await f.ready
    const start = performance.now()
    const elapsed = ts => ts == null ? null : +(ts - start).toFixed(1)
    const { path, wav } = await endpoint(Buffer.from(pcm.buffer), engine.getSnapshot(), url => {
      onsetAt = performance.now()
      onset = http.post(url)
      return onset
    }, true, { onCandidateEnd: adjust, onCandidateResume: adjust, onCandidate(url) {
      candidateAt = performance.now()
      candidate = http.post(url, Buffer.alloc(0))
      // Keep the model stream open after the obsolete key, so a late
      // correction can still be observed even if that key already escaped.
      timer = setTimeout(() => {
        replyAt = performance.now()
        f.calls[0].onTextDelta('k left\n')
      }, 45)
      return candidate
    } })
    assert.equal((await candidate).body.deferred, true)
    assert.equal((await onset).body.held, true)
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
    return { trial, adaptive, gapMs: gap * 20, candidateMs: elapsed(candidateAt), replyMs: elapsed(replyAt),
      event: update?.event ?? null, eventMs: elapsed(update?.time), accepted: accepted?.extended ?? accepted?.released ?? null,
      onsetMs: elapsed(onsetAt),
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
  // Sweep through the full protection window. Longer pauses can expose
  // stale replies at the expiry boundary even when ordinary short pauses pass.
  for (let gap = 0; gap <= 10; gap++) {
    // Dropping the follow-up simulates the original fixed 200 ms guard.
    const first = (trial + gap) % 2 === 0
    for (const adaptive of [first, !first]) rows.push(await sample(gap, trial, adaptive))
  }
}
console.log(JSON.stringify(rows, null, 2))
