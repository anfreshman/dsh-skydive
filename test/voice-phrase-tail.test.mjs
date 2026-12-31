import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import { mixBackground } from '../bench/voice-background.mjs'

// Exercise the actual VAD and WAV encoder without booting the UI or audio devices.
const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
function fragment(from, to) {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start)
  assert.ok(start >= 0 && end > start, 'Missing client fragment ' + from)
  return source.slice(start, end)
}
const encoder = fragment('function encodePcm16Wav(', 'function downsampleTo16k(')
const controller = fragment('const voiceController = (() => {', 'const STATUS_META =')
  .replace('function process20msFrame(frame)', 'globalThis.feed = process20msFrame; function process20msFrame(frame)')

async function fixture(enabled, scope = '', respond, {
  early, prime = true, version, split = false, preview = false, press = false, brake, retry = false, candidateReply,
} = {}) {
  let now = 1700000000000
  const calls = []
  const timers = new Map()
  const node = { connect() {}, disconnect() {} }
  const stream = { getTracks: () => [] }
  const sandbox = {
    API: '/skydive',
    Date: class extends Date { static now() { return now } },
    setTimeout(fn, ms) {
      assert.ok(ms === 40 || ms === 80 || ms === 240 || ms === 4000)
      timers.set(fn, ms)
      return fn
    },
    clearTimeout(fn) { timers.delete(fn) },
    navigator: { mediaDevices: { getUserMedia: async () => stream } },
    window: {
      crypto: globalThis.crypto,
      AudioContext: class {
        createMediaStreamSource() { return node }
        createScriptProcessor() { return node }
        close() {}
      },
    },
    crypto: globalThis.crypto,
    async fetch(path, options) {
      const url = new URL(path, 'http://fixture.invalid')
      calls.push({
        method: options.method, path: url.pathname, phase: url.searchParams.get('phase'),
        turn: url.searchParams.get('turn'), body: options.body,
        scope: url.searchParams.get('scope'), cancel: url.searchParams.get('cancel'),
        at: url.searchParams.get('at'), id: url.searchParams.get('id'),
        profile: url.searchParams.get('profile'),
        ...(url.searchParams.has('brake') && { brake: url.searchParams.get('brake') }),
        ...(url.searchParams.has('joined') && { joined: url.searchParams.get('joined') }),
      })
      if (candidateReply && url.pathname === '/skydive/voice/candidate') return candidateReply()
      if (url.pathname.endsWith('/onset') && !url.searchParams.has('cancel')) {
        return respond ? respond(calls.length) : acknowledgement(true)
      }
      return { ok: true, json: async () => ({ ok: true, warmed: true, intent: 'ignore' }) }
    },
  }
  const voice = vm.runInNewContext([encoder, controller, 'voiceController'].join('\n'), sandbox)
  voice.setVoiceSnapshot({ config: {
    voiceTurnPrefetch: enabled, voiceEarlyGuard: early, voiceSplitOnset: split,
    ...(brake !== undefined && { voiceDragBrake: brake }),
    voiceDragBrakeRetry: retry,
  },
    voiceOnsetScope: scope, voiceCandidateVersion: version, voiceSplitOnsetEnabled: split,
    voiceCandidatePreviewEnabled: preview, voicePressEnabled: press })
  assert.equal((await voice.start()).ok, true)
  const silence = new Int16Array(320)
  // Let the filter settle before the first silent frame so the count is exact.
  const tone = Int16Array.from(silence, (_, i) => i < 240 ? 6000 * Math.sin(i * Math.PI / 16) : 0)
  const quietTone = tone.map(sample => sample / 5)
  const harmonic = tone.map((x, i) => i < 240 ? x + 3000 * Math.sin(3 * i * Math.PI / 16) : 0)
  const feed = (frame, n) => {
    for (let i = 0; i < n; i++) {
      now += 20
      sandbox.feed(frame)
    }
  }
  const pause = n => feed(silence, n)
  const speak = (n, quiet = false) => feed(quiet ? quietTone : tone, n)
  pause(24)
  if (prime) {
    speak(12)
    assert.equal(voice.getState().speaking, true)
  }
  const expire = (delay = 80) => {
    for (const [fn, ms] of [...timers]) {
      if (ms !== delay) continue
      timers.delete(fn)
      fn()
    }
  }
  const background = n => feed(Int16Array.from(tone, x => x / 32), n)
  return { calls, voice, pause, speak, background, expire, feed, tone, harmonic, advance(ms) { now += ms }, batchSilence(n) {
    for (let i = 0; i < n; i++) sandbox.feed(silence)
  } }
}

function acknowledgement(held) {
  return { ok: true, json: async () => ({ ok: true, held }) }
}

function warmup(call, phase, turn = call.turn) {
  assert.equal(call.method, 'POST')
  assert.equal(call.path, '/skydive/voice/warmup')
  assert.equal(call.phase, phase)
  assert.equal(call.turn, turn)
  if (phase) assert.ok(turn)
  assert.equal(call.body, undefined)
  return turn
}

function utterance(call, turn, frameCount) {
  assert.equal(call.method, 'POST')
  assert.equal(call.path, '/skydive/voice/utterance')
  assert.equal(call.turn, turn)
  const wav = Buffer.from(call.body)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt32LE(40), frameCount * 640)
  assert.equal(wav.length, 44 + frameCount * 640)
}

// 15 pre-roll frames include onset and the remaining five follow it.
const phraseFrames = 20

test('two strong frames send metadata only, preserving seven-frame onset and WAV length', async () => {
  const { calls, speak, pause, voice } = await fixture(false, 'run+1', null, { early: true, prime: false })
  speak(1)
  assert.equal(calls.length, 0)
  speak(1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/skydive/voice/candidate')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].scope, 'run+1')
  assert.ok(calls[0].id)
  assert.equal(calls[0].at, String(1700000000000 + 26 * 20))
  assert.equal(calls[0].body, undefined)
  assert.equal(calls[0].turn, null)
  speak(4)
  assert.equal(voice.getState().speaking, false)
  assert.equal(calls.length, 1)
  speak(1)
  assert.equal(voice.getState().speaking, true)
  assert.equal(calls[1].path, '/skydive/voice/onset')
  speak(5)
  pause(24)
  assert.equal(calls.length, 3)
  utterance(calls[2], calls[1].turn, phraseFrames + 24)
})

const previewOptions = { early: true, prime: false, version: 2, preview: true }

for (const kind of ['single tone', 'unequal dual tone', 'white noise']) {
  test('drag brake leaves the ordinary candidate unmarked for ' + kind, async () => {
    const f = await fixture(false, 'run+1', null, { ...previewOptions, brake: true })
    let seed = 12345
    const samples = new Int16Array(640)
    for (let i = 0; i < samples.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      const phase = 2 * Math.PI * i / 16000
      samples[i] = 6000 * (kind === 'white noise' ? seed / 2 ** 31 - 1 :
        Math.sin(697 * phase) + (kind === 'single tone' ? 0 : 0.6 * Math.sin(1477 * phase)))
    }
    f.feed(samples.subarray(0, 320), 1)
    f.feed(samples.subarray(320), 1)
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].path, '/skydive/voice/candidate')
    assert.notEqual(f.calls[0].profile, 'preview')
    assert.equal(f.calls[0].brake, undefined)
  })
}

