import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { SkydiveEngine } from '../lib/engine.js'
import { registerHttp } from '../lib/http.js'
import { isExactVoiceStop } from '../lib/voice.js'

const deferred = () => {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function fixture({ fast = true, approve = false, voiceInterpretImpl, ctx = {} } = {}) {
  const turns = []
  const actions = []
  const gate = deferred()
  const open = deferred()
  const native = Object.assign(new EventEmitter(), {
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    async capture() {
      return {
        ok: true, hash: 'current', frameGen: 1, captureTs: Date.now(),
        jpegBase64: Buffer.from('frame').toString('base64'), foreground: { process: 'fake' }, elements: [],
      }
    },
    async act(action) { actions.push(action); return { ok: true } },
  })
  let interpretations = 0
  const engine = new SkydiveEngine(ctx, {
    native,
    config: { voiceFastStop: fast, prewarmOnLoad: false, showOverlayHud: false, verifyBeforeDone: false },
    async voiceInterpretImpl(args) {
      interpretations++
      return voiceInterpretImpl?.(args) ?? JSON.stringify({ intent: 'ignore' })
    },
    async streamImpl({ turns: messages, onTextDelta, signal }) {
      turns.push(messages[0].text)
      open.resolve()
      if (approve) onTextDelta('confirm Permanently delete the file\n')
      await Promise.race([gate.promise, new Promise(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', resolve, { once: true })
      })])
      // A late provider chunk has arrived after the stop.
      onTextDelta('c 300 300\nt stale\ndone stale\n')
      return { text: '', totalMs: 0 }
    },
  })
  return { actions, engine, native, open, turns, get interpretations() { return interpretations } }
}

function afterNextState(engine, status) {
  return new Promise(resolve => {
    function onEvent(event) {
      if (event.type !== 'state' || engine.state.status !== status) return
      engine.off('event', onEvent)
      resolve()
    }
    engine.on('event', onEvent)
  })
}

test('exact stop matches a standalone finalized command only', () => {
  for (const text of ['停止操作。', '停止任务！', ' STOP  SKYDIVE! ', '<|zh|>停止操作', 'stop the task.']) {
    assert.equal(isExactVoiceStop(text), true, text)
  }
  for (const text of ['不要停止操作', '请停止任务后开始新的', '停止操作？', '“停止操作”', 'stop', 'press stop skydive', 'stop skydive, then continue', 'stop skydive?']) {
    assert.equal(isExactVoiceStop(text), false, text)
  }
})

test('explicit voice stop aborts the model before its late actions without a semantic request', async () => {
  const f = fixture()
  try {
    const run = await f.engine.start('Test the app')
    await f.open.promise
    const result = await f.engine.handleVoiceText('停止操作。', { provider: 'sensevoice-local' })
    assert.equal(result.intent, 'stop')
    assert.equal(result.routeMode, 'exact_voice_stop')
    assert.equal(result.snapshot.status, 'stopped')
    await run.promise
    assert.equal(f.interpretations, 0)
    assert.deepEqual(f.actions, [])
  } finally { await f.engine.dispose() }
})

test('stop while awaiting approval aborts the pending action', { timeout: 3000 }, async () => {
  const f = fixture({ approve: true })
  try {
    const waiting = afterNextState(f.engine, 'awaiting_approval')
    const run = await f.engine.start('Test approval')
    await waiting
    const result = await f.engine.handleVoiceText('stop skydive', { provider: 'sensevoice-local' })
    assert.equal(result.intent, 'stop')
    assert.equal(result.snapshot.status, 'stopped')
    assert.equal(result.snapshot.pendingApproval, null)
    assert.equal(f.engine.resolveApproval('approve').ok, false)
    await run.promise
    assert.equal(f.interpretations, 0)
    assert.deepEqual(f.actions, [])
  } finally { await f.engine.dispose() }
})

test('self-echo and non-command sentences keep their existing routes', async () => {
  const f = fixture()
  try {
    await f.engine.start('Test the app')
    await f.open.promise
    f.engine.recordSpokenReply('停止任务。')
    const echoed = await f.engine.handleVoiceText('停止任务。', { provider: 'sensevoice-local' })
    assert.equal(echoed.intent, 'self_echo')
    assert.equal(f.engine.state.status, 'running')
    const negated = await f.engine.handleVoiceText('不要停止操作', { provider: 'sensevoice-local' })
    assert.equal(negated.intent, 'soft_ignored')
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.interpretations, 1)
  } finally { await f.engine.dispose() }
})

test('fast stop is opt-in and the earlier semantic stop still works', async () => {
  const f = fixture({ fast: false, voiceInterpretImpl: async () => JSON.stringify({ intent: 'stop' }) })
  try {
    await f.engine.start('Test the app')
    await f.open.promise
    const result = await f.engine.handleVoiceText('停止操作。', { provider: 'sensevoice-local' })
    assert.equal(result.intent, 'stop')
    assert.equal(result.routeMode, 'llm_semantic')
    assert.equal(result.snapshot.status, 'stopped')
    assert.equal(f.interpretations, 1)
  } finally { await f.engine.dispose() }
})

test('delayed semantic stop cannot reach a resumed run after user takeover', async () => {
  const interpretStarted = deferred()
  const interpreted = deferred()
  const f = fixture({ voiceInterpretImpl: async () => {
    interpretStarted.resolve()
    return interpreted.promise
  } })
  try {
    const original = await f.engine.start('Test original operation')
    await f.open.promise
    const voice = f.engine.handleVoiceText('这件事就算了吧')
    await interpretStarted.promise
    f.native.emit('preempt', { reason: 'physical_mouse_takeover' })
    await original.promise
    const resumed = await f.engine.resume('Continue after takeover')
    assert.equal(resumed.runId, original.runId)
    interpreted.resolve(JSON.stringify({ intent: 'stop' }))
    const result = await voice
    assert.equal(result.intent, 'stale_voice')
    assert.equal(f.engine.state.status, 'running')
  } finally { await f.engine.dispose() }
})

test('utterance route binds exact stops before ASR and discards one aimed at a replaced run', async () => {
  const asrStarted = deferred()
  const transcript = deferred()
  const ctx = {
    webServer: { register: () => () => {} },
    speechToText: {
      snapshot: () => ({ providers: [{ id: 'sensevoice-local', phase: 'ready' }] }),
      listProviders: () => [{ id: 'sensevoice-local' }],
      resolve: req => req,
      transcribe: async () => {
        asrStarted.resolve()
        return transcript.promise
      },
    },
  }
  const f = fixture({ ctx })
  const http = registerHttp(ctx, { engine: f.engine })
  try {
    const prior = await f.engine.start('Test original operation')
    await f.open.promise
    const request = Object.assign(Readable.from([Buffer.alloc(100)]), {
      method: 'POST', url: '/skydive/voice/utterance', headers: { 'content-type': 'audio/wav' },
    })
    let body
    const handled = http.handle(request, {
      writeHead(status) { assert.equal(status, 200) },
      end(text) { body = JSON.parse(text) },
    })
    await asrStarted.promise
    await f.engine.stop()
    await prior.promise
    await f.engine.start('Test replacement operation')
    transcript.resolve('停止操作')
    await handled
    assert.equal(body.intent, 'stale_voice')
    assert.equal(body.snapshot.goal, 'Test replacement operation')
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.interpretations, 0)
    assert.deepEqual(f.actions, [])
  } finally {
    http.dispose()
    await f.engine.dispose()
  }
})
