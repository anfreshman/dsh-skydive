import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  computeAdaptiveCropSizes,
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

test('computeAdaptiveCropSizes scales cleanly across 1080p, 4K, and 6K displays', () => {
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

test('parseGroundingPoint supports Skydive DSL, tags, JSON, bbox_2d, unit floats, and pixel coords', () => {
  assert.deepEqual(parseGroundingPoint('c 748 316'), { x: 748, y: 316 })
  assert.deepEqual(parseGroundingPoint('<point>612, 387</point>'), { x: 612, y: 387 })
  assert.deepEqual(parseGroundingPoint('click(450, 220)'), { x: 450, y: 220 })
  assert.deepEqual(parseGroundingPoint('{"x": 300, "y": 400}'), { x: 300, y: 400 })
  assert.deepEqual(parseGroundingPoint('{"bbox_2d": [200, 100, 400, 300]}'), { x: 300, y: 200 })
  assert.deepEqual(parseGroundingPoint('(0.5, 0.25)'), { x: 500, y: 250 })
  assert.deepEqual(parseGroundingPoint('(960, 540)', { imgW: 1920, imgH: 1080, coordMode: 'pixel' }), { x: 500, y: 500 })
  assert.equal(parseGroundingPoint('[-1, -1]'), null)
  assert.equal(parseGroundingPoint('no coords here'), null)

  assert.deepEqual(parseCommandLine('z 748 316 filter icon'), { a: 'zoom_click', x: 748, y: 316, m: 'filter icon' })
  assert.deepEqual(parseCommandLine('g Settings gear icon'), { a: 'ground_click', m: 'Settings gear icon' })
  assert.equal(formatActionShort({ a: 'zoom_click', x: 748, y: 316, m: 'filter icon' }), 'zoom_click(748,316,"filter icon")')
  assert.equal(formatActionShort({ a: 'ground_click', m: 'Settings gear' }), 'ground_click("Settings gear")')
})

test('groundWithExternalModel calls OpenAI-compatible grounding endpoint cleanly', async () => {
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

test('Engine executes pure-DS progressive 2-stage crop-zoom (z) with anti-drift guard and safety brake', async () => {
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
        return cropCallIdx === 1 ? 'c 750 250' : 'c 520 480'
      }
      if (target === 'payment button') return { x: 900, y: 900 }
      return { x: 320, y: 410 }
    },
  })

  const snap = await engine.runToCompletion('精准点击滤镜并导出')
  assert.equal(snap.status, 'completed')
  assert.equal(fakeNative.crops.length, 2)
  assert.equal(fakeNative.crops[0].size, 512)
  assert.equal(fakeNative.crops[1].size, 269)
  assert.equal(fakeNative.crops[1].resizeTo, 512)

  const clicks = fakeNative.actions.filter((a) => a.action === 'click')
  assert.equal(clicks.length, 2)
  assert.ok(Math.abs(clicks[0].x - 570) <= 2)
  assert.ok(Math.abs(clicks[0].y - 377) <= 2)
  assert.equal(clicks[1].x, 320)
  assert.equal(clicks[1].y, 410)
  assert.ok(snap.history.some((h) => h.kind === 'batch_held' && h.error === 'safety_blocked:payment'))
  await engine.dispose()
})