const brakeFrame = Int16Array.from({ length: 320 }, (_, i) => {
  const phase = i * Math.PI / 20
  return 6000 * Math.sin(phase) + 3800 * Math.sin(2 * phase) +
    3200 * Math.sin(3 * phase) + 2600 * Math.sin(5 * phase)
})

test('only opted-in harmonic speech marks a drag brake, preserving onset and WAV bytes', async () => {
  let reference
  for (const brake of [undefined, false, true]) {
    const f = await fixture(false, 'run+1', null, { ...previewOptions, brake })
    const frame = brakeFrame
    f.feed(frame, 2)
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].path, '/skydive/voice/candidate')
    assert.equal(f.calls[0].brake, brake ? '1' : undefined)
    assert.equal(f.calls[0].body, undefined)
    f.feed(frame, 4)
    assert.equal(f.voice.getState().speaking, false)
    f.feed(frame, 1)
    assert.equal(f.calls[1].path, '/skydive/voice/onset')
    f.feed(frame, 4)
    f.speak(1) // Use the fixture's quiet tail to let the filter settle.
    f.pause(24)
    assert.equal(f.calls.length, 3)
    assert.ok(f.calls.slice(1).every(c => c.brake === undefined))
    utterance(f.calls[2], f.calls[1].turn, phraseFrames + 24)
    const wav = Buffer.from(f.calls[2].body)
    reference ??= wav
    assert.deepEqual(wav, reference)
  }
})

const retryFixture = (candidateReply, options = {}) => fixture(false, 'run+1', null, {
  ...previewOptions, brake: true, retry: true, candidateReply, ...options,
})

for (const fault of ['reject', '503', 'no response']) {
  test('drag brake retries the same candidate once after 40 ms on ' + fault, async () => {
    const late = Promise.withResolvers()
    const f = await retryFixture(() => {
      if (fault === 'reject') throw new Error('lost')
      return fault === '503' ? { ok: false, status: 503 } : late.promise
    })
    f.feed(brakeFrame, 2)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.calls[0].brake, '1')
    assert.equal(f.calls.length, 1)
    f.advance(40)
    f.expire(40)
    late.resolve({ ok: true })
    await new Promise(resolve => setImmediate(resolve))
    f.advance(40)
    f.expire(40)
    assert.deepEqual(f.calls, [f.calls[0], f.calls[0]])
  })
}

for (const reason of ['ack', 'disabled', 'disabled while waiting', 'ordinary tone', 'new scope', 'expired', 'stopped', 'onset', 'pending', 'resume']) {
  test('drag brake suppresses a pending retry after ' + reason, async () => {
    const f = await retryFixture(() => reason === 'ack' ? { ok: true } : { ok: false }, { retry: reason !== 'disabled' })
    f.feed(reason === 'ordinary tone' ? f.tone : brakeFrame, 2)
    await new Promise(resolve => setImmediate(resolve))
    if (reason === 'stopped') f.voice.stop()
    if (reason === 'expired') f.advance(420)
    if (reason === 'onset') f.feed(brakeFrame, 5)
    if (reason === 'resume') { f.pause(3); f.feed(brakeFrame, 2) }
    if (['new scope', 'pending', 'disabled while waiting'].includes(reason)) f.voice.setVoiceSnapshot({
      voiceOnsetScope: reason === 'new scope' ? 'next' : 'run+1', voiceInputPending: reason === 'pending',
      config: { voiceEarlyGuard: true, voiceDragBrake: true, voiceDragBrakeRetry: reason !== 'disabled while waiting' },
    })
    const paths = f.calls.map(c => c.path)
    assert.equal(paths[0], '/skydive/voice/candidate')
    if (reason === 'resume') assert.equal(paths[1], '/skydive/voice/candidate/resume')
    f.advance(40)
    f.expire(40)
    assert.deepEqual(f.calls.map(c => c.path), paths)
  })
}

test('a weak lead-in previews speech one frame early without changing the tonal candidate or WAV', async () => {
  const recordings = []
  for (const preview of [false, true]) {
    const f = await fixture(false, 'run+1', null, { ...previewOptions, preview })
    f.speak(1, true)
    assert.equal(f.calls.length, 0)
    f.speak(1)
    assert.equal(f.calls.length, preview ? 1 : 0)
    f.speak(1)
    const candidate = f.calls.at(-1)
    assert.equal(candidate.path, '/skydive/voice/candidate')
    assert.equal(candidate.profile, 'tonal')
    assert.equal(candidate.at, String(1700000000000 + 27 * 20))
    if (preview) {
      const first = f.calls[0]
      assert.equal(first.path, candidate.path)
      assert.equal(first.method, 'POST')
      assert.equal(first.profile, 'preview')
      assert.equal(first.scope, 'run+1')
      assert.ok(first.id)
      assert.notEqual(first.id, candidate.id)
      assert.equal(Number(candidate.at) - Number(first.at), 20)
      assert.equal(first.body, undefined)
      assert.equal(first.turn, null)
    }
    f.speak(3)
    assert.equal(f.voice.getState().speaking, false)
    f.speak(1)
    assert.equal(f.calls.at(-1).path, '/skydive/voice/onset')
    f.speak(5)
    f.pause(24)
    assert.equal(f.calls.length, preview ? 4 : 3)
    utterance(f.calls.at(-1), f.calls.at(-2).turn, phraseFrames + 24)
    recordings.push(Buffer.from(f.calls.at(-1).body))
  }
  assert.deepEqual(recordings[1], recordings[0])
})

test('preview requires an active guard and a contiguous voiced lead-in before the first strong frame', async () => {
  for (const [scope, early, gap] of [['', true, 0], ['active', false, 0], ['active', true, 1]]) {
    const f = await fixture(false, scope, null, { ...previewOptions, early })
    f.speak(1, true)
    f.pause(gap)
    f.speak(1)
    assert.equal(f.calls.length, 0)
    f.speak(1)
    assert.deepEqual(f.calls.map(c => c.profile), scope && early ? ['tonal'] : [])
  }
})

test('preview alone never records, uploads or sends follow-ups and has a 300 ms cooldown', async () => {
  const f = await fixture(false, 'active', null, previewOptions)
  for (const silence of [0, 10, 1]) {
    f.pause(silence)
    f.speak(1, true)
    f.speak(1)
    assert.equal(f.calls.length, silence === 1 ? 2 : 1)
  }
  f.pause(24)
  assert.equal(f.voice.getState().speaking, false)
  assert.equal(f.voice.flushNow(), false)
  assert.deepEqual(f.calls.map(c => [c.path, c.profile, c.body]), [
    ['/skydive/voice/candidate', 'preview', undefined],
    ['/skydive/voice/candidate', 'preview', undefined],
  ])
  assert.equal(Number(f.calls[1].at) - Number(f.calls[0].at), 300)
})

test('disabling preview before a strong frame retains normal candidate detection', async () => {
  const f = await fixture(false, 'active', null, previewOptions)
  f.speak(1, true)
  f.voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceOnsetScope: 'active',
    voiceCandidatePreviewEnabled: false, voiceCandidateVersion: 2 })
  f.speak(1)
  assert.equal(f.calls.length, 0)
  f.speak(1)
  assert.deepEqual(f.calls.map(c => c.profile), ['tonal'])
})

