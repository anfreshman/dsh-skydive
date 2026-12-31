// Windows + pwsh, Microsoft Huihui Desktop and zh-CN System.Speech required.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { endpoint } from './voice-vad-fixture.mjs'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { setTimeout as delay } from 'node:timers/promises'

const candidateGuard = process.argv.includes('--candidate')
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

async function trial(phrase, expectedKey) {
  const pcm = Buffer.from((await speech({ phrase })).pcm, 'base64')
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceInputHold: true, voiceFastDirection: true, voiceFastStop: true,
    voiceOnsetHold: early, voiceEarlyGuard: candidateGuard })
  f.engine.voiceInterpretImpl = async () => JSON.stringify({ intent: 'ignore' })
  let heard, asrEnd, onset, onsetStart, oldReply
  const candidates = []
  const server = voiceServer(f.engine, async ({ audio }) => {
    assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    if (!early) f.tail.resolve('k enter\ndone stale\n')
    heard = await speech({ wav: audio.toString('base64') })
    asrEnd = performance.now()
    return heard.text
  })
  try {
    const run = await f.engine.start('选择右边')
    await f.ready
    const playbackStart = performance.now()
    const { wav, path } = await endpoint(pcm, f.engine.getSnapshot(), url => {
      onsetStart = performance.now()
      onset = server.post(url)
      oldReply = delay(50).then(() => f.tail.resolve('k enter\ndone stale\n'))
      return onset
    }, early, { onCandidateEnd: url => server.post(url, Buffer.alloc(0)),
      onCandidateResume: url => server.post(url, Buffer.alloc(0)), onCandidate(url) {
      const time = performance.now()
      const response = server.post(url, Buffer.alloc(0))
      candidates.push({ time, response })
      return response
    } })
    if (!candidateGuard) assert.equal(candidates.length, 0)
    const notices = await Promise.all(candidates.map(async ({ time, response }) => ({
      candidateMs: +(time - playbackStart).toFixed(1), leadMs: +(onsetStart - time).toFixed(1),
      deferred: (await response).body.deferred,
    })))
    if (early) {
      assert.equal((await onset).body.held, true)
      await oldReply
      await f.tailFinished
      assert.deepEqual(f.actions, [])
      assert.equal(f.engine.getSnapshot().voiceInputPending, true)
    }
    const start = performance.now()
    const { body } = await server.post(path, wav)
    const result = await run.promise
    const keys = f.actions.map(a => a.combo)
    const expectedIntent = !expectedKey ? 'stop' : phrase.startsWith('改到') ? 'steer' : 'soft_ignored'
    return { phrase, heard: heard?.text, confidence: heard?.confidence, intent: body.intent, status: result.status, keys,
      pcmMs: pcm.length / 32, uploadMs: (wav.length - 44) / 32, asrMs: body.stt?.sttMs,
      ...(candidateGuard && { notices }),
      ...(early && { onsetMs: +(onsetStart - playbackStart).toFixed(1),
        onsetToUploadMs: +(start - onsetStart).toFixed(1),
        oldReplyBeforeUploadMs: +(start - await f.tailFinished).toFixed(1),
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
    停止操作: null, 停止任务: null, 你好: 'right', 嗯嗯: 'right' })) rows.push(await trial(phrase, key))
  console.log(JSON.stringify({
    scope: early
      ? 'Huihui synthetic speech paced at 20 ms/frame, actual VAD, in-process onset and WAV handlers, Windows ASR with eight fixed choices. Mock actions and model. No microphone. Times from PCM start exclude synthesis.'
      : 'Huihui synthetic speech, client VAD in virtual time, upload handler, Windows offline ASR with eight fixed choices. Mock actions and model. No microphone. Times exclude synthesis and VAD.',
    ...(candidateGuard && { timing: 'Candidate lead relative to ordinary onset. Old model reply scheduled 50 ms after ordinary onset, not a test of earlier replies.' }),
    rows,
  }, null, 2))
  assert.ok(rows.every(row => row.passed))
} finally {
  child.stdin.end()
}
