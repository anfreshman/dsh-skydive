import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  computeAdaptiveCropSizes,
  computeSquareCropRect,
  mapCropNormToScreenNorm,
  parseGroundingPoint,
  weightedMedoid,
  clusterProposals,
  groundWithExternalModel,
} from '../lib/grounder.js'
import { parseCommandLine, formatActionShort } from '../lib/protocol.js'
import { SkydiveEngine } from '../lib/engine.js'
import { NativeBridge } from '../lib/native-bridge.js'

class FakeNative extends EventEmitter {
  constructor() {
    super()
    this.actions = []
    this.crops = []
  }
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async fastHash() { return { ok: true, hash: `h-${Date.now()}`, hammingDiff: 12, frameGen: 1 } }
  async capture() {
    return {
      ok: true,
      frameGen: 1,
      hash: 'h1',
      hammingDiff: 20,
      changedPixels: 1000,
      width: 1280,
      height: 720,
      bytes: 128,
      jpegBase64: Buffer.from('fake-full').toString('base64'),
      cursor: { x: 500, y: 500 },
      foreground: { process: 'app', title: 'Pro App', focusIsPassword: false },
      elements: [{ id: 1, r: 'Button', n: '确认支付', x: 900, y: 900, pw: false }],
      captureTs: Date.now(),
    }
  }
  async crop({ x, y, size = 512, resizeTo = 0 }) {
    this.crops.push({ x, y, size, resizeTo })
    const rect = computeSquareCropRect(x, y, 1920, 1080, size)
    return {
      ok: true,
      ...rect,
      outWidth: resizeTo || rect.width,
      outHeight: resizeTo || rect.height,
      monitorW: 1920,
      monitorH: 1080,
      bytes: 96,
      jpegBase64: Buffer.from('fake-crop').toString('base64'),
      ms: 4.2,
    }
  }
  async act(payload) {
    this.actions.push(payload)
    return { ok: true, action: payload.action, ms: 2 }
  }
  async dispose() {}
}

test('computeAdaptiveCropSizes, weightedMedoid, and clusterProposals follow resolution-adaptive geometry', () => {
  const s1080 = computeAdaptiveCropSizes(1920, 1080)
  assert.equal(s1080.midCropPx, 538)
  assert.equal(s1080.midResizeTo, 0)
  assert.equal(s1080.tightCropPx, 269)
  assert.equal(s1080.tightResizeTo, 512)

  const s4k = computeAdaptiveCropSizes(3840, 2160)
  assert.equal(s4k.midCropPx, 1075)
  assert.equal(s4k.midResizeTo, 768)
  assert.equal(s4k.tightCropPx, 512)
  assert.equal(s4k.tightResizeTo, 0)

  const s6k = computeAdaptiveCropSizes(6016, 3384)
  assert.equal(s6k.midCropPx, 1280)
  assert.equal(s6k.midResizeTo, 768)

  // weightedMedoid rejects distant outlier vote
  const fused = weightedMedoid([
    { x: 100, y: 200, w: 1.0 },
    { x: 106, y: 204, w: 1.2 },
    { x: 850, y: 900, w: 1.0 },
  ], 20)
  assert.ok(Math.abs(fused.x - 103.3) < 1)
  assert.ok(Math.abs(fused.y - 202.2) < 1)

  // clusterProposals never averages distant UI buttons (>55px apart)
  const cls = clusterProposals([
    { x: 100, y: 100, w: 1.2 },
    { x: 120, y: 110, w: 1.0 },
    { x: 400, y: 100, w: 1.0 },
  ], 55)
  assert.equal(cls.length, 2)
  assert.equal(cls[0].members.length, 2)
  assert.equal(cls[1].members.length, 1)
})