test('stopping after a preview sends no cancellation or audio', async () => {
  const f = await fixture(false, 'active', null, previewOptions)
  f.speak(1, true)
  f.speak(1)
  f.voice.stop()
  assert.equal(f.voice.flushNow(), false)
  assert.deepEqual(f.calls.map(c => [c.profile, c.body]), [['preview', undefined]])
})

test('changing scope resets preview cooldown and discards previous lead-in evidence', async () => {
  const f = await fixture(false, 'first', null, previewOptions)
  f.speak(1, true)
  f.speak(1)
  f.pause(1)
  f.speak(1, true)
  f.voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceOnsetScope: 'second',
    voiceCandidatePreviewEnabled: true, voiceCandidateVersion: 2 })
  f.speak(1)
  assert.equal(f.calls.length, 1)
  f.pause(1)
  f.speak(1, true)
  f.speak(1)
  assert.deepEqual(f.calls.map(c => [c.scope, c.profile]), [['first', 'preview'], ['second', 'preview']])
  assert.ok(Number(f.calls[1].at) - Number(f.calls[0].at) < 300)
})

test('short noises cannot record or upload, and resumed candidates wait for the 340 ms deadline', async () => {
  const { calls, speak, pause, voice } = await fixture(false, 'active', null, { early: true, prime: false })
  speak(1)
  pause(1)
  speak(1)
  assert.equal(calls.length, 0)
  speak(1)
  pause(2)
  speak(2)
  assert.equal(calls.length, 2)
  pause(11)
  speak(2)
  pause(24)
  assert.deepEqual(calls.map(c => c.path), ['/skydive/voice/candidate', '/skydive/voice/candidate/resume',
    '/skydive/voice/candidate', '/skydive/voice/candidate/end'])
  assert.equal(calls[1].at, calls[0].at)
  assert.equal(calls[3].at, calls[2].at)
  assert.equal(Number(calls[2].at) - Number(calls[0].at), 340)
  assert.equal(voice.getState().speaking, false)
  assert.equal(voice.flushNow(), false)
})

test('a burst inside an extended wait does not consume the next candidate cooldown', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false })
  f.speak(2)
  f.pause(2)
  f.speak(2)
  f.pause(9)
  f.speak(2) // 300 ms, the engine is still waiting
  assert.equal(f.calls.length, 2)
  f.pause(1)
  f.speak(2) // 360 ms, a new candidate can be accepted
  assert.equal(f.calls.length, 3)
  assert.equal(Number(f.calls[2].at) - Number(f.calls[0].at), 360)
})

test('ordinary silence release retains a 300 ms cooldown', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false })
  f.speak(2)
  f.pause(13)
  f.speak(2)
  assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate', '/skydive/voice/candidate/end',
    '/skydive/voice/candidate'])
})

for (const [burst, gap, noise] of [[2, 8, true], [3, 7, false], [4, 6, true]]) {
  test('a strong return at 180 ms extends even after ' + burst + ' voiced frames and ' +
    (noise ? 'soft background sound' : 'silence'), async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false })
    f.speak(burst)
    if (noise) f.background(gap)
    else f.pause(gap)
    assert.equal(f.calls.length, 1)
    f.speak(1)
    assert.equal(f.calls[1]?.path, '/skydive/voice/candidate/resume')
    assert.equal(f.voice.getState().speaking, false)
    f.speak(6)
    assert.equal(f.calls[2].path, '/skydive/voice/onset')
  })
}

test('isolated two-frame bursts require nine quiet frames and 180 ms before release', async () => {
  for (const batched of [true, false]) {
    const f = await fixture(false, 'run+1', null, { early: true, prime: false })
    f.speak(2)
    if (batched) f.batchSilence(9)
    f.pause(8)
    assert.equal(f.calls.length, 1)
    f.pause(1)
    assert.equal(f.calls.length, 2)
    f.pause(10)
    assert.equal(f.calls.length, 2)
    assert.deepEqual(f.calls[1], { ...f.calls[0], path: '/skydive/voice/candidate/end' })
  }
})

for (const gap of [1, 3, 6]) {
  test('two resumed voiced frames after ' + gap * 20 + ' ms preserve normal recording', async () => {
    const f = await fixture(false, 'run+1', null, { early: true, prime: false })
    f.speak(2)
    f.pause(gap)
    f.speak(1, true)
    assert.equal(f.calls.length, 1)
    f.speak(1, true)
    assert.deepEqual(f.calls[1], { ...f.calls[0], path: '/skydive/voice/candidate/resume' })
    f.speak(4)
    assert.equal(f.calls.length, 2)
    f.speak(1)
    assert.equal(f.calls[2].path, '/skydive/voice/onset')
    assert.equal(f.voice.getState().speaking, true)
  })
}

test('a longer burst or a single weak returning frame rules out early release', async () => {
  for (const gap of [0, 1]) {
    const f = await fixture(false, 'active', null, { early: true, prime: false })
    f.speak(2)
    f.pause(gap)
    f.speak(1, true)
    f.pause(20)
    assert.equal(f.calls.length, 1)
  }
})

test('switching runs and stopping the microphone discard outstanding candidate evidence', async () => {
  for (const restart of [true, false]) {
    const f = await fixture(false, 'first', null, { early: true, prime: false })
    f.speak(2)
    f.pause(5)
    if (restart) {
      f.voice.stop()
      await f.voice.start()
    } else f.voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceOnsetScope: 'next' })
    f.pause(20)
    assert.equal(f.calls.length, 1)
  }
})

for (const [reason, scope, early, quiet] of [
  ['default settings', 'active', undefined, false],
  ['no active scope', '', true, false],
  ['quiet speech', 'active', true, true],
]) {
  test('ordinary onset without a candidate for ' + reason, async () => {
    const { calls, speak, voice } = await fixture(false, scope, null, { early, prime: false })
    speak(6, quiet)
    assert.equal(calls.length, 0)
    speak(1, quiet)
    assert.equal(voice.getState().speaking, true)
    assert.deepEqual(calls.map(c => c.path), [scope ? '/skydive/voice/onset' : '/skydive/voice/warmup'])
  })
}

test('a new run resets both candidate cooldown and partial evidence', async () => {
  const { calls, speak, pause, voice } = await fixture(false, 'first', null, { early: true, prime: false })
  speak(2)
  pause(1)
  speak(1)
  voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceOnsetScope: 'second' })
  speak(1)
  assert.equal(calls.length, 1)
  speak(1)
  assert.deepEqual(calls.map(c => c.scope), ['first', 'second'])
  assert.ok(calls.every(c => c.path.endsWith('/candidate')))
})

test('a task boundary cannot combine five old frames and two new ones into a recording', async () => {
  const f = await fixture(false, 'first', null, { early: true, prime: false })
  f.speak(5)
  f.voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceOnsetScope: 'next' })
  f.speak(2)
  assert.equal(f.voice.getState().speaking, false)
  assert.deepEqual(f.calls.map(c => c.scope), ['first', 'next'])
  f.speak(5)
  assert.equal(f.voice.getState().speaking, true)
  assert.equal(f.calls[2].scope, 'next')
  assert.equal(f.voice.flushNow(), true)
  utterance(f.calls[3], f.calls[2].turn, 7)
})

test('a 140 ms pause resumes and extends the guard before ordinary onset', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false })
  f.speak(2)
  f.pause(7)
  f.speak(7)
  assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate',
    '/skydive/voice/candidate/resume', '/skydive/voice/onset'])
})

