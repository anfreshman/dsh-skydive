import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'
import { resolveDshRoute } from '../lib/llm-fast.js'

class FakeNative extends EventEmitter {
  constructor() { super(); this.actions = [] }
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async fastHash() { return { ok: true, hash: 'h' + Math.random(), hammingDiff: 8, frameGen: 1 } }
  async capture() {
    return {
      ok: true, frameGen: 1, hash: 'h1', hammingDiff: 10, changedPixels: 50,
      width: 1280, height: 720, bytes: 4096,
      jpegBase64: Buffer.from('fake-jpeg').toString('base64'),
      cursor: { x: 500, y: 500 },
      foreground: { process: 'app', title: 'Pro App', focusIsPassword: false },
      elements: [], captureTs: Date.now(),
    }
  }
  async act(payload) { this.actions.push(payload); return { ok: true, action: payload.action, ms: 1 } }
  async dispose() {}
}

test('explicit provider+model short-circuits DSH route discovery', async () => {
  let listed = 0, modeled = 0
  const ctx = { llm: {
    async listProviders() { listed++; return [{ id: 'deepseek-account' }] },
    async listModels() { modeled++; return [{ id: 'deepseek-flash' }] },
    async *stream() {},
  } }
  const route = await resolveDshRoute(ctx, { provider: 'pinned-provider', model: 'pinned-model' })
  assert.equal(route.provider, 'pinned-provider')
  assert.equal(route.model, 'pinned-model')
  assert.equal(listed, 0)
  assert.equal(modeled, 0)

  const statusRoute = await resolveDshRoute(ctx, {
    provider: 'pinned-provider',
    model: 'pinned-model',
    includeAvailableProviders: true,
  })
  assert.deepEqual(statusRoute.availableProviders, ['deepseek-account'])
  assert.equal(listed, 1)
  assert.equal(modeled, 0)
})

test('engine discovers the DSH route once per run and reuses it for every step', async () => {
  const native = new FakeNative()
  let listed = 0, modeled = 0
  const seen = []
  let idx = 0
  const replies = [
    [{ type: 'text-delta', text: 'c 400 300\n' }],
    [{ type: 'text-delta', text: 'te hello\n' }],
    [{ type: 'text-delta', text: 'done finished\n' }],
  ]
  const ctx = {
    attachments: { async saveImage() { return { attachmentId: 'img-1' } } },
    llm: {
      async listProviders() { listed++; return [{ id: 'deepseek-account' }] },
      async listModels() { modeled++; return [{ id: 'deepseek-flash' }] },
      async *stream(opts) {
        seen.push([opts.provider, opts.model, opts.reasoningEffort])
        for (const ch of replies[Math.min(idx++, replies.length - 1)]) yield ch
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }
  const engine = new SkydiveEngine(ctx, { native })
  const snap = await engine.runToCompletion('type hello')
  assert.equal(snap.status, 'completed')
  assert.equal(listed, 1)
  assert.equal(modeled, 1)
  assert.equal(seen.length, 3)
  for (const call of seen) assert.deepEqual(call, ['deepseek-account', 'deepseek-flash', 'off'])
  await engine.dispose()
})

test('each new run resets the pinned route (one discovery per run)', async () => {
  const native = new FakeNative()
  let listed = 0, modeled = 0
  const ctx = {
    attachments: { async saveImage() { return { attachmentId: 'img-1' } } },
    llm: {
      async listProviders() { listed++; return [{ id: 'deepseek-account' }] },
      async listModels() { modeled++; return [{ id: 'deepseek-flash' }] },
      async *stream() {
        yield { type: 'text-delta', text: 'done finished\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }
  const engine = new SkydiveEngine(ctx, { native })
  await engine.runToCompletion('finish')
  await engine.runToCompletion('finish again')
  assert.equal(listed, 2)
  assert.equal(modeled, 2)
  await engine.dispose()
})
