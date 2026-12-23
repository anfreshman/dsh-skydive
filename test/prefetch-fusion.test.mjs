import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'

class FakeNative extends EventEmitter {
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async fastHash() { return { ok: true, hash: 'h1', hammingDiff: 0, frameGen: 1 } }
  async capture() { return { ok: true, hash: 'h1', hammingDiff: 0, jpegBase64: '', captureTs: Date.now() } }
  async dispose() {}
}

function makeEngine(native) {
  return new SkydiveEngine({}, { native })
}

const cfg = (patch = {}) => ({
  maxWidth: 1280, jpegQuality: 68, includeUia: true, includeSom: true,
  postActionSettleMs: 20, maxSettleWaitMs: 200, mode: 'external', ...patch,
})

test('fused settle+prefetch reuses the first full capture when the screen already changed (no fastHash)', async () => {
  let captures = 0, hashes = 0
  const native = new FakeNative()
  native.fastHash = async () => { hashes++; return { ok: true, hash: 'h2', hammingDiff: 9, frameGen: 1 } }
  native.capture = async (opts) => {
    captures++
    return {
      ok: true, hash: 'h2', hammingDiff: 9, changedPixels: 20, width: 1280, height: 720, bytes: 100,
      jpegBase64: Buffer.from('next-frame').toString('base64'), captureTs: Date.now(), hasZoom: Boolean(opts?.includeZoom),
    }
  }
  const engine = makeEngine(native)
  const t0 = performance.now()
  const out = await engine._settleAndPrefetchFrame(cfg(), new AbortController().signal, { prevHash: 'h1', includeZoom: false })
  const dt = performance.now() - t0
  assert.equal(out.cap.hash, 'h2')
  assert.equal(captures, 1)
  assert.equal(hashes, 0)
  assert.ok(dt >= 15 && dt < 160, 'only the base settle should be waited, took ' + dt.toFixed(1))
  await engine.dispose()
})

test('fused settle+prefetch polls fastHash only when the first capture is unchanged; reuses first capture if it never changes', async () => {
  // Case A: first capture unchanged, then fastHash sees a change -> exactly one extra full capture.
  let captures = 0, hashes = 0
  const nativeA = new FakeNative()
  nativeA.capture = async () => {
    captures++
    const changed = captures > 1
    return {
      ok: true, hash: changed ? 'h2' : 'h1', hammingDiff: changed ? 9 : 0,
      changedPixels: changed ? 20 : 0, width: 1280, height: 720, bytes: 100,
      jpegBase64: Buffer.from('f' + captures).toString('base64'), captureTs: Date.now(),
    }
  }
  nativeA.fastHash = async () => { hashes++; return { ok: true, hash: 'h2', hammingDiff: 6, frameGen: 1 } }
  const engineA = makeEngine(nativeA)
  const outA = await engineA._settleAndPrefetchFrame(cfg(), new AbortController().signal, { prevHash: 'h1' })
  assert.equal(outA.cap.hash, 'h2')
  assert.equal(captures, 2)
  assert.equal(hashes, 1)
  await engineA.dispose()

  // Case B: never changes -> fastHash polling only, first full capture reused (no extra full capture).
  let capturesB = 0, hashesB = 0
  const nativeB = new FakeNative()
  nativeB.capture = async () => {
    capturesB++
    return {
      ok: true, hash: 'h1', hammingDiff: 0, changedPixels: 0, width: 1280, height: 720, bytes: 100,
      jpegBase64: Buffer.from('same').toString('base64'), captureTs: Date.now(),
    }
  }
  nativeB.fastHash = async () => { hashesB++; return { ok: true, hash: 'h1', hammingDiff: 0, frameGen: 1 } }
  const engineB = makeEngine(nativeB)
  const outB = await engineB._settleAndPrefetchFrame(cfg({ maxSettleWaitMs: 65 }), new AbortController().signal, { prevHash: 'h1' })
  assert.equal(outB.cap.hash, 'h1')
  assert.equal(capturesB, 1)
  assert.ok(hashesB >= 1, 'should poll fastHash after the unchanged first capture')
  await engineB.dispose()
})