test('a 160 ms quiet gap resumes and extends the guard before ordinary onset', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false })
  f.speak(2)
  f.pause(8)
  f.speak(1)
  assert.equal(f.calls[1].path, '/skydive/voice/candidate/resume')
  assert.equal(f.voice.getState().speaking, false)
  f.speak(6)
  assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate',
    '/skydive/voice/candidate/resume', '/skydive/voice/onset'])
})

test('a 180 ms pause may release a candidate before speech returns', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false })
  f.speak(2)
  f.pause(9)
  f.speak(7)
  assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate',
    '/skydive/voice/candidate/end', '/skydive/voice/onset'])
})

test('a tonal candidate negotiates a longer pause window', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2 })
  f.speak(2)
  assert.equal(f.calls[0].path, '/skydive/voice/candidate')
  assert.equal(f.calls[0].profile, 'tonal')
  assert.equal(f.calls[0].body, undefined)
  f.pause(10)
  f.speak(1)
  assert.equal(f.calls[1].path, '/skydive/voice/candidate/resume')
  f.speak(6)
  assert.equal(f.calls.at(-1).path, '/skydive/voice/onset')
  assert.equal(f.voice.flushNow(), true)
  utterance(f.calls.at(-1), f.calls[2].turn, 19)
  const pcm = Buffer.from(f.calls.at(-1).body).subarray(44)
  const frame = Buffer.from(f.tone.buffer)
  assert.deepEqual(pcm, Buffer.concat([frame, frame, Buffer.alloc(10 * 640), ...Array(7).fill(frame)]))
})

test('tonal silence requires thirteen quiet frames and 260 ms without starting a recording', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2 })
  f.speak(2)
  f.batchSilence(13)
  f.pause(12)
  assert.equal(f.calls.length, 1)
  f.pause(1)
  assert.deepEqual(f.calls[1], { ...f.calls[0], path: '/skydive/voice/candidate/end' })
  f.pause(12)
  assert.equal(f.voice.flushNow(), false)
  assert.equal(f.calls.length, 2)
})

test('a 240 ms silence after two tonal frames can resume without relaxing ordinary onset', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
  f.speak(2)
  f.pause(12)
  assert.equal(f.calls.length, 1)
  f.feed(f.harmonic, 6)
  assert.equal(f.voice.getState().speaking, false)
  assert.equal(f.calls[1].path, '/skydive/voice/candidate/resume')
  f.feed(f.harmonic, 1)
  assert.equal(f.calls[2].path, '/skydive/voice/onset')
  assert.equal(f.voice.flushNow(), true)
  utterance(f.calls[3], f.calls[2].turn, 21)
  assert.equal(f.calls[3].joined, undefined)
  assert.deepEqual(Buffer.from(f.calls[3].body).subarray(44), Buffer.concat([
    Buffer.from(f.tone.buffer), Buffer.from(f.tone.buffer), Buffer.alloc(12 * 640),
    ...Array(7).fill(Buffer.from(f.harmonic.buffer)),
  ]))
})

test('six voiced prefix frames keep a delayed resume inside the tonal candidate window', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
  f.speak(6)
  f.pause(12)
  f.feed(f.harmonic, 4)
  assert.equal(f.calls[1].path, '/skydive/voice/candidate/resume')
  assert.equal(f.voice.getState().speaking, true)
  assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate',
    '/skydive/voice/candidate/resume', '/skydive/voice/onset'])
  assert.equal(f.voice.flushNow(), true)
  utterance(f.calls[3], f.calls[2].turn, 22)
  assert.equal(f.calls[2].joined, '1')
  assert.equal(f.calls[3].joined, '1')
})

for (const gap of [10, 11, 12, 13]) {
  test('split onset at ' + gap * 20 + ' ms ' + (gap <= 12 ? 'joins' : 'does not join') + ' a returning phrase', async () => {
    const f = await fixture(false, 'active', null, {
      early: true, prime: false, version: 2, split: true,
    })
    f.speak(1, true)
    f.speak(2)
    assert.equal(f.calls[0].path, '/skydive/voice/candidate')
    assert.equal(f.calls[0].profile, 'tonal')
    f.pause(gap)
    f.feed(f.harmonic, 3)
    assert.equal(f.voice.getState().speaking, false)
    f.feed(f.harmonic, 1)
    if (gap <= 12) {
      assert.equal(f.voice.getState().speaking, true)
      assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate',
        '/skydive/voice/candidate/resume', '/skydive/voice/onset'])
      assert.equal(f.voice.flushNow(), true)
      utterance(f.calls.at(-1), f.calls[2].turn, 7 + gap)
      const wav = Buffer.from(f.calls.at(-1).body)
      const pcm = wav.subarray(44)
      const quiet = Buffer.from(Int16Array.from(f.tone, x => x / 5).buffer)
      const tone = Buffer.from(f.tone.buffer)
      assert.deepEqual(pcm, Buffer.concat([
        quiet, tone, tone, ...Array(gap).fill(Buffer.alloc(640)),
        ...Array(4).fill(Buffer.from(f.harmonic.buffer)),
      ]))
    } else {
      assert.equal(f.voice.getState().speaking, false)
      f.speak(3)
      assert.equal(f.voice.getState().speaking, true)
      assert.equal(f.calls.at(-1).path, '/skydive/voice/onset')
    }
  })
}

for (const gap of [10, 12, 13]) {
  test('split onset counts the third strong frame before a ' + gap * 20 + ' ms pause', async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    f.speak(3)
    f.pause(gap)
    f.feed(f.harmonic, 3)
    assert.equal(f.voice.getState().speaking, false)
    f.feed(f.harmonic, 1)
    assert.equal(f.voice.getState().speaking, gap <= 12)
    if (gap <= 12) {
      assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate',
        '/skydive/voice/candidate/resume', '/skydive/voice/onset'])
      assert.equal(f.voice.flushNow(), true)
      utterance(f.calls.at(-1), f.calls[2].turn, gap + 7)
    }
  })
}

for (const jitter of [20, 21]) {
  test('split onset bounds delivery jitter after twelve silent frames at ' + jitter + ' ms', async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    f.speak(3)
    f.pause(12)
    f.advance(jitter)
    f.feed(f.harmonic, 4)
    assert.equal(f.voice.getState().speaking, jitter <= 20)
    if (jitter > 20) f.feed(f.harmonic, 3)
    assert.equal(f.voice.flushNow(), true)
    utterance(f.calls.at(-1), f.calls[2].turn, jitter <= 20 ? 19 : 15)
  })
}

for (const age of [420, 421]) {
  test('transport grace cannot extend split audio past 420 ms, age ' + age, async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    f.speak(3)
    f.pause(12)
    f.feed(f.harmonic, 1)
    f.advance(age - 340)
    f.feed(f.harmonic, 3)
    assert.equal(f.voice.getState().speaking, age === 420)
    if (age > 420) f.feed(f.harmonic, 3)
    assert.equal(f.voice.flushNow(), true)
    utterance(f.calls.at(-1), f.calls[2].turn, age === 420 ? 19 : 15)
  })
}

function noiseFrame() {
  const noise = new Int16Array(320)
  let seed = 271828
  for (let i = 0; i < 240; i += 3) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    noise.fill((seed >>> 16) / 4 - 8192, i, i + 3)
  }
  return noise
}

