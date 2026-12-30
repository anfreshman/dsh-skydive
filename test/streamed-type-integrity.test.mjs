import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'
import { NativeBridge } from '../lib/native-bridge.js'

async function runTypingCase({ platform, onDelta, maxSteps = 3, chunks = ['t Am', 'ber', '\nk tab\n'] } = {}) {
  const native = platform ? new NativeBridge({ platform }) : new EventEmitter()
  const events = []
  const modelFrames = []
  let value = ''
  let captureCount = 0
  Object.assign(native, {
    supportsNativePet: false,
    async send() { throw new Error('The isolated fixture cannot start a native daemon') },
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async dispose() {},
    async fastHash() { return { ok: true, hash: value, hammingDiff: 8, frameGen: 1 } },
    async capture({ includeZoom }) {
      captureCount++
      events.push(['capture', value])
      return {
        ok: true, frameGen: 1, captureTs: Date.now(), hash: String(captureCount),
        hammingDiff: 8, changedPixels: 20, hasZoom: Boolean(includeZoom),
        jpegBase64: Buffer.from(JSON.stringify({ value, captureCount })).toString('base64'),
        foreground: { process: 'fixture', title: 'Fixture', focusName: 'Name', focusRole: 'Edit', focusText: value },
      }
    },
    async act({ action, text }) {
      events.push([action, text])
      const write = () => { value += text }
      if (action === 'type_delta') {
        if (onDelta) return onDelta(text, write)
        write()
      }
      if (action === 'type') write()
      return { ok: true }
    },
  })
  const engine = new SkydiveEngine({}, {
    native, config: {
      mode: 'external', maxSteps, showOverlayHud: false, prewarmOnLoad: false,
      postActionSettleMs: 20, maxSettleWaitMs: 20,
    },
    async streamImpl({ turns, onTextDelta }) {
      const frame = JSON.parse(turns[0].jpegBuffer.toString())
      modelFrames.push({ ...frame, prompt: turns[0].text })
      const output = modelFrames.length === 1 ? chunks : ['done inspected current field\n']
      for (const chunk of output) onTextDelta(chunk)
      return { text: output.join('') }
    },
  })
  try {
    const result = await engine.runToCompletion('Set the name field to Amber')
    const observed = events.filter(([kind]) => kind !== 'capture')
    return { value, events: observed, modelFrames, history: engine.history, result }
  } finally {
    await engine.dispose()
  }
}

function assertFreshRecovery(run, expected, error) {
  assert.equal(run.value, expected)
  assert.equal(run.modelFrames.length, 2)
  assert.equal(run.modelFrames[1].value, expected)
  assert.ok(run.modelFrames[1].captureCount > run.modelFrames[0].captureCount)
  assert.match(run.modelFrames[1].prompt, /TYPE_INTERRUPTED:/)
  assert.ok(run.history.some(entry => entry.kind === 'batch_held' && entry.error === error))
  assert.ok(run.events.every(([kind]) => kind === 'type_delta'), 'hold follow-up actions including a full paste')
}

test('the bundled bridges paste complete lines without issuing a type_delta request', async () => {
  for (const platform of ['win32', 'darwin']) {
    const run = await runTypingCase({ platform })
    assert.equal(run.value, 'Amber')
    assert.deepEqual(run.events, [['type', 'Amber'], ['key', undefined]])
  }
})

test('an acknowledged prefix is not replayed after a later delta rejection', async () => {
  const run = await runTypingCase({
    onDelta(text, write) {
      if (text === 'ber') return { ok: false, error: 'atomic_paste_preferred' }
      write()
      return { ok: true }
    },
  })
  assert.deepEqual(run.events, [['type_delta', 'Am'], ['type_delta', 'ber']])
  assertFreshRecovery(run, 'Am', 'streamed_type_unconfirmed')
})

test('a lost acknowledgement stops the batch without sending a second copy', async () => {
  const run = await runTypingCase({
    onDelta(_text, write) {
      write()
      throw new Error('simulated bridge interruption after write')
    },
  })
  assert.deepEqual(run.events, [['type_delta', 'Am']])
  assertFreshRecovery(run, 'Am', 'streamed_type_unconfirmed')
})

test('an interrupted write cannot report done on the same frame even when the experiment is off', async () => {
  const run = await runTypingCase({
    chunks: ['t Am', 'ber\ndone falsely confirmed\n'],
    maxSteps: 1,
    onDelta(_text, write) {
      write()
      throw new Error('simulated lost acknowledgement')
    },
  })
  assert.equal(run.value, 'Am')
  assert.equal(run.result.status, 'failed')
  assert.deepEqual(run.events, [['type_delta', 'Am']])
})

test('stale frame rejection requests a fresh frame rather than pasting on the same frame', async () => {
  const run = await runTypingCase({ onDelta: () => ({ ok: false, error: 'stale_frame_gen' }) })
  assert.deepEqual(run.events, [['type_delta', 'Am']])
  assertFreshRecovery(run, '', 'stale_frame_gen')
})

test('an explicit first delta no-op allows the legacy atomic fallback', async () => {
  for (const error of ['atomic_paste_preferred', 'unknown action: type_delta']) {
    const run = await runTypingCase({ onDelta: () => ({ ok: false, error }) })
    assert.equal(run.value, 'Amber')
    assert.deepEqual(run.events, [['type_delta', 'Am'], ['type', 'Amber'], ['key', undefined]])
    assert.doesNotMatch(run.modelFrames[1].prompt, /TYPE_INTERRUPTED:/)
  }
})

test('a compatible bridge receives each piece of a successful streamed line once', async () => {
  const run = await runTypingCase()
  assert.equal(run.value, 'Amber')
  assert.deepEqual(run.events, [['type_delta', 'Am'], ['type_delta', 'ber'], ['key', undefined]])
})

test('streamed typing matches complete-line whitespace normalization', async () => {
  const run = await runTypingCase({ chunks: ['t  Am ', 'Ber ', '\nk tab\n'] })
  assert.equal(run.value, ' Am Ber')
  assert.deepEqual(run.events, [['type_delta', ' Am'], ['type_delta', ' Ber'], ['key', undefined]])
})

test('callback boundaries do not split a supplementary Unicode character across writes', async () => {
  const run = await runTypingCase({ chunks: ['t Am\ud83d', '\udc1f', '\nk tab\n'] })
  assert.equal(run.value, 'Am🐟')
  assert.deepEqual(run.events, [['type_delta', 'Am'], ['type_delta', '🐟'], ['key', undefined]])
})

test('a partially streamed line cannot inject a later multiline fragment', async () => {
  const run = await runTypingCase({ chunks: ['t Am', '\\nber\nk tab\n'] })
  assert.deepEqual(run.events, [['type_delta', 'Am']])
  assertFreshRecovery(run, 'Am', 'streamed_type_requires_atomic')
})
