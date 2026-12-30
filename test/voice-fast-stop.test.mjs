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

function fixture({ fast = true, approve = false, voiceInterpretImpl, planLlmImpl, ctx = {} } = {}) {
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
    planLlmImpl,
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

function delayedInterpretation() {
  const started = deferred()
  const result = deferred()
  return {
    started: started.promise,
    interpretation: () => { started.resolve(); return result.promise },
    finish: decision => result.resolve(JSON.stringify(decision)),
  }
}

function delayedUtterance() {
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
  return {
    ...f,
    get interpretations() { return f.interpretations },
    started: asrStarted.promise,
    transcribe: transcript.resolve,
    async utterance(url = '/skydive/voice/utterance') {
      const request = Object.assign(Readable.from([Buffer.alloc(100)]), {
        method: 'POST', url, headers: { 'content-type': 'audio/wav' },
      })
      let status
      let body
      await http.handle(request, {
        writeHead(code) { status = code },
        end(text) { body = JSON.parse(text) },
      })
      assert.equal(status, 200)
      return body
    },
    async dispose() {
      transcript.resolve('')
      http.dispose()
      await f.engine.dispose()
    },
  }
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

test('utterance route binds exact stops before ASR and discards one aimed at a replaced run', { timeout: 3000 }, async () => {
  const f = delayedUtterance()
  try {
    const prior = await f.engine.start('Test original operation')
    await f.open.promise
    const handled = f.utterance()
    await f.started
    await f.engine.stop()
    await prior.promise
    await f.engine.start('Test replacement operation')
    f.transcribe('停止操作')
    const body = await handled
    assert.equal(body.intent, 'stale_voice')
    assert.equal(body.snapshot.goal, 'Test replacement operation')
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.interpretations, 0)
    assert.deepEqual(f.actions, [])
  } finally { await f.dispose() }
})

test('a normal config change during ASR cannot discard an exact stop for the same run', { timeout: 3000 }, async () => {
  const f = delayedUtterance()
  try {
    const run = await f.engine.start('Test active operation')
    await f.open.promise
    const handled = f.utterance()
    await f.started
    f.engine.updateConfig({ jpegQuality: 83 })
    assert.equal(f.engine.config.jpegQuality, 83)
    f.transcribe('停止操作')
    const body = await handled
    assert.equal(body.intent, 'stop')
    assert.equal(body.routeMode, 'exact_voice_stop')
    assert.equal(body.snapshot.status, 'stopped')
    await run.promise
    assert.equal(f.interpretations, 0)
    assert.deepEqual(f.actions, [])
  } finally { await f.dispose() }
})

for (const transition of ['opens before upload', 'opens during ASR', 'closes during ASR']) {
  test(`an exact stop still reaches the same task when approval ${transition}`, { timeout: 3000 }, async () => {
    const f = delayedUtterance()
    try {
      const run = await f.engine.start('Test active operation')
      await f.open.promise
      let approval
      async function openApproval() {
        const waiting = afterNextState(f.engine, 'awaiting_approval')
        approval = f.engine._awaitApproval({ a: 'click', x: 100, y: 300 },
          { category: 'destructive', label: 'Delete' }, {}, f.engine._abortController.signal)
        await waiting
      }
      const tail = transition === 'opens before upload'
      if (tail) await f.utterance('/skydive/voice/warmup?phase=tail&turn=turn1')
      if (transition !== 'opens during ASR') await openApproval()
      const handled = f.utterance('/skydive/voice/utterance' + (tail ? '?turn=turn1' : ''))
      if (!tail) await f.started
      if (transition === 'opens during ASR') await openApproval()
      if (transition === 'closes during ASR') {
        assert.equal(f.engine.resolveApproval('skip').ok, true)
        assert.equal(await approval, 'skip')
      }
      f.transcribe('停止操作')
      const body = await handled
      assert.equal(body.intent, 'stop')
      assert.equal(body.snapshot.status, 'stopped')
      if (transition !== 'closes during ASR') assert.equal(await approval, 'abort')
      await run.promise
      assert.equal(f.interpretations, 0)
      assert.deepEqual(f.actions, [])
    } finally { await f.dispose() }
  })
}

test('a stop issued before takeover cannot cancel the resumed task', { timeout: 3000 }, async () => {
  const f = delayedUtterance()
  try {
    const run = await f.engine.start('Test active operation')
    await f.open.promise
    const handled = f.utterance()
    await f.started
    f.native.emit('preempt', { reason: 'physical_mouse_takeover' })
    await run.promise
    const resumed = await f.engine.resume('Continue after takeover')
    assert.equal(resumed.runId, run.runId)
    f.transcribe('停止操作')
    assert.equal((await handled).intent, 'stale_voice')
    assert.equal(f.engine.state.status, 'running')
    assert.deepEqual(f.actions, [])
  } finally { await f.dispose() }
})

for (const change of ['stop', 'replacement', 'same-goal replacement', 'physical takeover']) {
  test(`delayed steer cannot start, inject, or resume after ${change}`, { timeout: 3000 }, async () => {
    const classifier = delayedInterpretation()
    const f = fixture({ voiceInterpretImpl: classifier.interpretation })
    try {
      const originalGoal = 'Test original operation'
      const original = await f.engine.start(originalGoal)
      await f.open.promise
      const voice = f.engine.handleVoiceText('Also open the settings page')
      await classifier.started
      const takeover = change === 'physical takeover'
      if (takeover) f.native.emit('preempt', { reason: 'physical_mouse_takeover' })
      else await f.engine.stop()
      await original.promise
      const replacing = change.endsWith('replacement')
      const goal = change === 'replacement' ? 'Test unrelated operation' : originalGoal
      const replacement = replacing ? await f.engine.start(goal) : null
      if (replacement) assert.notEqual(replacement.runId, original.runId)
      const session = f.engine._sessionCtx
      classifier.finish({ intent: 'steer', steer: 'Open the settings page' })
      const result = await voice
      assert.equal(result.intent, 'stale_voice')
      assert.equal(f.engine.state.status, replacing ? 'running' : takeover ? 'paused_takeover' : 'stopped')
      assert.equal(f.engine.state.goal, goal)
      assert.equal(f.engine._sessionCtx, session)
      assert.equal(f.engine._sessionCtx?.liveVoiceQueue?.length ?? 0, 0)
      assert.deepEqual(f.actions, [])
    } finally {
      classifier.finish({ intent: 'ignore' })
      await f.engine.dispose()
    }
  })
}

test('a delayed approval cannot approve the next action in the same run', { timeout: 3000 }, async () => {
  const classifier = delayedInterpretation()
  const f = fixture({ voiceInterpretImpl: classifier.interpretation })
  try {
    await f.engine.start('Test two approval prompts')
    await f.open.promise
    const signal = f.engine._abortController.signal
    const risk = { category: 'destructive', label: 'Delete', reason: 'Requires confirmation' }
    const openApproval = x => f.engine._awaitApproval({ a: 'click', x, y: 300 }, risk, {}, signal)

    const firstWaiting = afterNextState(f.engine, 'awaiting_approval')
    const first = openApproval(100)
    await firstWaiting
    const prior = f.engine.state.pendingApproval
    const voice = f.engine.handleVoiceText('Yes, approve this action')
    await classifier.started
    assert.equal(f.engine.resolveApproval('skip').ok, true)
    assert.equal(await first, 'skip')

    const secondWaiting = afterNextState(f.engine, 'awaiting_approval')
    const second = openApproval(200)
    await secondWaiting
    const current = f.engine.state.pendingApproval
    assert.notEqual(current, prior)
    classifier.finish({ intent: 'approve' })
    assert.equal((await voice).intent, 'stale_voice')
    assert.equal(f.engine.state.status, 'awaiting_approval')
    assert.equal(f.engine.state.pendingApproval, current)
    assert.equal(f.engine.resolveApproval('skip').ok, true)
    assert.equal(await second, 'skip')
    assert.deepEqual(f.actions, [])
  } finally {
    classifier.finish({ intent: 'ignore' })
    await f.engine.dispose()
  }
})

test('retarget cannot follow a replacement started while native input release is pending', { timeout: 3000 }, async () => {
  const releaseStarted = deferred()
  const releaseInputs = deferred()
  const f = fixture({ voiceInterpretImpl: () => JSON.stringify({ intent: 'retarget', newGoal: 'Open the editor' }) })
  f.native.releaseInputs = () => { releaseStarted.resolve(); return releaseInputs.promise }
  try {
    const original = await f.engine.start('Open settings')
    await f.open.promise
    const voice = f.engine.handleVoiceText('Switch to the editor instead')
    await releaseStarted.promise
    assert.equal(f.engine.state.status, 'paused_takeover')
    await f.engine.stop()
    await original.promise
    const replacement = await f.engine.start('Open documents')
    releaseInputs.resolve({ ok: true })
    assert.equal((await voice).intent, 'stale_voice')
    assert.equal(f.engine.state.runId, replacement.runId)
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.engine.state.goal, 'Open documents')
    assert.deepEqual(f.actions, [])
  } finally {
    releaseInputs.resolve({ ok: true })
    await f.engine.dispose()
  }
})