// Generate a continuous 100 Hz harmonic series offset from the 20 ms
// capture clock. Both edges land inside frames, including the quiet padding.
function offsetBurst(gains, offset, harmonics = [3, 5, 7, 11, 13, 17, 19, 23]) {
  const pcm = new Int16Array((gains.length + 1) * 320)
  for (let i = 0; i < gains.length * 320; i++) {
    const angle = 2 * Math.PI * i / 160
    pcm[offset + i] = gains[Math.floor(i / 320)] * harmonics.reduce((s, k) => s + Math.sin(k * angle), 0)
  }
  return pcm
}

for (const mode of ['fifth frame', 'sixth frame', 'one ms edge', 'no edge', 'deadline', 'expired', 'disabled', 'weak prefix',
  'weak return', 'second gap', 'long gap', 'stationary two-tone', 'loud tail']) {
  test('off-grid split onset: ' + mode, async () => {
    const f = await fixture(false, 'active', null, {
      early: true, prime: false, version: 2, split: mode !== 'disabled',
    })
    const prefix = offsetBurst([mode === 'weak prefix' ? 400 : 650, 2300], 160)
    const gap = mode === 'long gap' ? 13 : 12
    const late = mode === 'sixth frame' || mode === 'loud tail'
    const offset = mode === 'one ms edge' ? 16 : mode === 'no edge' ? 0 : 128
    let returning = offsetBurst([3300, 2400, 1650, mode === 'weak return' ? 480 : 1050], offset)
    if (late) {
      // Only the final pair has a common pitch, after three declining noise frames.
      returning = offsetBurst([0, 0, 0, 1050, mode === 'loud tail' ? 900 : 390], 160)
      for (const [i, gain] of [2, 1.5, 1].entries()) {
        returning.set(noiseFrame().map(x => x * gain), 160 + i * 320)
      }
    } else if (mode === 'stationary two-tone') {
      returning = offsetBurst([4200, 4200, 4200, 4200, 4200], 128, [5, 13])
    }
    for (let i = 0; i < prefix.length; i += 320) f.feed(prefix.subarray(i, i + 320), 1)
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].path, '/skydive/voice/candidate')
    assert.equal(f.calls[0].profile, ['disabled', 'weak prefix'].includes(mode) ? null : 'tonal')
    f.pause(gap)
    for (let i = 0; i < returning.length; i += 320) {
      assert.equal(f.voice.getState().speaking, false)
      if (i === 320 && mode === 'second gap') f.pause(1)
      if (i === 1280 && mode === 'deadline') f.advance(80)
      if (i === 1280 && mode === 'expired') f.advance(81)
      f.feed(returning.subarray(i, i + 320), 1)
    }
    const joined = ['fifth frame', 'sixth frame', 'one ms edge', 'deadline'].includes(mode)
    assert.equal(f.voice.getState().speaking, joined)
    assert.equal(f.voice.flushNow(), joined)
    if (!joined) {
      assert.ok(f.calls.every(c => c.path.includes('/candidate') && !c.body))
      return
    }
    assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/candidate',
      '/skydive/voice/candidate/resume', '/skydive/voice/onset', '/skydive/voice/utterance'])
    const [, , onset, wav] = f.calls
    assert.equal(onset.joined, '1')
    assert.equal(wav.joined, '1')
    utterance(wav, onset.turn, 3 + gap + returning.length / 320)
    assert.deepEqual(Buffer.from(wav.body).subarray(44), Buffer.concat([
      Buffer.from(prefix.buffer), Buffer.alloc(gap * 640), Buffer.from(returning.buffer),
    ]))
  })
}

for (const mode of ['200 ms', '240 ms', 'no pitch', 'slow fade', 'loud tail', 'expired', 'late dual tone', 'noisy late dual tone']) {
  test('late pitch across an 11 ms frame boundary: ' + mode, async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    f.speak(3)
    const gap = mode === '200 ms' ? 10 : 12
    f.pause(gap)
    // The vowel settles at the start of capture frame four. Realigning
    // the attack leaves only 9 ms of tail after the fourth aligned frame.
    const pcm = offsetBurst([0, 0, 0, 1050, mode === 'loud tail' ? 900 : 410], 176)
    for (const [i, gain] of [2, 1.5, 1].entries()) {
      pcm.set(noiseFrame().map(x => x * gain), 176 + i * 320)
    }
    if (mode.endsWith('dual tone')) {
      // Keep the same RMS envelope as the eight-harmonic vowel. Only
      // the final two capture frames contain the 500 + 1300 Hz alert.
      for (let i = 3 * 320; i < 5 * 320; i++) {
        const j = i - 3 * 320 - 176
        const angle = 2 * Math.PI * j / 160
        const gain = j < 0 ? 2300 : j < 320 ? 1050 : 410
        pcm[i] = gain * Math.sqrt(8 / 1.36) * (Math.sin(5 * angle) + 0.6 * Math.sin(13 * angle))
      }
      if (mode.startsWith('noisy')) mixBackground(Buffer.from(pcm.buffer))
    } else if (mode !== 'no pitch') {
      const vowel = offsetBurst([mode === 'slow fade' ? 1880 : 2300], 0)
      pcm.set(vowel.subarray(144, 320), 3 * 320)
    }
    for (let i = 0; i < 5; i++) {
      assert.equal(f.voice.getState().speaking, false)
      if (i === 4 && mode === 'expired') f.advance(61)
      f.feed(pcm.subarray(i * 320, (i + 1) * 320), 1)
    }
    const joined = mode.endsWith(' ms')
    assert.equal(f.voice.flushNow(), joined)
    if (joined) {
      const wav = f.calls.at(-1)
      assert.equal(wav.joined, '1')
      utterance(wav, f.calls.at(-2).turn, 3 + gap + 5)
      assert.deepEqual(Buffer.from(wav.body).subarray(-5 * 640), Buffer.from(pcm.buffer, 0, 5 * 640))
    } else assert.ok(f.calls.every(c => c.path.includes('/candidate') && !c.body))
  })
}

for (const offset of [2, 10, 18]) {
  test('fading dual tones at ' + offset + ' ms cannot join through early or aligned onset', async () => {
    for (const harmonics of [[5, 13], [4, 12]]) {
      const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
      function burst(gains) {
        const pcm = offsetBurst(gains, offset * 16, harmonics)
        for (let i = 0; i < pcm.length; i += 320) f.feed(pcm.subarray(i, i + 320), 1)
      }
      burst([2500, 6900])
      assert.equal(f.calls[0].path, '/skydive/voice/candidate')
      f.pause(10)
      burst([6900, 5200, 4100, 2900, 600])
      assert.equal(f.voice.getState().speaking, false)
      f.pause(25)
      assert.ok(f.calls.every(c => c.path.includes('/candidate') && !c.body))
    }
  })
}