test('computeSquareCropRect and mapCropNormToScreenNorm perform exact inverse projection and edge clamping', () => {
  const rect = computeSquareCropRect(500, 500, 1920, 1080, 512)
  assert.equal(rect.width, 512)
  assert.equal(rect.height, 512)
  assert.equal(rect.left, 704)
  assert.equal(rect.top, 284)

  const center = mapCropNormToScreenNorm(500, 500, rect, 1920, 1080)
  assert.equal(center.x, 500)
  assert.equal(center.y, 500)

  const tl = computeSquareCropRect(10, 10, 1920, 1080, 512)
  assert.equal(tl.left, 0)
  assert.equal(tl.top, 0)
  const br = computeSquareCropRect(995, 995, 1920, 1080, 512)
  assert.equal(br.left, 1920 - 512)
  assert.equal(br.top, 1080 - 512)
})

test('parseGroundingPoint supports Skydive DSL, UI-Venus/UI-TARS/Qwen tags, JSON, bbox_2d, unit floats, pixels, and [-1,-1] refusal', () => {
  assert.deepEqual(parseGroundingPoint('c 748 316'), { x: 748, y: 316 })
  assert.deepEqual(parseGroundingPoint('<point>612, 387</point>'), { x: 612, y: 387 })
  assert.deepEqual(parseGroundingPoint('click(450, 220)'), { x: 450, y: 220 })
  assert.deepEqual(parseGroundingPoint('{"x": 300, "y": 400}'), { x: 300, y: 400 })
  assert.deepEqual(parseGroundingPoint('{"bbox_2d": [200, 100, 400, 300]}'), { x: 300, y: 200 })
  assert.deepEqual(parseGroundingPoint('(0.5, 0.25)'), { x: 500, y: 250 })
  assert.deepEqual(parseGroundingPoint('(960, 540)', { imgW: 1920, imgH: 1080, coordMode: 'pixel' }), { x: 500, y: 500 })
  assert.deepEqual(parseGroundingPoint('[-1, -1]', { detectInfeasible: true }), { infeasible: true })
  assert.equal(parseGroundingPoint('[-1, -1]'), null)
  assert.equal(parseGroundingPoint('no coords here'), null)

  assert.deepEqual(parseCommandLine('z 748 316 filter icon'), { a: 'zoom_click', x: 748, y: 316, m: 'filter icon' })
  assert.deepEqual(parseCommandLine('g Settings gear icon'), { a: 'ground_click', m: 'Settings gear icon' })
  assert.equal(formatActionShort({ a: 'zoom_click', x: 748, y: 316, m: 'filter icon' }), 'zoom_click(748,316,"filter icon")')
  assert.equal(formatActionShort({ a: 'ground_click', m: 'Settings gear' }), 'ground_click("Settings gear")')
})

test('groundWithExternalModel supports generic OpenAI-compatible and official UI-Venus-2 user-only protocol with [-1,-1] refusal', async () => {
  let seenBody = null
  const out = await groundWithExternalModel({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5-vl:3b',
    jpegBase64: 'ZmFrZQ==',
    instruction: 'Click the Export button',
    fetchImpl: async (_url, init) => {
      seenBody = JSON.parse(init.body)
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '<point>812, 145</point>' } }] }
        },
      }
    },
  })
  assert.equal(out.ok, true)
  assert.equal(out.x, 812)
  assert.equal(out.y, 145)
  assert.equal(seenBody.model, 'qwen2.5-vl:3b')
  assert.equal(seenBody.enable_thinking, false)

  // Auto-detect UI-Venus-2 protocol (user-only message, chat_template_kwargs.enable_thinking=false, [-1,-1] refusal)
  let venusBody = null
  const vOk = await groundWithExternalModel({
    baseUrl: 'http://127.0.0.1:18400/v1',
    model: 'UI-Venus-2-9B',
    jpegBase64: 'ZmFrZQ==',
    instruction: 'Start from Current Slide.',
    fetchImpl: async (_url, init) => {
      venusBody = JSON.parse(init.body)
      return { ok: true, async json() { return { choices: [{ message: { content: '[413, 101]' } }] } } }
    },
  })
  assert.equal(vOk.ok, true)
  assert.equal(vOk.x, 413)
  assert.equal(vOk.y, 101)
  assert.equal(vOk.provider, 'ui-venus-local')
  assert.equal(venusBody.messages.length, 1)
  assert.equal(venusBody.messages[0].role, 'user')
  assert.equal(venusBody.chat_template_kwargs.enable_thinking, false)

  const vRefuse = await groundWithExternalModel({
    baseUrl: 'http://127.0.0.1:18400/v1',
    model: 'UI-Venus-2-9B',
    jpegBase64: 'ZmFrZQ==',
    instruction: 'Non-existent widget',
    fetchImpl: async () => ({
      ok: true,
      async json() { return { choices: [{ message: { content: '[-1, -1]' } }] } },
    }),
  })
  assert.equal(vRefuse.ok, false)
  assert.equal(vRefuse.infeasible, true)
})

