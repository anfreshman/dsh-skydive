import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'
import { NativeBridge } from '../lib/native-bridge.js'

function recordingBridge(platform) {
  const bridge = new NativeBridge({ platform })
  const writes = []
  bridge.proc = {
    killed: false,
    stdin: {
      writable: true,
      write(line) {
        const request = JSON.parse(line)
        writes.push(request)
        queueMicrotask(() => {
          const entry = bridge.pending.get(request.id)
          clearTimeout(entry.timer)
          bridge.pending.delete(request.id)
          entry.resolve(request.cmd === 'arm_guard' && request.nativeTakeover
            ? { ok: true, nativeTakeover: true, guardId: 7 }
            : { ok: true })
        })
      },
    },
  }
  bridge.ensureStarted = async () => bridge.proc
  return { bridge, writes }
}

test('without takeover, Windows NativeBridge limits only type requests', async () => {
  const { bridge, writes } = recordingBridge('win32')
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

test('Windows guard bounds queued input without putting expiry on wait or cleanup', async () => {
  const { bridge, writes } = recordingBridge('win32')
  await bridge.armGuard({ nativeTakeover: true })
  for (const action of ['move', 'click', 'double_click', 'right_click', 'drag', 'key',
    'mouse_down', 'mouse_up', 'scroll', 'switch_window', 'select_option', 'type']) {
    const before = Date.now()
    await bridge.act({ action }, 1000)
    const after = Date.now()
    const request = writes.at(-1)
    assert.equal(request.guardId, 7)
    const budget = action === 'type' ? 600 : 750
    assert.ok(request.inputDeadlineMs >= before + budget && request.inputDeadlineMs <= after + budget, action)
  }
  await bridge.act({ action: 'wait' }, 1000)
  await bridge.releaseInputs()
  await bridge.disarmGuard()
  assert.deepEqual(writes.slice(-3).map(r => r.cmd), ['act', 'release_inputs', 'disarm_guard'])
  for (const request of writes.slice(-3)) assert.equal('inputDeadlineMs' in request, false)
})

test('cancel overtakes a pending guarded act but keeps its original ordering by id', async () => {
  const { bridge, writes } = recordingBridge('win32')
  await bridge.armGuard({ nativeTakeover: true })
  const ready = Promise.withResolvers()
  bridge.ensureStarted = () => ready.promise
  const old = bridge.act({ action: 'key', combo: 'enter' })
  const cancel = bridge.cancelInputs(7)
  assert.equal(writes.at(-1).cmd, 'cancel_inputs')
  ready.resolve()
  await Promise.all([old, cancel])
  await bridge.act({ action: 'key', combo: 'up' })
  const [, marker, before, after] = writes
  assert.deepEqual(marker, { id: marker.id, cmd: 'cancel_inputs', guardId: 7 })
  assert.equal(before.combo, 'enter')
  assert.equal(after.combo, 'up')
  assert.ok(before.id < marker.id && marker.id < after.id)
})

test('stop sends cancellation before disarm and cannot reuse a retired guard', async () => {
  const { bridge, writes } = recordingBridge('win32')
  await bridge.armGuard({ nativeTakeover: true })
  await Promise.all([bridge.cancelInputs(7), bridge.disarmGuard()])
  assert.deepEqual(writes.map(r => r.cmd), ['arm_guard', 'cancel_inputs', 'disarm_guard'])
  await assert.rejects(bridge.cancelInputs(7))
  assert.equal(writes.length, 3)
})

test('cancel never starts a daemon or targets a different process or guard', async () => {
  const { bridge, writes } = recordingBridge('win32')
  await bridge.armGuard({ nativeTakeover: true })
  let starts = 0
  bridge.ensureStarted = async () => { starts++ }
  for (const id of [0, 8, '7', undefined]) await assert.rejects(bridge.cancelInputs(id))
  bridge.proc = { ...bridge.proc }
  await assert.rejects(bridge.cancelInputs(7))
  bridge.proc = null
  await assert.rejects(bridge.cancelInputs(7))
  assert.equal(starts, 0)
  assert.equal(writes.length, 1)
})

test('non-Windows bridges do not serialize an input deadline for type', async () => {
  const { bridge, writes } = recordingBridge('darwin')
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
