// Windows, no device input. Exercise real VAD, HTTP handlers, engine and JS/C# pipe.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'
import { PipeFixture } from './native-cancel-fixture.mjs'
import { createSpeechWorkers } from './voice-offline-worker.mjs'
import { endpoint } from './voice-vad-fixture.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'

const voiceDragBrake = process.argv.includes('--drag-brake')
const voiceDragConfirm = process.argv.includes('--confirm-drag')
const windowsOnly = process.argv.includes('--windows-only')
const faultMatrix = process.argv.includes('--fault-matrix')
const candidateRetry = process.argv.includes('--candidate-retry')
assert.ok(!faultMatrix || voiceDragBrake && !windowsOnly, '--fault-matrix requires --drag-brake and excludes --windows-only')
assert.ok(!candidateRetry || voiceDragBrake, '--candidate-retry requires --drag-brake')
const now = () => performance.now()
const ms = (a, b) => Number.isFinite(a - b) ? +(a - b).toFixed(2) : null
let trial
class VoicePipe extends PipeFixture {
  async capture() {
    const frameGen = ++trial.frames
    if (frameGen === 2) trial.fresh = now()
    if (trial.selectedAt != null) trial.reviewFrame ??= { at: now(), frameGen }
    return { ok: true, frameGen, captureTs: Date.now(), hash: String(frameGen),
      changedPixels: 70, jpegBase64: Buffer.from('frame ' + frameGen).toString('base64'),
      foreground: { process: 'fixture', title: 'Voice drag test' }, elements: [] }
  }
  async cancelInputs(guardId) {
    const t = trial
    t.cancel ??= now()
    t.requests++
    const result = await super.cancelInputs(guardId)
    assert.ok(result.ok && result.released && !result.held)
    t.ack ??= now()
    return result
  }
  async act(request) {
    const t = trial
    const result = await super.act({ ...request, wake: true, steps: t.steps })
    t.actions.push({ action: request.action, key: request.combo, frame: request.expectedFrameGen,
      error: result.error, ok: result.ok, at: now() })
    return result
  }
}

const native = new VoicePipe({ platform: 'win32' })
const engine = new SkydiveEngine({}, {
  platform: 'win32', native,
  config: { mode: 'external', maxSteps: 3, prewarmOnLoad: false, showOverlayHud: false,
    verifyBeforeDone: false, nativeTakeover: true, voiceMicroTurn: true, voiceInputHold: true,
    voiceOnsetHold: true, voiceFastDirection: true, voiceFastStop: true, voiceEarlyGuard: true, voiceDragBrake, voiceDragConfirm,
    voiceDragBrakeRetry: candidateRetry },
  voiceInterpretImpl: async () => JSON.stringify({ intent: 'ignore' }),
  async streamImpl(request) {
    const t = trial
    if (t.frames === 1) {
      request.onTextDelta('d 100 100 600 600\n')
      await t.tail.promise
      const text = t.noise ? 'done original\n' : 'k enter\ndone obsolete\n'
      request.onTextDelta(text)
      return { text }
    }
    const prefix = t.selectedAt != null ? 'HUMAN_TAKEOVER_NACK:' : 'LIVE_USER_VOICE'
    const guidance = request.turns[0].text.split('\n').find(line => line.startsWith(prefix)) || ''
    const direction = ({ 上: 'up', 下: 'down', 左: 'left', 右: 'right' })[guidance.match(/([上下左右])边/u)?.[1]]
    t.direction = direction
    const key = direction || 'right'
    const text = 'k ' + key + '\ndone corrected\n'
    request.onTextDelta(text)
    return { text }
  },
})
engine.on('event', ({ type, data }) => {
  if (trial && type === 'state' && data.voiceInputPending) trial.pending ??= now()
})
const { windows } = createSpeechWorkers()
const scenarios = [
  { name: 'short', steps: 5 },
  { name: 'narrow', steps: 8 },
  { name: 'normal', steps: 18, phrase: '改到左边', expected: 'left' },
  { name: 'long', steps: 50, phrase: '改到下边', expected: 'down' },
  { name: 'delayed', steps: 18, latency: 60 },
  { name: 'lost-onset', steps: 18, drop: 'onset' },
  { name: 'lost-all', steps: 18, drop: 'all' },
  { name: 'already-sent', steps: 0, after: true },
  { name: 'wrong-asr', steps: 50, override: '改到下边' },
  { name: 'stop', steps: 50, phrase: '停止操作', expected: null },
  { name: 'unrelated', steps: 50, phrase: '你好', expected: 'right' },
  { name: 'tone', steps: 50, noise: true, phrase: '', expected: null },
  { name: 'two-tone', steps: 50, noise: true, phrase: '', expected: null },
  { name: 'burst', steps: 50, noise: true, phrase: '', expected: null },
]
// Repeat production-range step counts separately from deliberately
// stretched/shortened waits and the fault injection cases.
const windowsToMeasure = [
  { name: 'default', steps: 8 },
  { name: 'medium', steps: 12, phrase: '改到右边', expected: 'right' },
  { name: 'normal', steps: 18, phrase: '改到左边', expected: 'left' },
  { name: 'maximum', steps: 24, phrase: '改到下边', expected: 'down' },
]

