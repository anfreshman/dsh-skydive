import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { NativeBridge } from '../lib/native-bridge.js'

class FakeChild extends EventEmitter {
  writes = []
  signals = []
  stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
  stderr = Object.assign(new EventEmitter(), { setEncoding() {} })
  stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: line => this.writes.push(JSON.parse(line)),
    end() { this.writable = false },
  })
  message(data) { this.stdout.emit('data', JSON.stringify(data) + '\n') }
  kill(signal) {
    this.signals.push(signal)
    this.killed = true
    return true
  }
}

function fixture(t, platform = 'win32') {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bridge = new NativeBridge({ platform })
  const children = []
  bridge._spawnNative = () => {
    const child = new FakeChild()
    children.push(child)
    return child
  }
  async function start() {
    const ready = bridge.ensureStarted()
    const child = children.at(-1)
    child.message({ event: 'ready', pid: children.length })
    await ready
    return child
  }
  return { bridge, children, start }
}

for (const platform of ['win32', 'darwin']) {
  test(`${platform}: concurrent disposal waits past shutdown ACK for native cleanup and exit`, async t => {
    const { bridge, children, start } = fixture(t, platform)
    const child = await start()
    const events = []
    bridge.on('preempt', () => events.push('preempt'))
    bridge.on('exit', () => events.push('exit'))
    const pending = assert.rejects(bridge.act({ action: 'type', text: 'sample' }), /disposed/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(bridge.pending.size, 1)
    const disposing = bridge.dispose()
    disposing.then(() => events.push('disposed'))
    assert.equal(bridge.dispose(), disposing)
    assert.deepEqual(child.writes.map(req => req.cmd), ['act', 'shutdown'])
    assert.equal(child.stdin.writable, false)
    await pending
    assert.equal(bridge.pending.size, 0)
    for (const { id } of child.writes) child.message({ id, ok: true })
    child.message({ event: 'preempt' })
    child.stdin.emit('error', new Error('EPIPE'))
    t.mock.timers.tick(1700)
    await assert.rejects(bridge.ping(), /已销毁/)
    assert.equal(children.length, 1)
    assert.deepEqual(events, [])
    assert.deepEqual(child.signals, [])
    child.emit('exit', 0, null)
    await disposing
    child.emit('close', 0, null)
    t.mock.timers.tick(10000)
    assert.deepEqual(events, ['exit', 'disposed'])
    assert.deepEqual(child.signals, [])
    assert.equal(bridge.proc, null)
    assert.equal(bridge.dispose(), disposing)
  })
}

test('shutdown timeout kills once, then waits for exit even after the kill signal', async t => {
  const { bridge, start } = fixture(t)
  const child = await start()
  let finished = false
  const disposing = bridge.dispose().then(() => { finished = true })
  t.mock.timers.tick(5999)
  assert.deepEqual(child.signals, [])
  t.mock.timers.tick(1)
  assert.deepEqual(child.signals, ['SIGKILL'])
  await Promise.resolve()
  assert.equal(finished, false)
  child.emit('exit', null, 'SIGKILL')
  await disposing
  t.mock.timers.tick(10000)
  assert.deepEqual(child.signals, ['SIGKILL'])
  assert.equal(bridge.proc, null)
})

test('disposal stays bounded when shutdown write fails and kill never produces exit', async t => {
  const { bridge, start } = fixture(t)
  const child = await start()
  child.stdin.write = () => { throw new Error('closed pipe') }
  const disposing = bridge.dispose()
  assert.equal(child.stdin.writable, false)
  t.mock.timers.tick(6000)
  t.mock.timers.tick(500)
  await disposing
  assert.deepEqual(child.signals, ['SIGKILL'])
  assert.equal(bridge.proc, null)
})

test('disposing while booting rejects waiting calls, ignores late ready and handles close without exit', async t => {
  const { bridge, children } = fixture(t)
  const waiting = assert.rejects(bridge.ping(), /disposed/)
  const child = children[0]
  const disposing = bridge.dispose()
  child.message({ event: 'ready', pid: 1 })
  await waiting
  assert.equal(bridge.readyInfo, null)
  child.emit('error', new Error('spawn failed'))
  child.emit('close', -1, null)
  await disposing
  t.mock.timers.tick(10000)
  assert.deepEqual(child.signals, [])
  assert.deepEqual(child.writes.map(req => req.cmd), ['shutdown'])
})

test('an old child cannot send a waiting action to a replacement or resolve its requests', async t => {
  const { bridge, children, start } = fixture(t)
  const first = await start()
  const stale = assert.rejects(bridge.act({ action: 'click' }), /stdin/)
  first.kill('SIGTERM')
  const stopping = assert.rejects(bridge.ensureStarted(), /正在退出/)
  assert.equal(children.length, 1)
  first.emit('exit', null, 'SIGTERM')
  const second = await start()
  await Promise.all([stale, stopping])
  assert.deepEqual(second.writes, [])
  const ping = bridge.ping()
  await new Promise(resolve => setImmediate(resolve))
  const [{ id }] = second.writes
  first.message({ event: 'ready', pid: 101 })
  first.message({ id, ok: false })
  first.stdout.emit('data', 'fragment')
  first.stdin.emit('error', new Error('EPIPE'))
  first.emit('close', null, 'SIGTERM')
  assert.equal(bridge.proc, second)
  assert.equal(bridge.readyInfo.pid, 2)
  assert.equal(bridge.pending.size, 1)
  second.message({ id, ok: true })
  assert.deepEqual(await ping, { id, ok: true })
  const disposing = bridge.dispose()
  second.emit('exit', 0, null)
  await disposing
})
