// Windows + pwsh, Microsoft Huihui Desktop and zh-CN System.Speech required.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { fixture } from './voice-micro-turn.mjs'
import { postVoice } from './voice-upload-fixture.mjs'

const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
const voiceSource = client.slice(client.indexOf('function encodePcm16Wav('), client.indexOf('const STATUS_META ='))
  .replace('function process20msFrame(frame)', 'globalThis.feed = process20msFrame; function process20msFrame(frame)')

// Simulated 20 ms frames use the real client VAD, pre-roll and encoder.
async function endpoint(pcm) {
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
      if (path.endsWith('/utterance')) uploads.push(Buffer.from(options.body))
      return { json: async () => ({ ok: true, intent: 'ignore' }) }
    },
  }
  const voice = vm.runInNewContext(voiceSource + '\nvoiceController', sandbox)
  assert.equal((await voice.start()).ok, true)
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)
  for (let i = -24 * 320; i < samples.length + 32 * 320; i += 320) {
    const frame = new Int16Array(320)
    if (i >= 0) frame.set(samples.subarray(i, i + 320))
    sandbox.feed(frame)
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
  const wav = await endpoint(pcm)
  const f = fixture({ enabled: true })
  f.engine.updateConfig({ voiceInputHold: true, voiceFastDirection: true, voiceFastStop: true })
  f.engine.voiceInterpretImpl = async () => JSON.stringify({ intent: 'ignore' })
  try {
    const run = await f.engine.start('选择右边')
    await f.ready
    const start = performance.now()
    let heard, asrEnd
    const { body } = await postVoice(f.engine, async ({ audio }) => {
      assert.equal(f.engine.getSnapshot().voiceInputPending, true)
      f.tail.resolve('k enter\ndone stale\n')
      heard = await speech({ wav: audio.toString('base64') })
      asrEnd = performance.now()
      return heard.text
    }, wav)
    const result = await run.promise
    const keys = f.actions.map(a => a.combo)
    const expectedIntent = !expectedKey ? 'stop' : phrase.startsWith('改到') ? 'steer' : 'soft_ignored'
    return { phrase, heard: heard?.text, confidence: heard?.confidence, intent: body.intent, status: result.status, keys,
      pcmMs: pcm.length / 32, uploadMs: (wav.length - 44) / 32, asrMs: body.stt?.sttMs,
      requestToActionMs: keys.length ? +(f.actions[0].ts - start).toFixed(1) : null,
      passed: heard?.text === phrase && body.intent === expectedIntent &&
        (expectedKey ? result.status === 'completed' && keys.length === 1 && keys[0] === expectedKey &&
          f.actions[0].ts >= asrEnd && f.actions[0].expectedFrameGen === 2 : result.status === 'stopped' && !keys.length) }
  } finally {
    f.tail.resolve('')
    await f.engine.dispose()
  }
}

try {
  const rows = []
  for (const [phrase, key] of Object.entries({ 改到右边: 'right', 改到左边: 'left', 改到上边: 'up', 改到下边: 'down',
    停止操作: null, 停止任务: null, 你好: 'right', 嗯嗯: 'right' })) rows.push(await trial(phrase, key))
  console.log(JSON.stringify({
    scope: 'Huihui synthetic speech, client VAD in virtual time, upload handler, Windows offline ASR with eight fixed choices. Mock actions and model. No microphone. Times exclude synthesis and VAD.',
    rows,
  }, null, 2))
  assert.ok(rows.every(row => row.passed))
} finally {
  child.stdin.end()
}