// A voiced consonant can take most of the returning syllable to settle.
// Three non-periodic frames then two harmonics put the first common
// period at frame five. No microphone or speech synthesizer is required.
for (const mode of ['late pitch', 'at deadline', 'past deadline', 'weak attack', 'no pitch',
  'single tone', 'fifth frame beep', 'one gap', 'disabled', 'partial onset', 'rising', 'steady', 'no decay']) {
  test('late split pitch: ' + mode, async () => {
    const f = await fixture(false, 'active', null, {
      early: true, prime: false, version: 2, split: mode !== 'disabled',
    })
    const noise = noiseFrame()
    if (mode !== 'partial onset') f.speak(1, true)
    f.speak(2)
    f.pause(12)
    if (mode === 'one gap') {
      f.feed(noise, 1)
      f.pause(1)
    }
    const gains = mode === 'no decay' ? [1, 1.5, 2] : [2.4, 2, 1.6]
    const attack = gains.map(g => noise.map(x => x * g / (mode === 'weak attack' ? 8 : 1)))
    for (const part of attack) f.feed(part, 1)
    const fourth = (mode === 'single tone' ? f.tone : f.harmonic).map(x => x * 0.7)
    f.feed(fourth, 1)
    assert.equal(f.voice.getState().speaking, false)
    if (mode.endsWith('deadline')) f.advance(mode === 'at deadline' ? 80 : 81)
    const tail = mode === 'no pitch' ? noise : mode === 'fifth frame beep' ? f.tone : fourth
    const fifth = tail.map(x => x * (mode === 'rising' ? 2 : mode === 'steady' ? 1 : 0.23))
    f.feed(fifth, 1)
    const joined = mode === 'late pitch' || mode === 'at deadline'
    assert.equal(f.voice.getState().speaking, joined)
    if (joined) {
      assert.equal(f.calls.at(-1).joined, '1')
      assert.equal(f.voice.flushNow(), true)
      const wav = f.calls.at(-1)
      assert.equal(wav.joined, '1')
      utterance(wav, f.calls.at(-2).turn, 20)
      const pcm = Buffer.from(wav.body).subarray(44)
      assert.deepEqual(pcm.subarray(15 * 640), Buffer.concat([...attack, fourth, fifth].map(a => Buffer.from(a.buffer))))
    } else {
      assert.equal(f.voice.flushNow(), false)
      assert.ok(f.calls.every(c => c.path.includes('/candidate') && !c.body))
    }
  })
}

test('fifth-frame split evidence rejects continuous dual-tone prompts after noise', async () => {
  for (const low of [697, 770, 852, 941]) for (const high of [1209, 1336, 1477]) {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    const dual = Int16Array.from({ length: 640 }, (_, i) =>
      3900 * Math.sin(2 * Math.PI * low * i / 16000) +
      3900 * Math.sin(2 * Math.PI * high * i / 16000))
    f.speak(1, true)
    f.speak(2)
    f.pause(12)
    f.feed(noiseFrame(), 3)
    f.feed(dual.slice(0, 320), 1)
    f.feed(dual.slice(320), 1)
    assert.equal(f.voice.getState().speaking, false)
    f.pause(25)
    assert.ok(f.calls.every(c => c.path.includes('/candidate') && !c.body))
  }
})

for (const background of [false, true]) {
  test('matching unequal dual-tone bursts cannot join after a gap, background=' + background, async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    const pcm = new Int16Array(19 * 320)
    function burst(start, gains) {
      for (let i = 0; i < gains.length * 320; i++) {
        pcm[start * 320 + 32 + i] = gains[Math.floor(i / 320)] *
          (Math.sin(2 * Math.PI * 500 * i / 16000) + 0.6 * Math.sin(2 * Math.PI * 1336 * i / 16000))
      }
    }
    burst(0, [2500, 6900])
    burst(13, [6900, 5200, 4100, 2900, 600])
    if (background) mixBackground(Buffer.from(pcm.buffer))
    for (let i = 0; i < pcm.length; i += 320) f.feed(pcm.subarray(i, i + 320), 1)
    assert.equal(f.voice.getState().speaking, false)
    assert.equal(f.voice.flushNow(), false)
    assert.ok(f.calls.length > 0)
    assert.ok(f.calls.every(c => c.path.includes('/candidate') && !c.body))
  })

  test('harmonic speech can still join after an interrupted syllable, background=' + background, async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    const pcm = new Int16Array(20 * 320)
    pcm.set(f.tone.map(x => x / 5))
    pcm.set(f.tone, 320)
    pcm.set(f.tone, 640)
    const gains = [3.3, 2.4, 1.65, 1.05, 0.35]
    gains.forEach((gain, i) => pcm.set(f.harmonic.map(x => x * gain), (15 + i) * 320))
    if (background) mixBackground(Buffer.from(pcm.buffer))
    for (let i = 0; i < pcm.length; i += 320) f.feed(pcm.subarray(i, i + 320), 1)
    assert.equal(f.voice.getState().speaking, true)
    assert.equal(f.calls.at(-1).joined, '1')
  })
}

test('split onset keeps the conservative two-frame and weak-return boundaries', async () => {
  for (const scenario of ['two-frame', 'weak-return', 'aperiodic-return', 'beep', 'fading beep']) {
    const f = await fixture(false, 'active', null, {
      early: true, prime: false, version: 2, split: true,
    })
    if (scenario === 'two-frame') {
      f.speak(2)
      assert.equal(f.calls[0].profile, 'tonal')
      f.pause(10)
      f.feed(f.harmonic, 4)
    } else {
      f.speak(1, true)
      f.speak(2)
      assert.equal(f.calls[0].profile, 'tonal')
      f.pause(6)
      if (scenario === 'weak-return') f.feed(f.harmonic.map(x => x / 5), 4)
      else if (scenario === 'beep') f.speak(4)
      else if (scenario === 'fading beep') {
        for (const gain of [1, 0.8, 0.6, 0.4]) f.feed(f.tone.map(x => x * gain), 1)
      } else {
        f.feed(noiseFrame(), 4)
      }
    }
    assert.equal(f.voice.getState().speaking, false)
    f.speak(2)
    assert.equal(f.voice.getState().speaking, false)
    f.speak(1)
    assert.equal(f.voice.getState().speaking, true)
    assert.equal(f.calls.at(-1).path, '/skydive/voice/onset')
  }
})

for (const mode of ['disabled', 'legacy', 'second gap', 'scope change', 'mic restart', 'config change']) {
  test('split evidence cannot start recording after ' + mode, async () => {
    const f = await fixture(false, 'active', null, {
      early: true, prime: false, version: mode === 'legacy' ? 1 : 2, split: mode !== 'disabled',
    })
    f.speak(1, true)
    f.speak(2)
    f.pause(5)
    if (mode === 'second gap') {
      f.speak(1)
      f.pause(1)
    } else if (mode === 'mic restart') {
      f.voice.stop()
      await f.voice.start()
      f.pause(24)
    } else if (mode === 'scope change' || mode === 'config change') {
      f.voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceCandidateVersion: 2,
        voiceOnsetScope: mode === 'scope change' ? 'next' : 'active',
        voiceSplitOnsetEnabled: mode !== 'config change' })
    }
    f.feed(f.harmonic, 6)
    assert.equal(f.voice.getState().speaking, false)
    assert.equal(f.voice.flushNow(), false)
    assert.ok(f.calls.every(c => c.path.includes('/candidate') && !c.body))
    f.speak(1)
    assert.equal(f.voice.getState().speaking, true)
    assert.equal(f.calls.at(-1).path, '/skydive/voice/onset')
  })
}

test('a resumed tonal prefix expires and cannot consume the next cooldown or join a new utterance', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2 })
  f.speak(2)
  f.pause(7)
  f.speak(2)
  f.pause(7)
  f.speak(2) // 360 ms
  assert.equal(f.calls.length, 2)
  f.pause(3)
  f.speak(7)
  assert.equal(Number(f.calls[2].at) - Number(f.calls[0].at), 460)
  assert.equal(f.voice.flushNow(), true)
  utterance(f.calls.at(-1), f.calls[3].turn, 15)
})

