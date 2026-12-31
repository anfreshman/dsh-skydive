import test from 'node:test'
import assert from 'node:assert/strict'
import { DexterMotorClient } from '../lib/dexter-motor.js'
import { decodeMsgpack } from '../lib/msgpack-lite.js'

function fixture(act, release = async () => ({ ok: true })) {
  const client = new DexterMotorClient()
  client.ensureConnected = async () => ({ control_hz: 60 })
  const messages = [
    { type: 'session_ready' },
    { type: 'actions', rows: [[.7, .7, 1, 1, 1], [.7, .7, 0, 0, 1]], step_status: 'complete' },
    { type: 'session_ended' },
  ]
  const calls = []
  const controller = new AbortController()
  client.ws = { readyState: 1 }
  client._send = msg => { if (msg.type === 'session_end') calls.push('end') }
  client._recv = async () => messages.shift()
  const native = {
    async capture() { return { ok: true, jpegBase64: '' } },
    async act({ action, button }) {
      calls.push([action, button].filter(Boolean).join(':'))
      return act(calls.length, controller)
    },
    async releaseInputs() { calls.push('release'); return release() },
  }
  return { calls, native, messages, run: (isCurrent, beforePointerInput) =>
    client.runPointer({ native, signal: controller.signal, isCurrent, beforePointerInput }) }
}

const sequence = ['move', 'mouse_down:left', 'mouse_down:right', 'scroll', 'mouse_up:left', 'mouse_up:right']
test('Dexter rechecks task ownership after waiting for speech before the first move', async () => {
  const f = fixture(() => assert.fail('stale pointer input'))
  const entered = Promise.withResolvers(), wait = Promise.withResolvers()
  let current = true
  const run = f.run(() => current, () => { entered.resolve(); return wait.promise })
  await entered.promise
  assert.deepEqual(f.calls, [])
  current = false
  wait.resolve()
  assert.equal((await run).status, 'aborted')
  assert.deepEqual(f.calls, [])
})

test('Dexter lets an existing drag move and release when no candidate arrives', async () => {
  const f = fixture(() => ({ ok: true }))
  f.messages[1].rows = [[.7, .7, 1, 0, 0], [.8, .8, 0, 0, 0]]
  const checks = []
  const result = await f.run(undefined, () => { checks.push(f.calls.length) })
  assert.equal(result.ok, true)
  assert.deepEqual(checks, [0, 1, 2])
  assert.deepEqual(f.calls, ['move', 'mouse_down:left', 'move', 'mouse_up:left', 'end'])
})

for (const next of ['second button', 'scroll', 'drag move']) {
  test('Dexter releases immediately instead of sending ' + next + ' during a candidate', { timeout: 1500 }, async () => {
    const f = fixture(() => ({ ok: true }))
    if (next === 'scroll') f.messages[1].rows = [[.7, .7, 1, 0, 1]]
    if (next === 'drag move') f.messages[1].rows = [[.7, .7, 1, 0, 0], [.8, .8, 1, 0, 0], [.9, .9, 0, 0, 0]]
    const result = await f.run(undefined, () => f.calls.length === 2 ? new Promise(() => {}) : null)
    assert.equal(result.ok, false)
    assert.equal(result.status, 'aborted')
    assert.deepEqual(f.calls, ['move', 'mouse_down:left', 'release', 'end'])
  })
}

for (const [index, action] of sequence.entries()) {
  test(`Dexter stops playback on failed ${action} even if the model claims completion`, async () => {
    const f = fixture(n => n === index + 1 ? { ok: false, error: 'input_guard_expired' } : { ok: true })
    const result = await f.run()
    assert.equal(result.ok, false)
    assert.equal(result.error, 'input_guard_expired')
    assert.deepEqual(f.calls, [...sequence.slice(0, index + 1), 'release', 'end'])
  })
}

test('Dexter reports missing acknowledgement and unconfirmed cleanup', async () => {
  const f = fixture(() => undefined, async () => ({ ok: false }))
  const result = await f.run()
  assert.equal(result.error, 'input_unconfirmed')
  assert.equal(result.released, false)
  assert.deepEqual(f.calls, ['move', 'release', 'end'])
})

test('Dexter releases held buttons on mid-row cancellation', async () => {
  const f = fixture((n, controller) => {
    if (n === 2) controller.abort()
    return { ok: true }
  })
  assert.equal((await f.run()).status, 'aborted')
  assert.deepEqual(f.calls, ['move', 'mouse_down:left', 'release', 'end'])
})

for (const fallback of [false, true]) {
  test('Dexter stops after replacement during the second mouse_down with ' +
    (fallback ? 'fallback cleanup' : 'releaseInputs'), async () => {
    let current = true
    const entered = Promise.withResolvers()
    const blocked = Promise.withResolvers()
    const f = fixture(n => {
      if (n !== 3) return { ok: true }
      entered.resolve()
      return blocked.promise
    })
    if (fallback) delete f.native.releaseInputs
    const run = f.run(() => current)
    await entered.promise
    current = false
    blocked.resolve({ ok: true })
    assert.equal((await run).status, 'aborted')
    assert.deepEqual(f.calls, ['move', 'mouse_down:left', 'mouse_down:right'])
    assert.deepEqual(f.messages, [{ type: 'session_ended' }])
  })
}