test('Engine executes z (progressive 2-stage crop-zoom with anti-drift guard) and g (System-1 grounder) with safety brake', async () => {
  const fakeNative = new FakeNative()
  const calls = [
    [{ type: 'text-delta', text: 'z 500 500 tiny filter icon\n' }],
    [{ type: 'text-delta', text: 'g export button\n' }],
    [{ type: 'text-delta', text: 'g payment button\ndone finished\n' }],
  ]
  let idx = 0
  const ctx = {
    attachments: { async saveImage() { return { attachmentId: 'a1' } } },
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream() {
        for (const ch of calls[Math.min(idx++, calls.length - 1)]) yield ch
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }

  let cropCallIdx = 0
  const engine = new SkydiveEngine(ctx, {
    native: fakeNative,
    config: { cropZoomSize: 512, progressiveCropZoom: true },
    grounderImpl: async ({ kind, target }) => {
      if (kind === 'crop_zoom') {
        cropCallIdx++
        // Stage-2 (512px) refines to (750, 250); Stage-3 (269px -> 512px) nudges slightly to (520, 480) inside tight crop
        return cropCallIdx === 1 ? 'c 750 250' : 'c 520 480'
      }
      if (target === 'payment button') return { x: 900, y: 900 }
      return { x: 320, y: 410 }
    },
  })

  const snap = await engine.runToCompletion('精准点击滤镜并导出')
  assert.equal(snap.status, 'completed')
  // Progressive 2-stage crop executed: 512px mid crop -> 269px (resized 2x to 512px) tight crop
  assert.equal(fakeNative.crops.length, 2)
  assert.equal(fakeNative.crops[0].size, 512)
  assert.equal(fakeNative.crops[1].size, 269)
  assert.equal(fakeNative.crops[1].resizeTo, 512)

  const clicks = fakeNative.actions.filter((a) => a.action === 'click')
  assert.equal(clicks.length, 2)
  // Stage-2 mapped (567, 382), Stage-3 tight nudge (520, 480) stays right beside it within ~5px
  assert.ok(Math.abs(clicks[0].x - 570) <= 2)
  assert.ok(Math.abs(clicks[0].y - 377) <= 2)
  // g export button -> (320, 410)
  assert.equal(clicks[1].x, 320)
  assert.equal(clicks[1].y, 410)
  // g payment button blocked by safety brake
  assert.ok(snap.history.some((h) => h.kind === 'batch_held' && h.error === 'safety_blocked:payment'))
  await engine.dispose()
})

test('Live Windows native `crop` RPC supports both 1:1 native 512x512 and 2x upscaled tight 256->512 patches', async () => {
  const bridge = new NativeBridge()
  try {
    await bridge.ensureStarted()
    const c1 = await bridge.crop({ x: 500, y: 500, size: 512, quality: 84 })
    assert.equal(c1.ok, true)
    assert.equal(c1.width, 512)
    assert.equal(c1.outWidth, 512)
    assert.ok(c1.bytes > 1000)
    assert.ok(c1.ms < 100, `Expected fast native crop <100ms, got ${c1.ms}ms`)

    const c2 = await bridge.crop({ x: 500, y: 500, size: 256, resizeTo: 512, quality: 86 })
    assert.equal(c2.ok, true)
    assert.equal(c2.width, 256)
    assert.equal(c2.height, 256)
    assert.equal(c2.outWidth, 512)
    assert.equal(c2.outHeight, 512)
    assert.ok(c2.bytes > 1000)
    assert.ok(c2.ms < 100, `Expected fast native 2x crop <100ms, got ${c2.ms}ms`)
  } finally {
    await bridge.dispose()
  }
})