for (const sign of [1, -1]) {
  test('a partial first frame can only delay actions with matching phase, sign ' + sign, async () => {
    const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2, split: true })
    const partial = new Int16Array(320)
    partial.set(f.tone.slice(0, 32).map(x => sign * x), 288)
    f.feed(partial, 1)
    f.speak(2)
    assert.equal(f.calls[0].profile, sign > 0 ? 'tonal' : null)
    f.pause(5)
    f.feed(f.harmonic, 4)
    assert.equal(f.voice.getState().speaking, false)
    assert.equal(f.voice.flushNow(), false)
    f.feed(f.harmonic, 3)
    assert.equal(f.voice.getState().speaking, true)
  })
}

test('a single tonal frame followed by strong aperiodic sound keeps the shorter window', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2 })
  f.speak(1)
  let seed = 314159
  const noise = new Int16Array(320)
  for (let i = 0; i < 240; i += 3) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    noise.fill((seed >>> 16) / 4 - 8192, i, i + 3)
  }
  f.feed(noise, 1)
  assert.equal(f.calls[0].profile, null)
  f.pause(9)
  assert.equal(f.calls[1].path, '/skydive/voice/candidate/end')
})

test('changing task scope drops buffered speech before a delayed onset', async () => {
  const f = await fixture(false, 'active', null, { early: true, prime: false, version: 2 })
  f.speak(2)
  f.pause(10)
  f.speak(2)
  f.voice.setVoiceSnapshot({ config: { voiceEarlyGuard: true }, voiceOnsetScope: 'next', voiceCandidateVersion: 2 })
  f.speak(7)
  assert.equal(f.voice.flushNow(), true)
  utterance(f.calls.at(-1), f.calls.at(-2).turn, 7)
})

test('restarting the microphone discards a single strong frame from the old capture', async () => {
  const { calls, speak, pause, voice } = await fixture(false, 'same', null, { early: true, prime: false })
  speak(1)
  voice.stop()
  assert.equal((await voice.start()).ok, true)
  pause(24)
  speak(1)
  assert.equal(calls.length, 0)
  speak(1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/skydive/voice/candidate')
})

test('speech onset spans mid-sentence silence and retains original scope until upload', async () => {
  const { calls, pause, speak, voice } = await fixture(true, 'first_run')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/skydive/voice/onset')
  assert.match(calls[0].turn, /^v2_/)
  pause(17)
  speak(8)
  voice.setVoiceSnapshot({ config: { voiceTurnPrefetch: true }, voiceOnsetScope: 'replacement' })
  pause(23)
  assert.equal(calls.length, 1)
  pause(1)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].scope, 'first_run')
  utterance(calls[1], calls[0].turn, phraseFrames + 17 + 8 + 24)
})

for (const fault of ['lost', 'stalled', 'server error', 'malformed JSON', 'missing held', 'wrong type', 'rejected', 'stalled body']) {
  test('retry ' + fault + ' onset once, then sync the same recording without audio', async () => {
    const { calls, pause, expire } = await fixture(false, 'active', () => {
      if (fault === 'lost') throw new Error('transport offline')
      if (fault === 'stalled') return new Promise(() => {})
      if (fault === 'malformed JSON') return { ok: true, json: async () => JSON.parse('<html>') }
      if (fault === 'missing held') return acknowledgement(undefined)
      if (fault === 'wrong type') return acknowledgement('true')
      if (fault === 'rejected') return { ok: true, json: async () => ({ ok: false, held: true }) }
      if (fault === 'stalled body') return { ok: true, json: () => new Promise(() => {}) }
      return { ok: false, status: 503 }
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, fault.startsWith('stalled') ? 1 : 3)
    expire()
    expire()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[1], calls[0])
    assert.equal(calls[2].path, '/skydive/pet/sync')
    assert.deepEqual(JSON.parse(calls[2].body), {
      voiceOnset: { turn: calls[0].turn, scope: 'active', cancel: false },
    })
    pause(24)
    assert.equal(calls.length, 4)
    utterance(calls[3], calls[0].turn, phraseFrames + 24)
  })
}

for (const end of ['ack', 'stop', 'upload', 'scope change']) {
  test('no backup after a stalled first attempt and ' + end, async () => {
    const response = Promise.withResolvers()
    const { calls, voice, expire } = await fixture(false, 'active', n =>
      n === 1 ? response.promise : new Promise(() => {}))
    expire()
    assert.equal(calls.length, 2)
    if (end === 'stop') voice.stop()
    if (end === 'upload') voice.flushNow()
    if (end === 'scope change') voice.setVoiceSnapshot({ voiceOnsetScope: 'next' })
    if (end === 'ack') response.resolve(acknowledgement(false))
    else response.reject(new Error('late failure'))
    await new Promise(resolve => setImmediate(resolve))
    expire()
    assert.equal(calls.filter(c => c.path.endsWith('/sync')).length, 0)
  })
}

test('late failure cannot advance the second deadline and stop cancels the backup once', async () => {
  const response = Promise.withResolvers()
  const { calls, voice, expire } = await fixture(false, 'active', n =>
    n === 1 ? response.promise : new Promise(() => {}))
  expire()
  response.reject(new Error('timeout'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  expire()
  voice.stop()
  voice.stop()
  const syncs = calls.filter(c => c.path.endsWith('/sync'))
  assert.deepEqual(syncs.map(c => JSON.parse(c.body).voiceOnset), [false, true].map(cancel =>
    ({ turn: calls[0].turn, scope: 'active', cancel })))
})

for (const end of ['ack', 'stop', 'upload', 'scope change']) {
  test('no late onset retry after ' + end, async () => {
    const response = Promise.withResolvers()
    const { calls, voice, expire } = await fixture(false, 'active', () => response.promise)
    if (end === 'stop') voice.stop()
    if (end === 'upload') voice.flushNow()
    if (end === 'scope change') voice.setVoiceSnapshot({ voiceOnsetScope: 'next' })
    if (end === 'ack') response.resolve(acknowledgement(true))
    else response.reject(new Error('delayed failure'))
    await new Promise(resolve => setImmediate(resolve))
    expire()
    assert.equal(calls.filter(c => c.path.endsWith('/onset') && !c.cancel).length, 1)
  })
}

for (const end of ['stop', 'upload', 'scope change']) {
  test('unconfirmed recording warning expires on ' + end, async () => {
    const { voice, expire } = await fixture(false, 'active', () => acknowledgement(false))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(voice.getState().unconfirmedScope, '')
    expire(240)
    assert.equal(voice.getState().unconfirmedScope, 'active')
    if (end === 'stop') voice.stop()
    if (end === 'upload') voice.flushNow()
    if (end === 'scope change') voice.setVoiceSnapshot({ voiceOnsetScope: 'replacement' })
    assert.equal(voice.getState().unconfirmedScope, '')
  })
}

test('stale status cannot cancel an onset retry or move the current scope backwards', async () => {
  const { calls, voice, expire, pause } = await fixture(false, 'active', () => new Promise(() => {}))
  const current = { snapshotSeq: 1001, voiceOnsetScope: 'active' }
  voice.setVoiceSnapshot(current)
  assert.equal(voice.setVoiceSnapshot({ snapshotSeq: 1000, voiceOnsetScope: '' }), current)
  expire()
  assert.deepEqual(calls[1], calls[0])
  pause(24)
  assert.equal(calls.length, 3)
  utterance(calls[2], calls[0].turn, phraseFrames + 24)
})

test('stopping during speech cancels only the current recording', async () => {
  const { calls, voice } = await fixture(false, 'active')
  voice.stop()
  voice.stop()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].path, '/skydive/voice/onset')
  assert.equal(calls[1].turn, calls[0].turn)
  assert.equal(calls[1].cancel, '1')
})