test('Dexter fallback cleanup releases every held button when releaseInputs is unavailable', async () => {
  const f = fixture((n, controller) => {
    if (n === 3) controller.abort()
    return { ok: true }
  })
  delete f.native.releaseInputs
  const result = await f.run()
  assert.equal(result.status, 'aborted')
  assert.deepEqual(f.calls, ['move', 'mouse_down:left', 'mouse_down:right', 'mouse_up:left', 'mouse_up:right', 'end'])
})

test('Dexter fallback cleanup stops before the next mouse_up after task replacement', async () => {
  let current = true
  const entered = Promise.withResolvers()
  const blocked = Promise.withResolvers()
  const f = fixture(n => {
    if (n !== 4) return { ok: true }
    entered.resolve()
    return blocked.promise
  })
  f.messages[1].rows = [[.7, .7, 1, 1, 0]]
  delete f.native.releaseInputs
  const run = f.run(() => current)
  await entered.promise
  current = false
  blocked.resolve({ ok: true })
  const result = await run
  assert.equal(result.status, 'aborted')
  assert.deepEqual(f.calls, ['move', 'mouse_down:left', 'mouse_down:right', 'mouse_up:left'])
  assert.deepEqual(f.messages, [{ type: 'session_ended' }])
})

test('Dexter never resumes cleanup after an ownership check throws', async () => {
  let checkFails = false
  const f = fixture(n => {
    if (n === 3) checkFails = true
    return { ok: true }
  })
  const result = await f.run(() => {
    if (checkFails) {
      checkFails = false
      throw new Error('lost pointer owner')
    }
    return true
  })
  assert.equal(result.status, 'aborted')
  assert.deepEqual(f.calls, ['move', 'mouse_down:left', 'mouse_down:right'])
})

test('Dexter closes the session and propagates transport errors', async () => {
  const f = fixture(() => { throw new Error('disconnected') })
  await assert.rejects(f.run(), /disconnected/)
  assert.deepEqual(f.calls, ['move', 'release', 'end'])
})

test('Dexter isolates pending session_end and ignores late socket events during the next run', async () => {
  const sockets = []
  const ending = Promise.withResolvers()
  const observing = Promise.withResolvers()
  let resume = false
  const calls = []
  class MockSocket extends EventTarget {
    constructor() {
      super()
      sockets.push(this)
      this.readyState = 1
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    reply(message) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
    }
    send(bytes) {
      const { type, session_id } = decodeMsgpack(bytes)
      if (type === 'config') this.reply({ type: 'server_config' })
      if (type === 'view') this.reply({ type: 'view_set' })
      if (type === 'session_begin') this.reply({ type: 'session_ready', session_id })
      if (type === 'obs') {
        if (this === sockets[0] || resume) this.reply({ type: 'actions', session_id, rows: [], step_status: 'complete' })
        else observing.resolve(session_id)
      }
      if (type === 'session_end') {
        if (this === sockets[0]) ending.resolve(session_id)
        else this.reply({ type: 'session_ended', session_id })
      }
    }
    close() { this.readyState = 3 }
  }
  const client = new DexterMotorClient({ WebSocketImpl: MockSocket })
  const native = {
    async capture() { return { ok: true, jpegBase64: '' } },
    async act(request) { calls.push(request); return { ok: true } },
  }
  const first = client.runPointer({ native })
  const oldId = await ending.promise
  const second = client.runPointer({ native })
  const newId = await observing.promise
  assert.equal(sockets.length, 2)
  assert.equal(sockets[0].readyState, 3)
  sockets[0].reply({ type: 'session_ended' })
  sockets[0].dispatchEvent(new Event('close'))
  sockets[1].reply({ type: 'actions', session_id: oldId, rows: [[.1, .2, 0, 0, 0]], step_status: 'complete' })
  sockets[1].reply({ type: 'actions', session_id: newId, rows: [[.8, .9, 0, 0, 0]], step_status: 'complete' })
  assert.equal((await first).status, 'aborted')
  assert.equal((await second).status, 'complete')
  assert.deepEqual(calls, [{ action: 'move', x: 800, y: 900 }])
  assert.equal(client.ws, sockets[1])
  assert.equal(client.waiters.length, 0)
  assert.equal(client.inbox.length, 0)
  resume = true
  assert.equal((await client.runPointer({ native })).status, 'complete')
  assert.equal(sockets.length, 2, 'reuse the second socket after its confirmed session end')
  client.close()
})

for (const fallback of [false, true]) {
  test('Dexter rejects a negative release confirmation from ' + (fallback ? 'mouse_up' : 'releaseInputs'), async () => {
    const negative = { ok: true, released: false }
    const f = fixture((n, controller) => {
      if (n === 2) controller.abort()
      return n === 3 ? negative : { ok: true }
    }, async () => negative)
    if (fallback) delete f.native.releaseInputs
    const result = await f.run()
    assert.equal(result.ok, false)
    assert.equal(result.status, 'failed')
    assert.equal(result.error, 'input_release_failed')
    assert.equal(result.released, false)
    assert.deepEqual(f.calls, ['move', 'mouse_down:left', fallback ? 'mouse_up:left' : 'release', 'end'])
  })
}
