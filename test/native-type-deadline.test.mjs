import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'
import { NativeBridge } from '../lib/native-bridge.js'

test('Windows NativeBridge adds a bounded input deadline only to act type requests', async () => {
  const bridge = new NativeBridge({ platform: 'win32' })
  const writes = []
  bridge.proc = {
    killed: false,
    stdin: {
      writable: true,
      write(line) {
        writes.push(JSON.parse(line))
        const request = JSON.parse(line)
        queueMicrotask(() => bridge.pending.get(request.id)?.resolve({ ok: true }))
      },
    },
  }
  bridge.ensureStarted = async () => bridge.proc

  const before = Date.now()
  await bridge.send('act', { action: 'type', text: 'cedar' }, 1000)
  const after = Date.now()
  await bridge.send('act', { action: 'key', combo: 'tab' }, 1000)
  await bridge.send('capture', { maxWidth: 800 }, 1000)

  assert.equal(writes[0].cmd, 'act')
  assert.equal(writes[0].action, 'type')
  assert.ok(writes[0].inputDeadlineMs >= before + 600)
  assert.ok(writes[0].inputDeadlineMs <= after + 1000)
  assert.equal('inputDeadlineMs' in writes[1], false)
  assert.equal('inputDeadlineMs' in writes[2], false)
})

test('non-Windows bridges do not serialize an input deadline for type', async () => {
  const bridge = new NativeBridge({ platform: 'darwin' })
  const writes = []
  bridge.proc = {
    killed: false,
    stdin: {
      writable: true,
      write(line) {
        const request = JSON.parse(line)
        writes.push(request)
        queueMicrotask(() => bridge.pending.get(request.id)?.resolve({ ok: true }))
      },
    },
  }
  bridge.ensureStarted = async () => bridge.proc
  await bridge.send('act', { action: 'type', text: 'cedar' }, 1000)
  assert.equal('inputDeadlineMs' in writes[0], false)
})

test('native takeover type action carries the foreground handle from its captured frame', async t => {
  const actions = []
  const native = Object.assign(new EventEmitter(), {
    supportsStreamingType: false,
    async armGuard(options) { return { ok: true, nativeTakeover: options.nativeTakeover === true, guardId: 7 } },
    async disarmGuard() {},
    async dispose() {},
    async act(request) { actions.push(request); return { ok: true } },
    async capture() {
      const jpeg = Buffer.from('captured frame')
      return {
        ok: true, frameGen: 3, captureTs: Date.now(), hash: 'frame-3', changedPixels: 80,
        jpegBase64: jpeg.toString('base64'), bytes: jpeg.length,
        foreground: { process: 'fixture', title: 'Editor', handle: 'HWND-77', pid: 321 }, elements: [],
      }
    },
  })
  const engine = new SkydiveEngine({}, {
    platform: 'win32', native,
    config: { mode: 'external', nativeTakeover: true, maxSteps: 1, prewarmOnLoad: false, showOverlayHud: false, verifyBeforeDone: false },
    async streamImpl(request) {
      const text = 't cedar\ndone filled\n'
      request.onTextDelta(text)
      return { text }
    },
  })
  t.after(() => engine.dispose())

  const result = await engine.runToCompletion('Fill the editor')
  assert.equal(result.status, 'completed')
  assert.deepEqual(actions, [{
    action: 'type', text: 'cedar', enter: false, expectedFgHandle: 'HWND-77', expectedFrameGen: 3,
  }])
})