test('press requests a pause with metadata only and reuses its turn for speech', async () => {
  const f = await fixture(false, 'active', null, { prime: false, press: true })
  assert.equal(f.voice.pressScope(), 'active')
  assert.equal(f.voice.pressToSteer(), true)
  const turn = f.voice.getState().pressTurn
  assert.match(turn, /^v2_\d{13}_press-/)
  assert.deepEqual(f.calls.map(c => c.path), ['/skydive/voice/onset'])
  assert.equal(f.voice.pressToSteer(), false)
  assert.equal(f.voice.pressScope(), '')

  f.speak(12)
  assert.equal(f.voice.getState().speaking, true)
  assert.equal(f.voice.getState().pressTurn, '')
  assert.equal(f.calls.length, 1)
  assert.equal(f.voice.flushNow(), true)
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].path, '/skydive/voice/utterance')
  assert.equal(f.calls[1].turn, turn)
  assert.equal(f.calls[1].joined, undefined)
  utterance(f.calls[1], turn, phraseFrames)
})

test('press survives split speech and marks only the joined WAV', async () => {
  const f = await fixture(false, 'active', null, {
    early: true, prime: false, version: 2, split: true, press: true,
  })
  assert.equal(f.voice.pressToSteer(), true)
  const turn = f.voice.getState().pressTurn
  f.speak(1, true)
  f.speak(2)
  f.pause(12)
  f.feed(f.harmonic, 4)
  assert.equal(f.voice.getState().speaking, true)
  assert.equal(f.voice.getState().pressTurn, '')
  assert.equal(f.voice.flushNow(), true)
  const uploads = f.calls.filter(c => c.path === '/skydive/voice/utterance')
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].turn, turn)
  assert.equal(uploads[0].joined, '1')
  utterance(uploads[0], turn, 19)
})

test('press timeout cancels its turn and reports that the task needs checking', async () => {
  const f = await fixture(false, 'active', null, { prime: false, press: true })
  assert.equal(f.voice.pressToSteer(), true)
  const turn = f.voice.getState().pressTurn
  f.expire(4000)
  assert.equal(f.voice.getState().pressTurn, '')
  assert.equal(f.voice.getState().pressExpiredScope, 'active')
  assert.equal(f.voice.pressScope(), '')
  const cancels = f.calls.filter(c => c.path === '/skydive/voice/onset' && c.cancel)
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0].turn, turn)
  assert.equal(f.voice.pressToSteer(), false)
})

test('a matching server snapshot clears the delayed pause warning', async () => {
  const f = await fixture(false, 'active', () => acknowledgement(false), { prime: false, press: true })
  assert.equal(f.voice.pressToSteer(), true)
  const turn = f.voice.getState().pressTurn
  await new Promise(resolve => setImmediate(resolve))
  f.expire(240)
  assert.equal(f.voice.getState().unconfirmedScope, 'active')
  f.voice.setVoiceSnapshot({
    voiceOnsetScope: 'active', voicePressEnabled: true, voicePressTurn: turn,
  })
  assert.equal(f.voice.getState().unconfirmedScope, '')
  assert.equal(f.voice.getState().pressTurn, turn)
})

test('a task-scope change cancels the old press without carrying it forward', async () => {
  const f = await fixture(false, 'active', null, { prime: false, press: true })
  assert.equal(f.voice.pressToSteer(), true)
  const turn = f.voice.getState().pressTurn
  f.voice.setVoiceSnapshot({ voiceOnsetScope: 'next', voicePressEnabled: true })
  assert.equal(f.voice.getState().pressTurn, '')
  assert.equal(f.voice.pressScope(), 'next')
  const cancels = f.calls.filter(c => c.path === '/skydive/voice/onset' && c.cancel)
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0].turn, turn)
  assert.equal(cancels[0].scope, 'active')
})

test('press stays unavailable unless the server enables it for this listening task', async () => {
  const disabled = await fixture(false, 'active', null, { prime: false })
  assert.equal(disabled.voice.pressScope(), '')
  assert.equal(disabled.voice.pressToSteer(), false)
  assert.equal(disabled.calls.length, 0)
  disabled.voice.setVoiceSnapshot({ voiceOnsetScope: 'active', voicePressEnabled: true, pendingApproval: true })
  assert.equal(disabled.voice.pressScope(), '')
  assert.equal(disabled.voice.pressToSteer(), false)
  assert.equal(disabled.calls.length, 0)
})

test('default VAD warms at onset and posts a plain WAV after 24 silent frames', async () => {
  const { calls, pause } = await fixture(false)
  assert.equal(calls.length, 1)
  warmup(calls[0], null, null)
  pause(23)
  assert.equal(calls.length, 1)
  pause(1)
  assert.equal(calls.length, 2)
  utterance(calls[1], null, phraseFrames + 24)
})

test('tail prefetch keeps the full hangover and binds the WAV to the 15th silent frame', async () => {
  const { calls, pause } = await fixture(true)
  pause(14)
  assert.equal(calls.length, 0)
  pause(1)
  assert.equal(calls.length, 1)
  const turn = warmup(calls[0], 'tail')
  pause(8)
  assert.equal(calls.length, 1)
  pause(1)
  assert.equal(calls.length, 2)
  utterance(calls[1], turn, phraseFrames + 24)
})

test('resumed speech cancels the first tail, binds a different turn and submits both clauses once', async () => {
  const { calls, pause, speak } = await fixture(true)
  pause(17)
  const first = warmup(calls[0], 'tail')
  speak(8)
  assert.equal(calls.length, 2)
  warmup(calls[1], 'cancel', first)
  pause(15)
  const second = warmup(calls[2], 'tail')
  assert.notEqual(first, second)
  pause(9)
  assert.equal(calls.length, 4)
  utterance(calls[3], second, phraseFrames + 17 + 8 + 24)
})

test('stopping the microphone cancels the tail once and discards the pending WAV', async () => {
  const { calls, pause, voice } = await fixture(true)
  pause(15)
  const turn = warmup(calls[0], 'tail')
  voice.stop()
  voice.stop()
  assert.equal(voice.getState().listening, false)
  assert.equal(voice.flushNow(), false)
  assert.equal(calls.length, 2)
  warmup(calls[1], 'cancel', turn)
})

for (const frames of [6, 15]) {
  test('manual flush after ' + frames + ' silent frames submits one WAV with any available tail', async () => {
    const { calls, pause, voice } = await fixture(true)
    pause(frames)
    const turn = frames === 15 ? warmup(calls[0], 'tail') : null
    assert.equal(voice.flushNow(), true)
    assert.equal(voice.flushNow(), false)
    voice.stop()
    assert.equal(calls.length, turn ? 2 : 1)
    utterance(calls.at(-1), turn, phraseFrames + frames)
  })
}
