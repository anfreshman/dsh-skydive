// Windows + pwsh, Microsoft Huihui Desktop and zh-CN System.Speech required.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { fixture } from './voice-micro-turn.mjs'
import { voiceServer } from './voice-upload-fixture.mjs'
import { setTimeout as delay } from 'node:timers/promises'

const early = process.argv.includes('--onset')

const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
const voiceSource = client.slice(client.indexOf('function encodePcm16Wav('), client.indexOf('const STATUS_META ='))
  .replace('function process20msFrame(frame)', 'globalThis.feed = process20msFrame; function process20msFrame(frame)')

// Simulated 20 ms frames use the real client VAD, pre-roll and encoder.
async function endpoint(pcm, snapshot, onStart) {
  const uploads = []
  const node = { connect() {}, disconnect() {} }
  const sandbox = {
    API: '/skydive',
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    window: { AudioContext: class {
      createMediaStreamSource() { return node }
      createScriptProcessor() { return node }
      close() {}
    } },
    async fetch(path, options) {
      if (path.includes('/voice/onset?')) onStart(path)
      if (path.includes('/voice/utterance')) uploads.push({ wav: Buffer.from(options.body), path })
      return { json: async () => ({ ok: true, intent: 'ignore' }) }
    },
  }
  const voice = vm.runInNewContext(voiceSource + '\nvoiceController', sandbox)
  voice.setVoiceSnapshot(snapshot)
  assert.equal((await voice.start()).ok, true)
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)
  const start = performance.now()
  for (let i = -24 * 320; i < samples.length + 32 * 320; i += 320) {
    if (early && i >= 0) await delay(Math.max(0, start + (i / 320 + 1) * 20 - performance.now()))
    const frame = new Int16Array(320)
    if (i >= 0) frame.set(samples.subarray(i, i + 320))
    sandbox.feed(frame)
    if (early && uploads.length) break
  }
  voice.stop()
  assert.equal(uploads.length, 1, 'Expected a single client VAD segment')
  return uploads[0]
}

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
  f.engine.updateConfig({ voiceInputHold: true, voiceFastDirection: true, voiceFastStop: true, voiceOnsetHold: early })
  f.engine.voiceInterpretImpl = async () => JSON.stringify({ intent: 'ignore' })
  let heard, asrEnd, onset, onsetStart, oldReply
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
    })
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
    rows,
  }, null, 2))
  assert.ok(rows.every(row => row.passed))
} finally {
  child.stdin.end()
}