test('zoom_click returning none holds batch with zero misclick and injects ZOOM_TARGET_NOT_IN_CROP', async () => {
  const fakeNative = new FakeNative()
  const prompts = []
  const calls = [
    [{ type: 'text-delta', text: 'z 715 240 body tab\nt SHOULD_NOT_TYPE\n' }],
    [{ type: 'text-delta', text: 'done recovered\n' }],
  ]
  let idx = 0
  const ctx = {
    attachments: { async saveImage() { return { attachmentId: 'a1' } } },
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream({ messages }) {
        const lastPart = messages[0]?.content?.at?.(-1)
        prompts.push(typeof lastPart === 'string' ? lastPart : String(lastPart?.text || ''))
        for (const ch of calls[Math.min(idx++, calls.length - 1)]) yield ch
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }
  const engine = new SkydiveEngine(ctx, {
    native: fakeNative,
    config: { cropZoomSize: 512, progressiveCropZoom: true, maxSteps: 6 },
    grounderImpl: async ({ kind }) => (kind === 'crop_zoom' ? 'none' : null),
  })
  const snap = await engine.runToCompletion('点击 Body 标签页')
  assert.equal(snap.status, 'completed')
  assert.equal(fakeNative.actions.length, 0, 'Must NOT click or type when target is absent from crop')
  assert.ok(snap.history.some((h) => h.kind === 'batch_held' && h.error === 'target_not_in_crop'))
  assert.match(prompts[1], /ZOOM_TARGET_NOT_IN_CROP/)
  await engine.dispose()
})

test('FORBIDDEN_BOTH_CLICK_AND_ZOOM_BLOCKED stops contradicting itself and REPEATED_TYPE_WARNING catches stuck cell typing', async () => {
  let stepNum = 0
  const prompts = []
  const fakeNative = new FakeNative()
  fakeNative.fastHash = async () => ({ ok: true, hash: 'h0', hammingDiff: 0, frameGen: 1 })
  fakeNative.capture = async () => {
    stepNum++
    return {
      ok: true,
      frameGen: stepNum,
      hash: 'h0',
      hammingDiff: 0,
      changedPixels: 0,
      width: 1280,
      height: 720,
      bytes: 128,
      jpegBase64: Buffer.from('fake-full').toString('base64'),
      cursor: { x: 500, y: 500 },
      foreground: { process: 'Postman', title: 'Postman', focusIsPassword: false },
      elements: [{ id: 1, r: 'Button', n: stepNum <= 4 ? 'static-btn' : `hover-${stepNum}`, x: 100, y: 100, pw: false }],
      captureTs: Date.now(),
    }
  }

  const calls = [
    [{ type: 'text-delta', text: 'z 860 250 Send button\n' }],
    [{ type: 'text-delta', text: 'z 860 250 Send button\n' }],
    [{ type: 'text-delta', text: 'c 530 390\nt status\n' }],
    [{ type: 'text-delta', text: 'c 530 390\nt status\n' }],
    [{ type: 'text-delta', text: 'done ok\n' }],
  ]
  let idx = 0
  const ctx = {
    attachments: { async saveImage() { return { attachmentId: 'a1' } } },
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream({ messages }) {
        const lastPart = messages[0]?.content?.at?.(-1)
        prompts.push(typeof lastPart === 'string' ? lastPart : String(lastPart?.text || ''))
        for (const ch of calls[Math.min(idx++, calls.length - 1)]) yield ch
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }
  const engine = new SkydiveEngine(ctx, {
    native: fakeNative,
    config: { cropZoomSize: 512, progressiveCropZoom: false, verifyBeforeDone: false, maxSteps: 8 },
    grounderImpl: async () => 'c 500 500',
  })
  const snap = await engine.runToCompletion('测试重复输入与重复zoom保护')
  assert.equal(snap.status, 'completed')
  assert.ok(prompts.some((p) => /FORBIDDEN_BOTH_CLICK_AND_ZOOM_BLOCKED/.test(p) && !/Use "z x y <target>"/.test(p.split('FORBIDDEN_BOTH_CLICK_AND_ZOOM_BLOCKED')[1].split('\n')[0])))
  assert.ok(prompts.some((p) => /REPEATED_TYPE_WARNING.*status/.test(p)))
  await engine.dispose()
})

test('Pressing Esc with small UI/pixel change clears stale failedClicks so valid UIA toolbar buttons are not deadlocked', async () => {
  let stepNum = 0
  const fakeNative = new FakeNative()
  fakeNative.fastHash = async () => ({ ok: true, hash: 'h0', hammingDiff: 0, frameGen: 1 })
  fakeNative.capture = async () => {
    stepNum++
    // Step 1-3: static 0px diff so (189,226) gets added to failedClicks
    // Step 4 (after Esc): small 24px menu-dismiss change + UIA update clears failedClicks
    const dismissed = stepNum >= 4
    return {
      ok: true,
      frameGen: stepNum,
      hash: dismissed ? 'h-esc' : 'h0',
      hammingDiff: dismissed ? 1 : 0,
      changedPixels: dismissed ? 24 : 0,
      width: 1280,
      height: 720,
      bytes: 128,
      jpegBase64: Buffer.from('fake-full').toString('base64'),
      cursor: { x: 500, y: 500 },
      foreground: { process: 'app', title: 'Editor', focusIsPassword: false },
      elements: [
        { id: 1, r: 'Button', n: dismissed ? '翻转-idle' : '翻转-open', x: 189, y: 226, pw: false },
      ],
      captureTs: Date.now(),
    }
  }
  const calls = [
    [{ type: 'text-delta', text: 'c 189 226\n' }],
    [{ type: 'text-delta', text: 'c 189 226\n' }],
    [{ type: 'text-delta', text: 'k esc\n' }],
    [{ type: 'text-delta', text: 'c #1\n' }],
    [{ type: 'text-delta', text: 'done flipped\n' }],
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
    config: { verifyBeforeDone: false, maxSteps: 8 },
  })
  const snap = await engine.runToCompletion('按 Esc 重置菜单后重新点击工具栏按钮')
  assert.equal(snap.status, 'completed')
  assert.equal(snap.history.some((h) => h.kind === 'blocked_repeat'), false, 'c #1 after Esc menu dismissal must NOT be blocked by stale failedClicks')
  assert.equal(fakeNative.actions.filter((a) => a.action === 'click').length, 3)
  await engine.dispose()
})

test('Windows Secure Desktop (UAC / Lock Screen) pauses immediately with zero LLM calls', async () => {
  let llmCalls = 0
  const fakeNative = new FakeNative()
  fakeNative.capture = async () => ({
    ok: true,
    frameGen: 1,
    hash: 'h0',
    hammingDiff: 0,
    changedPixels: 0,
    width: 1280,
    height: 720,
    bytes: 64,
    jpegBase64: Buffer.from('black').toString('base64'),
    cursor: { x: 500, y: 500 },
    foreground: { process: '', title: '', focusIsPassword: false, isElevated: false, isSecureDesktop: true },
    elements: [],
    captureTs: Date.now(),
  })
  const ctx = {
    attachments: { async saveImage() { return { attachmentId: 'a1' } } },
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream() {
        llmCalls++
        yield { type: 'text-delta', text: 'done never\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }
  const engine = new SkydiveEngine(ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('打开需要管理员权限的启动器')
  assert.equal(snap.status, 'paused_takeover')
  assert.equal(snap.preemptReason, 'windows_secure_desktop')
  assert.equal(llmCalls, 0, 'Must pause before burning any LLM calls on UAC/Lock Screen')
  await engine.dispose()
})

test('Live Windows native `crop` RPC supports both 1:1 native 512x512 and 2x upscaled tight 256->512 patches', { skip: process.platform !== 'win32' }, async () => {
  const bridge = new NativeBridge()
  try {
    await bridge.ensureStarted()
    const cropBudgetMs = process.env.CI ? 500 : 150
    const c1 = await bridge.crop({ x: 500, y: 500, size: 512, quality: 84 })
    assert.equal(c1.ok, true)
    assert.equal(c1.width, 512)
    assert.equal(c1.outWidth, 512)
    assert.ok(c1.bytes > 1000)
    assert.ok(c1.ms < cropBudgetMs, `Expected fast native crop <${cropBudgetMs}ms, got ${c1.ms}ms`)

    const c2 = await bridge.crop({ x: 500, y: 500, size: 256, resizeTo: 512, quality: 86 })
    assert.equal(c2.ok, true)
    assert.equal(c2.width, 256)
    assert.equal(c2.height, 256)
    assert.equal(c2.outWidth, 512)
    assert.equal(c2.outHeight, 512)
    assert.ok(c2.bytes > 1000)
    assert.ok(c2.ms < cropBudgetMs, `Expected fast native 2x crop <${cropBudgetMs}ms, got ${c2.ms}ms`)
  } finally {
    await bridge.dispose()
  }
})
