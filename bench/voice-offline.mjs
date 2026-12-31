// Windows + pwsh, Microsoft Huihui Desktop and zh-CN System.Speech required.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { endpoint } from './voice-vad-fixture.mjs'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { setTimeout as delay } from 'node:timers/promises'

const interrupted = process.argv.includes('--interrupted')
const dictation = process.argv.includes('--dictation')
const gapMs = process.argv.includes('--gap-240') ? 240 : 200
const noticeDelayMs = interrupted && process.argv.includes('--delayed') ? 40 : 0
const candidateGuard = interrupted || process.argv.includes('--candidate')
const early = candidateGuard || process.argv.includes('--onset')

const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./voice-offline.ps1', import.meta.url))],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
let pending, line = ''
child.stdout.setEncoding('utf8')
child.stdout.on('data', chunk => {
  line += chunk
  if (line.endsWith('\n')) {
    pending.resolve(line)
    line = ''
  }
})
child.on('error', error => pending?.reject(error))
child.on('exit', code => pending?.reject(new Error('Speech helper exited ' + code)))
async function speech(request) {
  pending = Promise.withResolvers()
  const timer = setTimeout(() => pending.reject(new Error('Speech helper timed out')), 10000)
  try {
    child.stdin.write(JSON.stringify(request) + '\n')
    return JSON.parse(await pending.promise)
  } finally {
    clearTimeout(timer)
    pending = null
  }
}

// Diagnostic replay only. Find a single internal 160–240 ms stretch of
// digital silence in the onset without using the insertion point or phrase.
// This intentionally cannot repair ordinary noisy microphone recordings.
function replayWithoutDropout(wav) {
  const frame = 640
  const zero = Buffer.alloc(frame)
  const runs = []
  let start = null
  for (let i = 44; i + frame <= wav.length; i += frame) {
    if (wav.subarray(i, i + frame).equals(zero)) {
      start ??= i
    } else if (start !== null) {
      if (start > 44 && i - start >= 8 * frame) runs.push([start, i])
      start = null
    }
  }
  if (runs.length !== 1) return null
  const [[a, b]] = runs
  if (a < 44 + 2 * frame || a > 44 + 6 * frame || b - a > 12 * frame || b + 4 * frame > wav.length) return null
  const copy = Buffer.concat([wav.subarray(0, a), wav.subarray(b)])
  copy.writeUInt32LE(copy.length - 8, 4)
  copy.writeUInt32LE(copy.length - 44, 40)
  return copy
}

