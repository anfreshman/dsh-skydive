import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SkydiveEngine, DEFAULT_CONFIG } from '../lib/engine.js'
import { apply } from '../lib/index.js'

function makeNative() {
  return { on() {}, off() {}, async dispose() {}, async disarmGuard() {} }
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('prewarmModel sends one tiny thinking-off DSH request, dedupes calls, and records route', async () => {
  const calls = []
  const ctx = {
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream(options) {
        calls.push(options)
        yield { type: 'text-delta', text: 'OK' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(name) { return this[name] ?? null },
  }
  const engine = new SkydiveEngine(ctx, { native: makeNative() })
  assert.equal(DEFAULT_CONFIG.prewarmOnLoad, true)
  const p1 = engine.prewarmModel()
  const p2 = engine.prewarmModel()
  assert.equal(p1, p2)
  const res = await p1
  assert.equal(res.ok, true)
  assert.equal(res.status, 'ready')
  assert.equal(res.provider, 'deepseek-account')
  assert.equal(res.model, 'deepseek-flash')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].reasoningEffort, 'off')
  assert.equal(calls[0].maxTokens, 8)
  assert.equal(calls[0].temperature, 0)
  assert.equal(calls[0].messages.at(-1).content.at(-1).text, 'OK')
  assert.equal(engine.getPrewarmStatus().status, 'ready')
  await engine.prewarmModel()
  assert.equal(calls.length, 1)
})

test('prewarmModel times out quietly and aborts an in-flight stream', async () => {
  const calls = []
  const ctx = {
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream(options) {
        calls.push(options)
        await new Promise((resolve) => {
          if (options.signal.aborted) return resolve()
          options.signal.addEventListener('abort', resolve, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'aborted' } }
      },
    },
    get(name) { return this[name] ?? null },
  }
  const engine = new SkydiveEngine(ctx, { native: makeNative(), config: { prewarmTimeoutMs: 40 } })
  const t0 = Date.now()
  const res = await engine.prewarmModel()
  const dt = Date.now() - t0
  assert.equal(res.ok, false)
  assert.equal(res.status, 'timeout')
  assert.match(res.error, /timeout/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].signal.aborted, true)
  assert.ok(dt >= 30 && dt < 1000, `elapsed ${dt}ms`)
  assert.equal(engine.getPrewarmStatus().status, 'timeout')
})

test('prewarmModel reports failures without throwing and does not retry in a loop', async () => {
  let calls = 0
  const ctx = {
    llm: {
      listProviders() { return [] },
      async listModels() { return [] },
      async *stream() { calls++; throw new Error('provider down') },
    },
    get(name) { return this[name] ?? null },
  }
  const engine = new SkydiveEngine(ctx, { native: makeNative() })
  const res = await engine.prewarmModel()
  assert.equal(res.ok, false)
  assert.equal(res.status, 'failed')
  assert.match(res.error, /provider down/)
  assert.equal(calls, 1)
  assert.equal(engine.getPrewarmStatus().status, 'failed')
  const again = await engine.prewarmModel()
  assert.equal(again.status, 'failed')
  assert.equal(calls, 1)
})

test('prewarmModel also warms an external OpenAI-compatible endpoint', async () => {
  const bodies = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const engine = new SkydiveEngine({}, {
      native: makeNative(),
      config: { mode: 'external', externalBaseUrl: `http://127.0.0.1:${port}/v1`, externalModel: 'tiny-model' },
    })
    const res = await engine.prewarmModel()
    assert.equal(res.ok, true)
    assert.equal(res.status, 'ready')
    assert.equal(res.provider, 'external-http')
    assert.equal(res.model, 'tiny-model')
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].stream, true)
    assert.equal(bodies[0].max_tokens, 8)
    assert.equal(bodies[0].thinking.type, 'disabled')
    assert.equal(bodies[0].messages.at(-1).content.at(-1).text, 'OK')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('plugin apply starts one background prewarm on boot and records completion', async () => {
  const calls = []
  const ctx = {
    logger: { info() {} },
    effect(fn) { return fn() },
    tools: { register() { return () => {} } },
    webServer: { register() { return () => {} } },
    attachments: { async saveImage() { return { attachmentId: 'att-1' } } },
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream(options) { calls.push(options); yield { type: 'finish', reason: { kind: 'stop' } } },
    },
    get(name) { return this[name] ?? null },
  }
  const root = await mkdtemp(join(tmpdir(), 'skydive-prewarm-'))
  const native = makeNative()
  try {
    const plugin = apply(ctx, { root, native })
    await plugin.ready
    for (let i = 0; i < 50 && calls.length === 0; i++) await wait(5)
    assert.equal(calls.length, 1)
    const res = await plugin.engine.prewarmModel()
    assert.equal(res.ok, true)
    assert.equal(plugin.engine.getPrewarmStatus().status, 'ready')
    assert.equal(calls.length, 1)
    plugin.dispose()
    await wait(20)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