test('a pending retarget plan leaves the original goal intact when the user resumes first', { timeout: 3000 }, async () => {
  const plannerStarted = deferred()
  const plan = deferred()
  const f = fixture({
    voiceInterpretImpl: () => JSON.stringify({ intent: 'retarget', newGoal: 'Open the editor' }),
    planLlmImpl: () => { plannerStarted.resolve(); return plan.promise },
  })
  try {
    const original = await f.engine.start('Open settings')
    await f.open.promise
    f.engine._sessionCtx.plan = ['Open settings', 'Check the theme']
    await f.engine.voiceBargeIn()
    await original.promise
    const voice = f.engine.handleVoiceText('Switch to the editor instead')
    await plannerStarted.promise
    assert.equal(f.engine.state.goal, 'Open settings')
    assert.equal(f.engine._sessionCtx.goal, 'Open settings')
    await f.engine.resume()
    plan.resolve(JSON.stringify({ plan: ['Open the editor', 'Check the font'], activeIndex: 0 }))
    assert.equal((await voice).intent, 'stale_voice')
    assert.equal(f.engine.state.status, 'running')
    assert.equal(f.engine.state.goal, 'Open settings')
    assert.deepEqual(f.engine._sessionCtx.plan, ['Open settings', 'Check the theme'])
    assert.deepEqual(f.actions, [])
  } finally {
    plan.resolve('{}')
    await f.engine.dispose()
  }
})
