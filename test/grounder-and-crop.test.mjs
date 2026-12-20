import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  computeSquareCropRect,
  mapCropNormToScreenNorm,
  parseGroundingPoint,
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
  async crop({ x, y, size = 512 }) {
    this.crops.push({ x, y, size })
    const rect = computeSquareCropRect(x, y, 1920, 1080, size)
    return {
      ok: true,
      ...rect,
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

test('computeSquareCropRect and mapCropNormToScreenNorm perform exact inverse projection and edge clamping', () => {
  const rect = computeSquareCropRect(500, 500, 1920, 1080, 512)
  assert.equal(rect.width, 512)
  assert.equal(rect.height, 512)
  assert.equal(rect.left, 704)
  assert.equal(rect.top, 284)

  // 裁剪框中心 (500, 500) 必须无偏反算回屏幕中心 (500, 500)
  const center = mapCropNormToScreenNorm(500, 500, rect, 1920, 1080)
  assert.equal(center.x, 500)
  assert.equal(center.y, 500)

  // 屏幕角落边界限幅：不越界 <0 或 >W
  const tl = computeSquareCropRect(10, 10, 1920, 1080, 512)
  assert.equal(tl.left, 0)
  assert.equal(tl.top, 0)
  const br = computeSquareCropRect(995, 995, 1920, 1080, 512)
  assert.equal(br.left, 1920 - 512)
  assert.equal(br.top, 1080 - 512)
})

test('parseGroundingPoint supports Skydive DSL, UI-TARS/Qwen2.5-VL tags, JSON, bbox_2d, unit floats, and pixel coords', () => {
  assert.deepEqual(parseGroundingPoint('c 748 316'), { x: 748, y: 316 })
  assert.deepEqual(parseGroundingPoint('<point>612, 387</point>'), { x: 612, y: 387 })
  assert.deepEqual(parseGroundingPoint('click(450, 220)'), { x: 450, y: 220 })
  assert.deepEqual(parseGroundingPoint('{"x": 300, "y": 400}'), { x: 300, y: 400 })
  assert.deepEqual(parseGroundingPoint('{"bbox_2d": [200, 100, 400, 300]}'), { x: 300, y: 200 })
  assert.deepEqual(parseGroundingPoint('(0.5, 0.25)'), { x: 500, y: 250 })
  assert.deepEqual(parseGroundingPoint('(960, 540)', { imgW: 1920, imgH: 1080, coordMode: 'pixel' }), { x: 500, y: 500 })
  assert.equal(parseGroundingPoint('no coords here'), null)

  assert.deepEqual(parseCommandLine('z 748 316 filter icon'), { a: 'zoom_click', x: 748, y: 316, m: 'filter icon' })
  assert.deepEqual(parseCommandLine('g Settings gear icon'), { a: 'ground_click', m: 'Settings gear icon' })
  assert.equal(formatActionShort({ a: 'zoom_click', x: 748, y: 316, m: 'filter icon' }), 'zoom_click(748,316,"filter icon")')
  assert.equal(formatActionShort({ a: 'ground_click', m: 'Settings gear' }), 'ground_click("Settings gear")')
})

test('groundWithExternalModel calls OpenAI-compatible local System-1 grounding endpoint cleanly', async () => {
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
})

test('Engine executes z (Stage-2 1:1 crop-zoom) and g (System-1 grounder) with safety brake enforcement', async () => {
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

  const engine = new SkydiveEngine(ctx, {
    native: fakeNative,
    grounderImpl: async ({ kind, target }) => {
      if (kind === 'crop_zoom') return 'c 750 250'
      if (target === 'payment button') return { x: 900, y: 900 } // 命中高危控件「确认支付」应被安全刹车阻断！
      return { x: 320, y: 410 }
    },
  })

  const snap = await engine.runToCompletion('精准点击滤镜并导出')
  assert.equal(snap.status, 'completed')
  assert.equal(fakeNative.crops.length, 1)

  const clicks = fakeNative.actions.filter((a) => a.action === 'click')
  // 1) z 500 500 -> 512x512 裁切内 (750, 250) 精确反算：(704 + 0.75*511)/1919=567, (284 + 0.25*511)/1079=382
  assert.equal(clicks.length, 2)
  assert.equal(clicks[0].x, 567)
  assert.equal(clicks[0].y, 382)
  // 2) g export button -> (320, 410)
  assert.equal(clicks[1].x, 320)
  assert.equal(clicks[1].y, 410)
  // 3) g payment button -> 落入 (900,900) 确认支付按钮，被 safety_blocked:payment 拦截，未真正点击！
  assert.ok(snap.history.some((h) => h.kind === 'batch_held' && h.error === 'safety_blocked:payment'))
  await engine.dispose()
})

test('Live Windows native `crop` RPC captures 1:1 512x512 native square patch rapidly', async () => {
  const bridge = new NativeBridge()
  try {
    await bridge.ensureStarted()
    const c = await bridge.crop({ x: 500, y: 500, size: 512, quality: 82 })
    assert.equal(c.ok, true)
    assert.equal(c.width, 512)
    assert.equal(c.height, 512)
    assert.ok(c.bytes > 1000)
    assert.ok(c.ms < 100, `Expected fast native crop <100ms, got ${c.ms}ms`)
  } finally {
    await bridge.dispose()
  }
})