async function trial(phrase, expectedKey, source, version, split = false) {
  const expectedIntent = !expectedKey ? 'stop' : phrase.startsWith('改到') ? 'steer' : 'soft_ignored'
  let pcm = source
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceInputHold: true, voiceFastDirection: true, voiceFastStop: true,
    voiceOnsetHold: early, voiceEarlyGuard: candidateGuard, voiceSplitOnset: split })
  f.engine.voiceInterpretImpl = async () => JSON.stringify({ intent: 'ignore' })
  let heard, asrEnd, onset, onsetStart, oldReply, replyTime, cut
  const candidates = []
  const deliveries = []
  async function notify(url) {
    const sent = performance.now()
    if (noticeDelayMs) await delay(noticeDelayMs)
    const delivered = performance.now()
    const response = await server.post(url, Buffer.alloc(0))
    deliveries.push({ event: new URL(url, 'http://fixture.invalid').pathname.split('/').at(-1),
      latencyMs: +(delivered - sent).toFixed(1),
      accepted: response.body.deferred ?? response.body.extended ?? response.body.released ?? response.body.held })
    return response
  }
  const server = voiceServer(f.engine, async ({ audio }) => {
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    if (!early) f.tail.resolve('k enter\ndone stale\n')
    heard = await speech({ wav: audio.toString('base64'), dictation })
    asrEnd = performance.now()
    return heard.text
  })
  try {
    const run = await f.engine.start('选择右边')
    await f.ready
    const snapshot = f.engine.getSnapshot()
    if (interrupted) {
      snapshot.voiceCandidateVersion = version
      // Locate the candidate on the original waveform. Insert the same
      // gap immediately after that frame in all three arms.
      await endpoint(source, snapshot, async () => ({ status: 200, body: { ok: true, held: true } }),
        false, { onCandidate(url, frameEnd) { cut ??= frameEnd * 2 } })
      assert.ok(cut >= 1280 && cut < source.length)
      pcm = Buffer.concat([source.subarray(0, cut), Buffer.alloc(gapMs * 32), source.subarray(cut)])
    }
    const playbackStart = performance.now()
    const upload = await endpoint(pcm, snapshot, url => {
      onsetStart = performance.now()
      onset = notify(url)
      if (!interrupted) oldReply = delay(50).then(() => f.tail.resolve('k enter\ndone stale\n'))
      return onset
    }, early, { allowMiss: interrupted, onCandidateEnd: notify,
      onCandidateResume: notify, onCandidate(url) {
      const time = performance.now()
      const response = notify(url)
      const profile = new URL(url, 'http://fixture.invalid').searchParams.get('profile')
      candidates.push({ time, response, profile })
      if (interrupted && !oldReply) oldReply = delay(70).then(() => {
        replyTime = performance.now()
        f.calls[0].onTextDelta('k enter\n')
      })
      return response
    } })
    if (!candidateGuard) assert.equal(candidates.length, 0)
    const notices = await Promise.all(candidates.map(async ({ time, response, profile }) => ({
      profile,
      candidateMs: +(time - playbackStart).toFixed(1), leadMs: +(onsetStart - time).toFixed(1),
      deferred: (await response).body.deferred,
    })))
    if (!upload) {
      await oldReply
      const keys = f.actions.map(a => a.combo)
      await f.engine.stop()
      return { phrase, version, split, expectedIntent, cutMs: cut / 32, notices, deliveries, keys, stale: keys.includes('enter'),
        missedOnset: !onset, prefixRetained: false, passed: false }
    }
    const { wav, path } = upload
    const joined = new URL(path, 'http://fixture.invalid').searchParams.get('joined') === '1'
    if (joined) assert.ok(split)
    if (early) {
      assert.equal((await onset).body.held, true)
      await oldReply
      if (interrupted) {
        assert.ok(replyTime < onsetStart)
        f.tail.resolve('done stale\n')
      }
      await f.tailFinished
      if (!interrupted) assert.deepEqual(f.actions, [])
      assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    }
    const start = performance.now()
    const { body } = await server.post(path, wav)
    assert.equal(body.ok, true, body.error)
    assert.ok(heard && Object.hasOwn(heard, 'text'), 'Missing recognition response')
    const result = await run.promise
    const keys = f.actions.map(a => a.combo)
    // Score the identical upload after the task. The reference recognizer
    // never contributes words or extra latency to the action path.
    const reference = dictation ? await speech({ wav: wav.toString('base64') }) : null
    const copy = dictation && interrupted ? replayWithoutDropout(wav) : null
    const replay = copy ? await speech({ wav: copy.toString('base64'), dictation: true }) : null
    return { phrase, heard: heard?.text, confidence: heard?.confidence, intent: body.intent, status: result.status, keys,
      ...(dictation && { fixedHeard: reference.text, expectedIntent }),
      ...(copy && { removedMs: (wav.length - copy.length) / 32, replayHeard: replay.text }),
      pcmMs: pcm.length / 32, uploadMs: (wav.length - 44) / 32, asrMs: body.stt?.sttMs,
      ...(candidateGuard && { notices }),
      ...(interrupted && { version, split, joined, deliveries, cutMs: cut / 32,
        pausedUnclear: result.status === 'paused_takeover' && result.preemptReason === 'voice_input_failed',
        prefixRetained: wav.subarray(44).includes(pcm.subarray(cut - 1280, cut + gapMs * 32 + 4 * 640)),
        stale: keys.includes('enter'), replyMs: +(replyTime - playbackStart).toFixed(1) }),
      ...(early && { onsetMs: +(onsetStart - playbackStart).toFixed(1),
        onsetToUploadMs: +(start - onsetStart).toFixed(1),
        oldReplyBeforeUploadMs: +(start - (replyTime ?? await f.tailFinished)).toFixed(1),
        pcmToFirstActionMs: keys.length ? +(f.actions[0].ts - playbackStart).toFixed(1) : null }),
      requestToActionMs: keys.length ? +(f.actions[0].ts - start).toFixed(1) : null,
      passed: heard?.text === phrase && body.intent === expectedIntent &&
        (expectedKey ? result.status === 'completed' && keys.length === 1 && keys[0] === expectedKey &&
          f.actions[0].ts >= asrEnd && f.actions[0].expectedFrameGen === 2 : result.status === 'stopped' && !keys.length) }
  } finally {
    server.dispose()
    f.tail.resolve('')
    await f.engine.dispose()
  }
}

try {
  const rows = []
  for (const [phrase, key] of Object.entries({ 改到右边: 'right', 改到左边: 'left', 改到上边: 'up', 改到下边: 'down',
    停止操作: null, 停止任务: null, 你好: 'right', 嗯嗯: 'right' })) {
    const source = Buffer.from((await speech({ phrase })).pcm, 'base64')
    for (const [version, split] of interrupted ? [[1, false], [2, false], [2, true]] : [[]]) {
      rows.push(await trial(phrase, key, source, version, split))
    }
  }
  const grammar = dictation ? 'unrestricted zh-CN dictation' : 'eight fixed choices'
  console.log(JSON.stringify({
    scope: early
      ? 'Huihui synthetic speech paced at 20 ms/frame, actual VAD, in-process onset and WAV handlers, Windows ASR with ' + grammar + '. Mock actions and model. No microphone. Times from PCM start exclude synthesis.'
      : 'Huihui synthetic speech, client VAD in virtual time, upload handler, Windows offline ASR with ' + grammar + '. Mock actions and model. No microphone. Times exclude synthesis and VAD.',
    ...(dictation && { reference: 'Fixed grammar replays the same WAV after the task, for transcription comparison only. Unmatched intents use a scripted ignore response.' }),
    ...(dictation && interrupted && { replay: 'Where detected, remove one all-zero onset dropout on a copy for post-task dictation only. No replay result controls an action.' }),
    ...(interrupted && { noticeDelayMs, gapMs }),
    ...(candidateGuard && { timing: interrupted
      ? gapMs + ' ms silence spliced after the first candidate. Stale Enter scheduled 70 ms after candidate, stream remains open. Compare v1, v2 and v2 with split onset on identical PCM. Includes misses.'
      : 'Candidate lead relative to ordinary onset. Old model reply scheduled 50 ms after ordinary onset, not a test of earlier replies.' }),
    rows,
  }, null, 2))
  if (!interrupted && !dictation) assert.ok(rows.every(row => row.passed))
} finally {
  child.stdin.end()
}
