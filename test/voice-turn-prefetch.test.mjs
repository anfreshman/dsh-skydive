import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { SkydiveEngine } from '../lib/engine.js'
import { registerHttp } from '../lib/http.js'

const button = { id: 1, r: 'Button', n: 'Continue', x: 160, y: 200, w: 120, h: 45 }
const firstGoal = 'Click the Continue button'
const secondGoal = 'Press the Continue button on this page'
const manualGoal = 'Review the current page'
const options = { timeout: 4000 }

function latch() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

async function waitForStage(promise, description) {
  let timeout
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), 1000)
    })])
  } finally { clearTimeout(timeout) }
}

function wav(byte) {
  const buf = Buffer.alloc(364)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(buf.length - 8, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(buf.length - 44, 40)
  buf.fill(byte, 44)
  return buf
}

function fixture({ enabled = true, platform = 'win32', firstCapture, classify, saveImage, stableFrameGen } = {}) {
  const requests = []
  const utterances = new Map()
  const captures = []
  const transcriptions = []
  const interpretations = []
  const modelFrames = []
  const actions = []
  const firstCaptureStarted = latch()
  const asrRelease = new Set()
  const terminal = latch()
  const ctx = {
    webServer: { register: () => () => {} },
    speechToText: {
      snapshot: () => ({ providers: [{ id: 'sensevoice-local', phase: 'ready' }] }),
      listProviders: () => [{ id: 'sensevoice-local' }],
      resolve: req => req,
      async transcribe({ audio }) {
        transcriptions.push(audio.at(-1))
        const { started, audioText } = utterances.get(audio.at(-1))
        started.release()
        return audioText.promise
      },
    },
  }

  const native = Object.assign(new EventEmitter(), {
    platform,
    supportsStreamingType: false,
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async fastHash() {
      const index = captures.length
      return { ok: true, frameGen: stableFrameGen ?? index, hash: String(stableFrameGen ?? index),
        foregroundHandle: 'fixture-window', voiceSignature: 'pixels-' + index }
    },
    async dispose() {},
    async capture({ includeZoom, includeVoiceSignature }) {
      const index = captures.length + 1
      const frameGen = stableFrameGen ?? index
      captures.push(index)
      if (index === 1) firstCaptureStarted.release()
      const capture = {
        ok: true, frameGen, hash: String(frameGen), captureTs: Date.now(),
        hasZoom: Boolean(includeZoom), width: 800, height: 600,
        foreground: { process: 'fixture', handle: 'fixture-window' },
        ...(includeVoiceSignature ? { voiceSignature: 'pixels-' + index } : {}),
        elements: [stableFrameGen && index > 1 ? { ...button, x: button.x + 20 } : button],
        jpegBase64: Buffer.from(String(index)).toString('base64'),
      }
      return index === 1 && firstCapture ? firstCapture(capture) : capture
    },
    async act(action) {
      actions.push(action)
      return { ok: true }
    },
  })

  const engine = new SkydiveEngine(ctx, {
    native,
    config: {
      voiceTurnPrefetch: enabled, prewarmOnLoad: false, showOverlayHud: false,
      verifyBeforeDone: false, verifyCompletionEvidence: false, maxSteps: 1,
    },
    async voiceInterpretImpl(args) {
      const text = [firstGoal, secondGoal, manualGoal].find(goal => JSON.stringify(args).includes(goal))
      interpretations.push(text)
      return classify ? classify({ ...args, text }) : JSON.stringify({ intent: 'start', newGoal: text })
    },
    async streamImpl({ turns, onTextDelta }) {
      const image = Number(turns[0].jpegBuffer.toString())
      const goal = [firstGoal, secondGoal, manualGoal].find(goal => turns[0].text.includes(`GOAL: ${goal}`))
      modelFrames.push({ image, goal })
      const text = 'c #1\n'
      onTextDelta(text)
      return { text }
    },
  })
  if (saveImage) {
    engine.streamImpl = null
    ctx.attachments = { saveImage }
    ctx.llm = {
      async *stream({ messages }) {
        const image = messages.flatMap(m => m.content).find(block => block.type === 'image')
        if (image) {
          modelFrames.push(image.attachment.attachmentId)
          yield { type: 'text-delta', text: 'c #1\n' }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  }
  const http = registerHttp(ctx, { engine })
  engine.on('event', ({ type, data }) => {
    if (type === 'state' && ['completed', 'failed'].includes(data.status)) terminal.release(data)
  })

  function request(byte, { size, bytes = wav(byte), id = '', chunks } = {}) {
    const started = latch()
    const audioText = latch()
    utterances.set(byte, { started, audioText })
    asrRelease.add(audioText.release)
    const req = Object.assign(Readable.from(chunks || [bytes.subarray(0, size)]), {
      method: 'POST', url: '/skydive/voice/utterance' + (id ? '?turn=' + id : ''), headers: { 'content-type': 'audio/wav' },
    })
    let status
    let body
    const response = http.handle(req, {
      writeHead(code) { status = code },
      end(text) { body = JSON.parse(text) },
    }).then(() => ({ status, body }))
    requests.push(response)
    return { started: started.promise, transcribe: audioText.release, response }
  }

  return {
    engine, request, captures, transcriptions, modelFrames, actions, interpretations,
    firstCaptureStarted: firstCaptureStarted.promise,
    async tail(id, phase = 'tail') {
      let response
      await http.handle({ method: 'POST', url: '/skydive/voice/warmup?phase=' + phase + '&turn=' + id }, {
        writeHead(code) { assert.equal(code, 200) },
        end(text) { response = JSON.parse(text) },
      })
      return response.warmed
    },
    prefetchWhileTranscribing(utterance) {
      return waitForStage(Promise.all([utterance.started, firstCaptureStarted.promise]), 'ASR and capture to overlap')
    },
    terminal: terminal.promise,
    async dispose() {
      for (const release of asrRelease) release('')
      await Promise.allSettled(requests)
      http.dispose()
      await engine.dispose()
    },
  }
}

function assertAction(f, goal, frameGen, { image = frameGen, x = button.x } = {}) {
  assert.deepEqual(f.modelFrames, [{ image, goal }])
  const clicks = f.actions.filter(action => action.action === 'click')
  assert.equal(clicks.length, 1)
  assert.equal(clicks[0].expectedFrameGen, frameGen)
  assert.equal(clicks[0].x, x)
  assert.equal(clicks[0].y, button.y)
}

test('the matching WAV promotes a tail frame exactly once after intent approval', options, async () => {
  const saved = []
  const f = fixture({ saveImage: async ({ data }) => {
    const id = Buffer.from(data).toString()
    saved.push(id)
    return { attachmentId: id }
  } })
  try {
    assert.equal(await f.tail('phrase-1'), true)
    await waitForStage(f.firstCaptureStarted, 'phrase-tail capture')
    assert.equal(await f.tail('phrase-1'), false)
    assert.deepEqual([f.captures, f.transcriptions, saved, f.actions], [[1], [], [], []])

    const upload = f.request(1, { id: 'phrase-1' })
    await waitForStage(upload.started, 'matching ASR')
    assert.deepEqual([f.captures, saved, f.modelFrames, f.actions], [[1], [], [], []])
    const duplicate = f.request(2, { id: 'phrase-1' })
    assert.equal((await duplicate.response).body.intent, 'stale_voice')
    upload.transcribe(firstGoal)
    assert.equal((await upload.response).body.intent, 'start')
    assert.equal((await waitForStage(f.terminal, 'voice run')).status, 'completed')
    assert.deepEqual([f.transcriptions, f.captures, saved, f.modelFrames], [[1], [1], ['1'], ['1']])
    assert.equal(f.actions.filter(action => action.action === 'click').length, 1)
  } finally { await f.dispose() }
})

for (const abandoned of ['different-id', 'cancelled', 'cancel-before-tail']) {
  test(`a ${abandoned} tail frame does not seed the final WAV`, options, async () => {
    const f = fixture()
    try {
      if (abandoned === 'cancel-before-tail') {
        assert.equal(await f.tail('old', 'cancel'), false)
        assert.equal(await f.tail('old'), false)
        assert.deepEqual(f.captures, [])
      } else {
        assert.equal(await f.tail('old'), true)
        await waitForStage(f.firstCaptureStarted, 'abandoned tail capture')
      }
      if (abandoned !== 'different-id') {
        await f.tail('old', 'cancel')
        assert.equal((await f.request(1, { id: 'old' }).response).body.intent, 'stale_voice')
      }
      const upload = f.request(2, { id: 'new' })
      await waitForStage(upload.started, 'replacement ASR')
      upload.transcribe(secondGoal)
      assert.equal((await upload.response).body.intent, 'start')
      assert.equal((await waitForStage(f.terminal, 'replacement run')).status, 'completed')
      assert.deepEqual(f.transcriptions, [2])
      assertAction(f, secondGoal, abandoned === 'cancel-before-tail' ? 1 : 2)
    } finally { await f.dispose() }
  })
}

test('an expired browser turn cannot be resurrected by a late tail or upload', options, async () => {
  const f = fixture()
  const id = 'v1_' + (Date.now() - 31_000) + '_expired'
  try {
    assert.equal(await f.tail(id), false)
    assert.equal((await f.request(1, { id }).response).body.intent, 'stale_voice')
    assert.deepEqual([f.captures, f.transcriptions], [[], []])
  } finally { await f.dispose() }
})

test('a full turn registry rejects new ids and preserves live cancellations', options, async () => {
  const f = fixture()
  const prefix = 'v1_' + Date.now() + '_'
  try {
    for (let i = 0; i < 256; i++) await f.tail(prefix + i, 'cancel')
    assert.equal(await f.tail(prefix + 'new'), false)
    for (const id of [prefix + 0, prefix + 'new']) {
      assert.equal((await f.request(1, { id }).response).body.intent, 'stale_voice')
    }
    assert.deepEqual([f.captures, f.transcriptions], [[], []])
  } finally { await f.dispose() }
})

test('an unsupported platform keeps existing warmup and plain WAV processing', options, async () => {
  const f = fixture({ platform: 'darwin' })
  try {
    assert.equal(f.engine.getConfig().voiceTurnPrefetch, false)
    assert.equal((await f.engine.warmupSpeculativeFrame()).warmed, true)
    assert.equal(await f.tail('unsupported'), false)
    const utterance = f.request(1)
    await waitForStage(utterance.started, 'ordinary ASR')
    assert.deepEqual(f.captures, [1])
    utterance.transcribe(firstGoal)
    assert.equal((await utterance.response).body.intent, 'start')
    assert.equal((await waitForStage(f.terminal, 'ordinary ASR run')).status, 'completed')
    assertAction(f, firstGoal, 1)
  } finally { await f.dispose() }
})

test('a new pause or its cancellation cannot supersede valid in-flight ASR', options, async () => {
  const f = fixture({ stableFrameGen: 10 })
  try {
    assert.equal(await f.tail('valid'), true)
    const upload = f.request(1, { id: 'valid' })
    await waitForStage(upload.started, 'valid ASR')
    assert.equal(await f.tail('pause'), true)
    assert.deepEqual(f.captures, [1, 2])
    assert.equal(await f.tail('pause', 'cancel'), false)
    f.engine.native.fastHash = async () => ({
      ok: true, frameGen: 10, hash: '10', foregroundHandle: 'fixture-window', voiceSignature: 'pixels-1',
    })
    upload.transcribe(firstGoal)
    assert.equal((await upload.response).body.intent, 'start')
    assert.equal((await waitForStage(f.terminal, 'valid run')).status, 'completed')
    assertAction(f, firstGoal, 10, { image: 1 })
  } finally { await f.dispose() }
})

for (const change of ['stopping', 'switching config off and back on']) {
  test(`${change} between pause and WAV invalidates the earlier turn`, options, async () => {
    const f = fixture()
    try {
      assert.equal(await f.tail('stale'), true)
      await waitForStage(f.firstCaptureStarted, 'tail capture')
      if (change === 'stopping') await f.engine.stop()
      else {
        f.engine.updateConfig({ voiceTurnPrefetch: false })
        f.engine.updateConfig({ voiceTurnPrefetch: true })
      }
      const upload = f.request(1, { id: 'stale' })
      assert.equal((await upload.response).body.intent, 'stale_voice')
      assert.deepEqual([f.captures, f.transcriptions, f.interpretations, f.actions], [[1], [], [], []])
    } finally { await f.dispose() }
  })
}

test('a slow earlier upload cannot overtake a newer valid WAV before ASR', options, async () => {
  const begun = latch()
  const finish = latch()
  const f = fixture()
  async function* slowBody() {
    const bytes = wav(1)
    yield bytes.subarray(0, 44)
    begun.release()
    await finish.promise
    yield bytes.subarray(44)
  }
  try {
    assert.equal(await f.tail('slow'), true)
    const slow = f.request(1, { id: 'slow', chunks: slowBody() })
    await waitForStage(begun.promise, 'slow upload body')
    assert.equal(await f.tail('fast'), true)
    const fast = f.request(2, { id: 'fast' })
    await waitForStage(fast.started, 'newer ASR')
    finish.release()
    assert.equal((await slow.response).body.intent, 'stale_voice')
    assert.deepEqual([f.transcriptions, f.captures, f.actions], [[2], [1, 2], []])
    fast.transcribe(secondGoal)
    assert.equal((await fast.response).body.intent, 'start')
    assert.equal((await waitForStage(f.terminal, 'newer run')).status, 'completed')
    assertAction(f, secondGoal, 2)
  } finally {
    finish.release()
    await f.dispose()
  }
})

for (const [change, overrides] of [
  ['foreground changed', { foregroundHandle: 'other-window' }],
  ['foreground missing', { foregroundHandle: undefined }],
  ['fine pixels changed', { voiceSignature: 'pixels-moved' }],
  ['fine pixels missing', { voiceSignature: undefined }],
]) {
  test(`${change} requires a new picture even when the monitor and coarse hash stay the same`, options, async () => {
    const f = fixture({ stableFrameGen: 10 })
    try {
      const widths = []
      f.engine.native.fastHash = async ({ voiceWidth } = {}) => {
        widths.push(voiceWidth)
        return { ok: true, frameGen: 10, hash: '10', foregroundHandle: 'fixture-window',
          voiceSignature: 'pixels-1', ...overrides }
      }
      assert.equal(await f.tail('moving'), true)
      const upload = f.request(1, { id: 'moving' })
      await waitForStage(upload.started, 'ASR before probe')
      upload.transcribe(firstGoal)
      assert.equal((await upload.response).body.intent, 'start')
      assert.equal((await waitForStage(f.terminal, 'fresh run')).status, 'completed')
      assert.deepEqual(widths, [800])
      assert.deepEqual(f.captures, [1, 2])
      assertAction(f, firstGoal, 10, { image: 2, x: button.x + 20 })
    } finally { await f.dispose() }
  })
}

for (const dependency of ['probe', 'save']) {
  for (const stopped of [false, true]) {
    test(`a hung ${dependency} cannot block ${stopped ? 'stop' : 'a fresh first model frame'}`, options, async () => {
      const entered = latch()
      const hung = new Promise(() => {})
      const saves = []
      const f = fixture({ ...(dependency === 'save' ? {
        saveImage: async ({ data }) => {
          const id = Buffer.from(data).toString()
          saves.push(id)
          if (id === '1') {
            entered.release()
            return hung
          }
          return { attachmentId: id }
        },
      } : {}) })
      try {
        if (dependency === 'probe') f.engine.native.fastHash = () => { entered.release(); return hung }
        assert.equal(await f.tail('waiting'), true)
        const upload = f.request(1, { id: 'waiting' })
        await waitForStage(upload.started, 'ASR before hung operation')
        upload.transcribe(firstGoal)
        assert.equal((await upload.response).body.intent, 'start')
        await waitForStage(entered.promise, `hung ${dependency}`)
        const run = f.engine._runPromise
        if (stopped) {
          await f.engine.stop()
          await waitForStage(run, 'stopped run')
          assert.equal(f.engine.state.status, 'stopped')
          assert.deepEqual([f.captures, f.modelFrames, f.actions], [[1], [], []])
          if (dependency === 'save') assert.deepEqual(saves, ['1'])
        } else {
          assert.equal((await waitForStage(f.terminal, 'fresh frame after TTL')).status, 'completed')
          assert.deepEqual(f.captures, [1, 2])
          if (dependency === 'save') {
            assert.deepEqual([saves, f.modelFrames], [['1', '2'], ['2']])
            assert.equal(f.actions.filter(action => action.action === 'click').length, 1)
          } else assertAction(f, firstGoal, 2)
        }
      } finally { await f.dispose() }
    })
  }
}

for (const stage of ['asr', 'interpretation', 'switch-off', 'dispose', 'manual']) {
  test(`a delayed start cannot survive ${stage} invalidation`, options, async () => {
    const inside = latch()
    const resume = latch()
    const f = fixture({ classify: () => { inside.release(); return resume.promise } })
    try {
      const request = f.request(1)
      await f.prefetchWhileTranscribing(request)
      if (stage === 'interpretation') {
        request.transcribe(firstGoal)
        await waitForStage(inside.promise, 'interpretation')
      }
      if (stage === 'switch-off') {
        f.engine.updateConfig({ voiceTurnPrefetch: false })
        f.engine.updateConfig({ voiceTurnPrefetch: true })
      } else if (stage === 'manual') {
        const manual = await f.engine.start(manualGoal)
        await manual.promise
      } else if (stage === 'dispose') {
        await f.engine.dispose()
      } else {
        await f.engine.stop()
      }
      request.transcribe(firstGoal)
      resume.release(JSON.stringify({ intent: 'start', newGoal: firstGoal }))
      assert.equal((await request.response).body.intent, 'stale_voice')
      assert.deepEqual(f.interpretations, stage === 'interpretation' ? [firstGoal] : [])
      if (stage === 'manual') assertAction(f, manualGoal, 2)
      else assert.deepEqual([f.actions, f.modelFrames], [[], []])
    } finally {
      resume.release(JSON.stringify({ intent: 'ignore' }))
      await f.dispose()
    }
  })
}

test('a newer idle utterance wins during semantic classification', options, async () => {
  const classified = latch()
  const started = latch()
  const f = fixture({ classify({ text }) {
    if (text === firstGoal) {
      started.release()
      return classified.promise
    }
    return JSON.stringify({ intent: 'start', newGoal: text })
  } })
  try {
    const a = f.request(1)
    await f.prefetchWhileTranscribing(a)
    a.transcribe(firstGoal)
    await waitForStage(started.promise, 'first classification')
    const b = f.request(2)
    await b.started
    classified.release(JSON.stringify({ intent: 'start', newGoal: firstGoal }))
    assert.equal((await a.response).body.intent, 'stale_voice')
    b.transcribe(secondGoal)
    assert.equal((await b.response).body.intent, 'start')
    await f.terminal
    assertAction(f, secondGoal, 2)
  } finally {
    classified.release(JSON.stringify({ intent: 'ignore' }))
    await f.dispose()
  }
})

test('a late legacy warmup cannot publish after switching modes', options, async () => {
  const blocked = latch()
  const f = fixture({ enabled: false, firstCapture: async cap => { await blocked.promise; return cap } })
  try {
    const old = f.engine.warmupSpeculativeFrame()
    f.engine.updateConfig({ voiceTurnPrefetch: true })
    assert.equal((await f.engine.warmupSpeculativeFrame()).warmed, false)
    blocked.release()
    assert.equal((await old).warmed, false)
    const manual = await f.engine.start(manualGoal)
    await manual.promise
    assertAction(f, manualGoal, 2)
  } finally {
    blocked.release()
    await f.dispose()
  }
})

for (const enabled of [false, true]) {
  for (const status of ['running', 'awaiting_approval', 'paused_takeover']) {
    test(`later ambient audio does not suppress a pending stop in ${status}, prefetch=${enabled}`, options, async () => {
      const f = fixture({ enabled, classify: () => JSON.stringify({ intent: 'ignore' }) })
      try {
        f.engine.updateConfig({ voiceFastStop: true })
        f.engine.state.status = status
        if (status === 'awaiting_approval') f.engine._approvalResolver = () => {}
        const stop = f.request(1)
        await stop.started
        const ambient = f.request(2)
        await ambient.started
        stop.transcribe('停止操作')
        assert.equal((await stop.response).body.intent, 'stop')
        assert.equal(f.engine.state.status, 'stopped')
        ambient.transcribe('')
        await ambient.response
        assert.deepEqual([f.actions, f.captures], [[], []])
      } finally { await f.dispose() }
    })
  }
}

test('invalid chunks cannot trigger capture or invalidate a pending valid utterance', options, async () => {
  const f = fixture()
  try {
    const original = f.request(1)
    await f.prefetchWhileTranscribing(original)
    for (const corrupt of [
      b => b.fill(0), b => b.write('XXXX', 8), b => b.writeUInt32LE(10000, 4),
      b => b.writeUInt32LE(8, 16), b => b.writeUInt16LE(3, 20),
      b => b.writeUInt16LE(0, 22), b => b.writeUInt16LE(8, 34),
      b => b.writeUInt32LE(0, 40), b => b.writeUInt32LE(321, 40),
      b => b.writeUInt32LE(0xffffffff, 40), b => b.write('junk', 36),
    ]) {
      const bytes = wav(2)
      corrupt(bytes)
      const wrong = f.request(2, { bytes })
      wrong.transcribe('')
      assert.equal((await wrong.response).status, 400)
    }
    assert.deepEqual(f.transcriptions, [1])
    assert.deepEqual(f.captures, [1])
    original.transcribe(firstGoal)
    assert.equal((await original.response).body.intent, 'start')
    await f.terminal
    assertAction(f, firstGoal, 1)
  } finally { await f.dispose() }
})

for (const probe of [
  { ok: true, hash: 'changed', frameGen: 1 },
  { ok: true, hash: '1', frameGen: 2 },
  { ok: false },
]) {
  test(`a changed or unavailable probe discards the cached frame (${JSON.stringify(probe)})`, options, async () => {
    const f = fixture()
    try {
      f.engine.native.fastHash = async () => ({
        foregroundHandle: 'fixture-window', voiceSignature: 'pixels-1', ...probe,
      })
      const request = f.request(1)
      await f.prefetchWhileTranscribing(request)
      request.transcribe(firstGoal)
      assert.equal((await request.response).body.intent, 'start')
      await f.terminal
      assertAction(f, firstGoal, 2)
    } finally { await f.dispose() }
  })
}

test('attachment service only receives an accepted frame once, even after ignored audio', options, async () => {
  const saved = []
  const f = fixture({
    classify: ({ text }) => JSON.stringify(text === firstGoal ? { intent: 'ignore' } : { intent: 'start', newGoal: text }),
    saveImage: async ({ data }) => {
      saved.push(Buffer.from(data).toString())
      return { attachmentId: saved.at(-1) }
    },
  })
  try {
    const ignored = f.request(1)
    await f.prefetchWhileTranscribing(ignored)
    ignored.transcribe(firstGoal)
    assert.equal((await ignored.response).body.intent, 'ignore')
    const accepted = f.request(2)
    await accepted.started
    assert.deepEqual(saved, [])
    accepted.transcribe(secondGoal)
    assert.equal((await accepted.response).body.intent, 'start')
    assert.equal((await f.terminal).status, 'completed')
    assert.deepEqual(saved, ['2'])
    assert.deepEqual(f.modelFrames, ['2'])
    assert.deepEqual(f.captures, [1, 2])
  } finally { await f.dispose() }
})

for (const outcome of ['expired', 'failed', 'stopped', 'replaced', 'switched']) {
  test(`a frame ${outcome} while saving cannot reach the vision model`, options, async () => {
    const inside = latch()
    const finish = latch()
    const saved = []
    const f = fixture({ saveImage: async ({ data }) => {
      const id = Buffer.from(data).toString()
      saved.push(id)
      if (id === '1') {
        inside.release()
        await finish.promise
        if (outcome === 'failed') throw new Error('fixture storage failure')
      }
      return { attachmentId: id }
    } })
    try {
      const request = f.request(1)
      await f.prefetchWhileTranscribing(request)
      request.transcribe(firstGoal)
      await request.response
      await waitForStage(inside.promise, 'attachment save')
      const run = f.engine._runPromise
      let replacement
      if (outcome === 'expired') await new Promise(resolve => setTimeout(resolve, 420))
      if (outcome === 'switched') f.engine.updateConfig({ voiceTurnPrefetch: false })
      if (outcome === 'stopped' || outcome === 'replaced') await f.engine.stop()
      if (outcome === 'replaced') replacement = await f.engine.start(manualGoal)
      finish.release()
      await run
      await replacement?.promise
      if (outcome === 'stopped') {
        assert.deepEqual(f.actions, [])
        assert.deepEqual(f.modelFrames, [])
        assert.deepEqual(saved, ['1'])
      } else {
        assert.deepEqual(saved, ['1', '2'])
        assert.deepEqual(f.modelFrames, ['2'])
        assert.equal(f.engine.state.status, 'completed')
      }
    } finally {
      finish.release()
      await f.dispose()
    }
  })
}

test('captures concurrently with ASR and dispatches only after the transcript is accepted', options, async () => {
  const classifying = latch()
  const classified = latch()
  const f = fixture({ classify() {
    classifying.release()
    return classified.promise
  } })
  try {
    const utterance = f.request(1)
    await f.prefetchWhileTranscribing(utterance)
    assert.deepEqual(f.captures, [1])
    assert.deepEqual(f.interpretations, [])
    assert.deepEqual(f.modelFrames, [])
    assert.deepEqual(f.actions, [])
    utterance.transcribe(firstGoal)
    await classifying.promise
    assert.deepEqual(f.modelFrames, [])
    assert.deepEqual(f.actions, [])
    classified.release(JSON.stringify({ intent: 'start', newGoal: firstGoal }))
    const { status, body } = await utterance.response
    assert.equal(status, 200)
    assert.equal(body.intent, 'start')
    assert.equal((await f.terminal).status, 'completed')
    assert.deepEqual(f.captures, [1])
    assertAction(f, firstGoal, 1)
  } finally {
    classified.release(JSON.stringify({ intent: 'ignore' }))
    await f.dispose()
  }
})

for (const [condition, firstCapture] of [
  ['an expired', capture => ({ ...capture, captureTs: Date.now() - 2000 })],
  ['a failed', () => { throw new Error('Simulated capture failure') }],
]) {
  test(`${condition} speculative capture falls back to a fresh frame`, options, async () => {
    const f = fixture({ firstCapture })
    try {
      const utterance = f.request(1)
      await f.prefetchWhileTranscribing(utterance)
      utterance.transcribe(firstGoal)
      const { status, body } = await utterance.response
      assert.equal(status, 200)
      assert.equal(body.intent, 'start')
      assert.equal((await f.terminal).status, 'completed')
      assert.deepEqual(f.captures, [1, 2])
      assertAction(f, firstGoal, 2)
    } finally { await f.dispose() }
  })
}

test('a capture still pending after acceptance cannot block the first model frame', options, async () => {
  const firstFrame = latch()
  const f = fixture({ firstCapture: async capture => {
    await firstFrame.promise
    return capture
  } })
  try {
    const utterance = f.request(1)
    await f.prefetchWhileTranscribing(utterance)
    utterance.transcribe(firstGoal)
    const { status, body } = await utterance.response
    assert.equal(status, 200)
    assert.equal(body.intent, 'start')
    assert.equal((await f.terminal).status, 'completed')
    assert.deepEqual(f.captures, [1, 2])
    assertAction(f, firstGoal, 2)
  } finally {
    firstFrame.release()
    await f.dispose()
  }
})

test('an ignored utterance cannot seed a later manual run', options, async () => {
  const f = fixture({ classify: () => JSON.stringify({ intent: 'ignore' }) })
  try {
    const utterance = f.request(1)
    await f.prefetchWhileTranscribing(utterance)
    utterance.transcribe('Sounds quiet in here')
    const { status, body } = await utterance.response
    assert.equal(status, 200)
    assert.equal(body.intent, 'ignore')
    assert.deepEqual(f.modelFrames, [])
    assert.deepEqual(f.actions, [])
    const manual = await f.engine.start(manualGoal)
    assert.equal((await manual.promise).status, 'completed')
    assert.deepEqual(f.captures, [1, 2])
    assertAction(f, manualGoal, 2)
  } finally { await f.dispose() }
})

test('a newer valid utterance supersedes an older transcript even while the newer ASR is pending', options, async () => {
  const f = fixture()
  try {
    const earlier = f.request(1)
    await f.prefetchWhileTranscribing(earlier)
    const later = f.request(2)
    await later.started
    earlier.transcribe(firstGoal)
    const stale = await earlier.response
    assert.equal(stale.status, 200)
    assert.equal(stale.body.intent, 'stale_voice')
    assert.deepEqual(f.actions, [])
    later.transcribe(secondGoal)
    const accepted = await later.response
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.intent, 'start')
    assert.equal((await f.terminal).status, 'completed')
    assertAction(f, secondGoal, 2)
  } finally { await f.dispose() }
})

test('a manual run that begins during voice interpretation uses its own frame and goal', options, async () => {
  const classifying = latch()
  const classified = latch()
  const f = fixture({ classify() {
    classifying.release()
    return classified.promise
  } })
  try {
    const utterance = f.request(1)
    await f.prefetchWhileTranscribing(utterance)
    utterance.transcribe(firstGoal)
    await classifying.promise
    const manual = await f.engine.start(manualGoal)
    const result = await manual.promise
    assert.equal(result.status, 'completed')
    classified.release(JSON.stringify({ intent: 'start', newGoal: firstGoal }))
    const stale = await utterance.response
    assert.equal(stale.status, 200)
    assert.equal(stale.body.intent, 'stale_voice')
    assert.deepEqual(f.captures, [1, 2])
    assertAction(f, manualGoal, 2)
  } finally {
    classified.release(JSON.stringify({ intent: 'ignore' }))
    await f.dispose()
  }
})

test('prefetch is opt-in and invalid audio triggers neither ASR nor capture', options, async () => {
  const disabled = fixture({ enabled: false })
  const enabled = fixture()
  try {
    const invalid = await enabled.request(1, { size: 16 }).response
    assert.equal(invalid.status, 400)
    assert.deepEqual(enabled.captures, [])
    assert.deepEqual(enabled.transcriptions, [])
    assert.deepEqual(enabled.interpretations, [])
    assert.deepEqual(enabled.actions, [])

    const utterance = disabled.request(1)
    await utterance.started
    assert.deepEqual(disabled.captures, [])
    assert.deepEqual(disabled.actions, [])
    utterance.transcribe(firstGoal)
    const { status, body } = await utterance.response
    assert.equal(status, 200)
    assert.equal(body.intent, 'start')
    assert.equal((await disabled.terminal).status, 'completed')
    assertAction(disabled, firstGoal, 1)
  } finally {
    await Promise.all([disabled.dispose(), enabled.dispose()])
  }
})