// The fixture intentionally has no live sync fallback. In the loss rows
// confirmed onset is suppressed so only a timely candidate can save the drag.
const candidateFaults = [
  { name: 'candidate-control' },
  { name: 'candidate-error', candidateFault: 'error' },
  { name: 'candidate-503', candidateFault: '503' },
  { name: 'candidate-ack-lost', candidateFault: 'ack-lost' },
  { name: 'candidate-delay', candidateFault: 'delay' },
  { name: 'candidate-delay-short', candidateFault: 'delay', steps: 8 },
  { name: 'candidate-duplicate', candidateFault: 'duplicate' },
  { name: 'candidate-expired', candidateFault: 'expired' },
  { name: 'candidate-all-lost', candidateFault: 'all-lost' },
].map(scenario => ({ steps: 18, drop: 'onset', ...scenario }))

async function runCase({ name, steps, phrase = '改到上边', expected = 'up', noise, latency, drop, after, override, candidateFault }) {
  let pcm
  if (noise) {
    pcm = Buffer.alloc(1280)
    let seed = 12345
    for (let i = 0; i < 640; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      const tone = Math.sin(i * Math.PI / 20)
      const sample = name === 'burst' ? seed / 2 ** 31 - 1 :
        name === 'two-tone' ? tone + Math.sin(i * Math.PI / 10) : tone
      pcm.writeInt16LE(Math.round(6000 * sample), i * 2)
    }
  } else pcm = Buffer.from((await windows.request({ phrase })).pcm, 'base64')
  let trim = 0
  while (trim + 640 < pcm.length) {
    let power = 0
    for (let i = trim; i < trim + 640; i += 2) power += pcm.readInt16LE(i) ** 2
    if (Math.sqrt(power / 320) >= 0.005 * 32768) break
    trim += 640
  }
  const t = trial = { steps, noise, frames: 0, actions: [], tail: Promise.withResolvers(), requests: 0, attempts: 0, sync: 0 }
  const server = voiceServer(engine, async ({ audio }) => {
    const heard = await windows.request({ wav: audio.toString('base64') })
    t.asr = now()
    t.heard = heard.text
    return override ?? heard.text
  })
  const send = async url => {
    if (latency) await delay(latency)
    return server.post(url, Buffer.alloc(0))
  }
  const deliveries = []
  const candidatePosts = []
  const candidate = async url => {
    t.candidate ??= now()
    t.candidateAttempts = (t.candidateAttempts ?? 0) + 1
    t.brakeRequested ||= url.includes('&brake=1')
    if (drop === 'all') throw new Error('Injected total candidate loss')
    if (!faultMatrix) {
      const response = await send(url)
      t.deferred ||= response.body.deferred
      return response
    }
    const first = deliveries.length === 0
    const query = new URL(url, 'http://fixture.invalid').searchParams
    const entry = { id: query.get('id'), at: Number(query.get('at')), brake: query.get('brake') === '1',
      attemptMs: ms(now(), t.start), posts: [] }
    deliveries.push(entry)
    if (candidateFault === 'all-lost' || first && candidateFault === 'error') {
      entry.dropped = true
      throw new Error('Injected candidate transport failure')
    }
    if (first && candidateFault === '503') {
      entry.responseStatus = 503
      return { status: 503, body: { ok: false } }
    }
    const post = async forcedDelay => {
      if (forcedDelay) await delay(forcedDelay)
      const posted = now()
      const ageMs = Date.now() - entry.at
      const response = await send(url)
      const deferred = response.body.deferred === true
      t.deferred ||= deferred
      entry.posts.push({ postMs: ms(posted, t.start), ageMs, status: response.status, deferred })
      return response
    }
    const work = (async () => {
      // Delay only the original in the timeout case. For expiry, delay
      // every attempt past both the ordinary and tonal validity windows.
      const response = await post(candidateFault === 'expired' ? 500 : first && candidateFault === 'delay' ? 180 : 0)
      // A duplicate delivery is independent of the response to the original.
      if (first && candidateFault === 'duplicate') candidatePosts.push(post(25))
      return response
    })()
    candidatePosts.push(work)
    // The client consumes fetch rejections. Keep the original promise so
    // fixture errors can still fail the benchmark at the drain below.
    const response = await work
    if (first && candidateFault === 'ack-lost') {
      entry.ackLost = true
      throw new Error('Injected lost response after server delivery')
    }
    entry.responseStatus = response.status
    return response
  }
  const onset = async url => {
    t.onset ??= now()
    t.attempts++
    t.id ??= new URL(url, 'http://fixture.invalid').searchParams.get('turn')
    if (drop) return { status: 503 }
    return send(url)
  }
  try {
    const before = await native.ping()
    const started = once(native, 'pet_action', { signal: AbortSignal.timeout(5000) })
    const run = await engine.start('选择右边')
    const [event] = await started
    assert.ok(event.action === 'fixture_drag_started' && event.held)
    if (after) assert.equal((await native.ping()).sends, before.sends + 1)
    const upload = await endpoint(pcm.subarray(trim), engine.getSnapshot(), onset, true, {
      beforeSpeech() { t.start = now() }, expectUploads: noise ? 0 : 1,
      onCandidate: candidate, onCandidateEnd: drop === 'all' ? undefined : send,
      onCandidateResume: drop === 'all' ? undefined : send,
      onSync() { t.sync++ },
    })
    if (upload) {
      assert.ok(t.id && t.id === new URL(upload.path, 'http://fixture.invalid').searchParams.get('turn'))
      t.upload = now()
      const { body } = await server.post(upload.path, upload.wav)
      t.intent = body.intent
    }
    t.tail.resolve()
    const result = await run.promise
    const stats = await native.ping()
    await Promise.all(candidatePosts)
    assert.equal(stats.held, false)
    assert.equal(stats.sends - before.sends, t.actions.filter(a => a.ok).length)
    const drag = t.actions.find(a => a.action === 'drag')
    const keys = t.actions.filter(a => a.ok && a.action === 'key')
    const first = keys[0]
    const directed = phrase.startsWith('改到')
    const matched = !!expected && (!directed || t.direction === expected) && keys.length === 1 && first.key === expected &&
      first.frame === 2 && t.fresh >= t.ack && t.fresh >= t.asr && result.status === 'completed'
    const correct = noise ? result.status === 'completed' && keys.length === 0 && drag.ok === true :
      name === 'stop' ? result.status === 'stopped' && keys.length === 0 : matched
    const row = { name, steps, phrase, expected, trimMs: trim / 32, latency, override, heard: t.heard, intent: t.intent,
      attempts: t.attempts, candidateAttempts: t.candidateAttempts ?? 0, sync: t.sync,
      deferred: t.deferred, brakeRequested: t.brakeRequested, requests: t.requests,
      status: result.status, dragSent: drag.ok === true, dragError: drag.error, releases: stats.releases - before.releases,
      oldDragSent: (directed || name === 'stop') && drag.ok === true,
      staleEnter: keys.some(a => a.key === 'enter'), wrongDirection: directed && keys.some(a => a.key !== expected),
      falsePause: !directed && name !== 'stop' && result.status === 'paused_takeover',
      keys: keys.map(a => a.key), correct, frames: t.frames,
      candidateMs: ms(t.candidate, t.start), onsetMs: ms(t.onset, t.start), pauseMs: ms(t.pending, t.start),
      releaseMs: ms(t.ack, t.start), dragEndMs: ms(drag.at, t.start), onsetToPauseMs: ms(t.pending, t.onset),
      pauseToReleaseMs: ms(t.ack, t.pending), cancelToAckMs: ms(t.ack, t.cancel), uploadMs: ms(t.upload, t.start),
      asrMs: ms(t.asr, t.upload), asrToFrameMs: ms(t.fresh, t.asr), releaseToActionMs: ms(first?.at, t.ack),
      firstCorrectMs: directed && matched ? ms(first.at, t.start) : null }
    // Freeze first-pass scoring. Only the simulated person sees the intended phrase.
    row.waitingForReview = !!(result.voiceDragReview && result.voiceDirectionScope)
    if (voiceDragConfirm && directed && result.status === 'paused_takeover' && row.waitingForReview) {
      const direction = phrase.match(/^改到([上下左右])边$/u)?.[1]
      assert.ok(direction, 'manual direction offered for a non-direction scenario')
      const startIndex = t.actions.length
      const body = Buffer.from(JSON.stringify({ scope: result.voiceDirectionScope, direction }))
      t.selectedAt = now()
      const response = await server.post('/skydive/voice/confirm-direction', body)
      const accepted = response.status === 200 && response.body.ok === true
      const resumed = accepted ? await engine._runPromise : engine.getSnapshot()
      const afterReview = await native.ping()
      assert.equal(afterReview.held, false)
      const sent = t.actions.slice(startIndex).filter(a => a.ok)
      assert.equal(afterReview.sends - stats.sends, sent.length)
      const action = sent[0]
      const frame = t.reviewFrame
      const fresh = !!frame && frame.at >= t.selectedAt && frame.frameGen > row.frames &&
        action?.frame === frame.frameGen && action.at >= frame.at
      const success = accepted && resumed.status === 'completed' && !keys.length && fresh && sent.length === 1 &&
        action.action === 'key' && action.key === expected && t.direction === expected
      row.review = { direction, accepted, status: resumed.status, noPriorKeys: !keys.length, fresh, success,
        keys: sent.filter(a => a.action === 'key').map(a => a.key), frame: frame?.frameGen,
        selectionToFrameMs: ms(frame?.at, t.selectedAt), selectionToActionMs: ms(action?.at, t.selectedAt) }
    }
    if (faultMatrix) {
      row.candidateDeliveries = deliveries
      const initial = deliveries[0]
      assert.ok(initial?.brake, 'First candidate must be eligible for the drag brake')
      const shouldRetry = candidateRetry && ['error', '503', 'ack-lost', 'delay', 'expired', 'all-lost'].includes(candidateFault)
      assert.equal(deliveries.length, shouldRetry ? 2 : 1, `${name}: candidate attempt count`)
      assert.ok(deliveries.every(entry => entry.id === initial.id && entry.at === initial.at && entry.brake === initial.brake),
        'Retry must keep the original candidate identity and timestamp')
      assert.ok(deliveries.flatMap(entry => entry.posts).filter(post => post.deferred).length <= 1,
        'A duplicate or delayed candidate must not open another wait')
      if (candidateFault === 'expired' || candidateFault === 'all-lost') {
        assert.ok(!t.deferred, 'Expired or lost candidates must not pause')
      }
      if (candidateFault === 'duplicate') {
        assert.equal(deliveries[0].posts.length, 2)
        assert.equal(deliveries[0].posts[1].deferred, false)
      }
      assert.equal(row.requests, 1, `${name}: exactly one native cancellation`)
      assert.ok(!row.staleEnter && !row.wrongDirection, `${name}: no stale Enter or wrong direction`)
      assert.ok(row.review?.success || row.correct, `${name}: correct final action on a fresh frame`)
    }
    return row
  } finally {
    t.tail.resolve()
    server.dispose()
  }
}
try {
  assert.equal((await native.ensureStarted()).fixture, 'simulated-input')
  const rows = []
  for (let sample = 0; sample < (windowsOnly ? 5 : faultMatrix ? 3 : 1); sample++) {
    for (const scenario of (windowsOnly ? windowsToMeasure : faultMatrix ? candidateFaults : scenarios)) {
      rows.push({ sample, ...await runCase(scenario) })
    }
  }
  const count = key => rows.filter(row => row[key]).length
  const reviews = rows.flatMap(row => row.review ? [row.review] : [])
  const median = (key, source = rows) => {
    const values = source.map(row => row[key]).filter(Number.isFinite).sort((a, b) => a - b)
    const mid = Math.floor(values.length / 2)
    return values.length ? +((values[mid] + values[(values.length - 1) >> 1]) / 2).toFixed(2) : null
  }
  console.log(JSON.stringify({
    scope: 'Windows fixed grammar and Huihui, paced client audio, in-process HTTP and JS/C# pipe. Scripted model, frames and input.',
    timing: 'From first 20 ms PCM block with RMS >= 0.005. Pause = first voiceInputPending state, release = first cancel ACK. Negative onsetToPause means pause before confirmed VAD. Actions measured at ACK.',
    scoring: 'correct scores final behavior separately from prior drag commits. wrong-asr substitutes a valid wrong transcript. lost-onset drops retries and sync, lost-all also drops candidate notices. Motion before release and actual drop effects are not simulated.',
    voiceDragBrake, windowsOnly, cases: rows.length, correct: count('correct'), staleEnter: count('staleEnter'),
    ...(candidateRetry && { voiceDragBrakeRetry: true }),
    ...(faultMatrix && {
      faultMatrix: true,
      faultScoring: 'Confirmed onset and sync are absent in every row. Each fault uses the same PCM and its fixed drag step count across variants.',
      faults: Object.fromEntries(candidateFaults.map(({ name }) => {
        const source = rows.filter(row => row.name === name)
        const posts = source.flatMap(row => row.candidateDeliveries.flatMap(entry => entry.posts))
        return [name, { cases: source.length, attempts: source.reduce((n, row) => n + row.candidateDeliveries.length, 0),
          delivered: posts.length, accepted: posts.filter(post => post.deferred).length,
          cancelRequests: source.reduce((n, row) => n + row.requests, 0),
          oldDragSent: source.filter(row => row.oldDragSent).length,
          recovered: source.filter(row => row.review?.success || row.correct).length,
          releaseMedianMs: median('releaseMs', source) }]
      })),
    }),
    ...(voiceDragConfirm && { voiceDragConfirm, reviewScoring: 'Top-level scores and row timings precede manual choice. Review uses the intended direction immediately, without human reaction time.',
      reviews: reviews.length, noPriorKeys: reviews.filter(r => r.noPriorKeys).length,
      freshAfterSelection: reviews.filter(r => r.fresh).length, recovered: reviews.filter(r => r.success).length,
      selectionToFrameMedianMs: median('selectionToFrameMs', reviews), selectionToActionMedianMs: median('selectionToActionMs', reviews) }),
    ...(windowsOnly && { medians: Object.fromEntries(['pauseMs', 'releaseMs', 'pauseToReleaseMs', 'asrToFrameMs',
      'firstCorrectMs'].map(key => [key, median(key)])) }),
    oldDragSent: count('oldDragSent'), falsePause: count('falsePause'), wrongDirection: count('wrongDirection'), rows,
  }, null, 2))
} finally {
  windows.close()
  await engine.dispose()
}
