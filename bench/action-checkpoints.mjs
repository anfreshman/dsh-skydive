/**
 * Offline experiment using the real engine and a scripted model and desktop.
 * Usage: node bench/action-checkpoints.mjs
 */
import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'

import { SkydiveEngine } from '../lib/engine.js'

export const actionCheckpointModes = ['fixed4', 'fixed8', 'checkpoints8']
const staticValues = { Name: 'Amber', City: 'Cedar', Team: 'Quartz', Color: 'Indigo' }

const control = (id, n, x, y, r = 'edit') => ({ id, n, x, y, r })
const staticControls = Object.keys(staticValues).map((name, i) => control(i + 1, name, 120, 120 + i * 100))
const beforeSubmit = [
  control(1, 'Name', 120, 120),
  control(2, 'Continue', 120, 220, 'button'),
  control(3, 'Code', 120, 320),
]
const beforeLink = beforeSubmit.map((el) => el.n === 'Continue' ? { ...el, r: 'Hyperlink' } : el)
const afterSubmit = [
  control(3, 'Unrelated note', 120, 320),
  control(4, 'Code', 420, 420),
]

class MockDesktop extends EventEmitter {
  constructor(scenario, { failEnterOnce, linkSubmit }) {
    super()
    this.page = scenario === 'static' ? 'static' : 'start'
    this.failEnterOnce = failEnterOnce
    this.linkSubmit = linkSubmit
    this.values = Object.create(null)
    this.focus = ''
    this.revision = 0
    this.lastCapture = -1
    this.captures = 0
    this.wrongWrites = 0
    this.events = []
  }

  get controls() {
    if (this.page === 'static') return staticControls
    if (this.page === 'start') return this.linkSubmit ? beforeLink : beforeSubmit
    return afterSubmit
  }

  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async fastHash() { return { ok: true, hash: String(this.revision), hammingDiff: 0 } }
  async dispose() {}

  async capture({ includeZoom }) {
    this.captures++
    const changed = this.lastCapture !== this.revision
    this.lastCapture = this.revision
    this.events.push({ kind: 'capture', page: this.page })
    // Encode a frozen snapshot into the image slot so the mock model only reads
    // information available on the frame sent by the engine.
    const image = Buffer.from(JSON.stringify({
      page: this.page,
      focus: this.focus,
      values: this.values,
    }))
    return {
      ok: true,
      frameGen: 1, // The monitor geometry stays fixed across screens.
      captureTs: Date.now(),
      hash: String(this.revision),
      hammingDiff: changed ? 12 : 0,
      changedPixels: changed ? 120 : 0,
      jpegBase64: image.toString('base64'),
      bytes: image.length,
      width: 1024,
      height: 640,
      hasZoom: Boolean(includeZoom),
      foreground: {
        process: 'mock-app',
        title: 'Mock worksheet', // The window title stays fixed across screens.
        focusName: this.focus,
        focusText: this.values[this.focus] || '',
        focusRole: this.focus === 'Continue' ? 'button' : 'edit',
        focusIsPassword: false,
      },
      elements: this.controls.map((el) => ({ ...el, val: this.values[el.n] || '' })),
    }
  }

  async act(payload) {
    this.events.push({ kind: 'action', page: this.page, ...payload })
    if (payload.action === 'move') return { ok: true }
    if (payload.action === 'click') {
      this.focus = this.controls.find(({ x, y }) => payload.x === x && payload.y === y)?.n || ''
      if (this.linkSubmit && this.focus === 'Continue') {
        this.page = 'details'
        this.focus = ''
      }
    } else if (payload.action === 'type' || payload.action === 'type_delta') {
      if (!this.focus || this.focus === 'Continue') return { ok: false, error: 'not_an_input' }
      this.values[this.focus] = (this.values[this.focus] || '') + payload.text
      if (this.focus === 'Unrelated note') this.wrongWrites++
      if (payload.enter && this.page === 'start') {
        this.page = 'details'
        this.focus = ''
      }
    } else if (payload.action === 'key' && payload.combo === 'enter' && this.focus === 'Continue') {
      if (this.failEnterOnce) {
        this.failEnterOnce = false
        return { ok: false, error: 'mock_key_dispatch_failed' }
      }
      this.page = 'details'
      this.focus = ''
    } else {
      return { ok: false, error: 'unexpected_mock_action' }
    }
    this.revision++
    return { ok: true }
  }
}

function scriptedReply(frame, { optimistic, replanAfterSubmit, combinedSubmit, linkSubmit }) {
  if (frame.page === 'static') {
    const work = Object.entries(staticValues).flatMap(([name, value], i) => (
      frame.values[name] === value ? [] : [`c #${i + 1}\n`, `t ${value}\n`]
    ))
    return work.length ? work : ['done verified four fields\n']
  }
  if (frame.page === 'start') {
    return [
      ...(combinedSubmit
        ? ['c #1\n', 'te Amber\n']
        : [
            ...(frame.values.Name === 'Amber' ? [] : ['c #1\n', 't Amber\n']),
            ...(frame.focus === 'Continue' ? [] : ['c #2\n']),
            ...(linkSubmit ? [] : ['k enter\n']),
          ]),
      // The stale click is deliberately split to exercise speculative movement.
      'c #3 ', '\n', 't ce', 'dar\n',
      ...(replanAfterSubmit ? ['replan obsolete model instruction\n'] : []),
      ...(optimistic ? ['done optimistic completion\n'] : []),
    ]
  }
  if (frame.values.Code !== 'cedar') return ['c #4\nt cedar\n']
  return ['done verified code\n']
}

export async function runActionCheckpointCase(mode, scenario, options = {}) {
  if (!actionCheckpointModes.includes(mode)) throw new RangeError(`Unknown mode: ${mode}`)
  if (!['static', 'dynamic'].includes(scenario)) throw new RangeError(`Unknown scenario: ${scenario}`)
  const native = new MockDesktop(scenario, options)
  const modelPages = []
  const checkpointNotices = []
  const engine = new SkydiveEngine({}, {
    native,
    config: {
      mode: 'external',
      maxActionsPerStep: options.maxActionsPerStep ?? (mode === 'fixed4' ? 4 : 8),
      ...(mode === 'checkpoints8' ? { actionCheckpoints: true } : {}),
      prewarmOnLoad: false,
      verifyBeforeDone: false,
      showOverlayHud: false,
      postActionSettleMs: 20,
      maxSettleWaitMs: 20,
      clickToTypeSettleMs: 0,
      maxSteps: options.maxSteps ?? 6,
    },
    async streamImpl({ turns, onTextDelta }) {
      const frame = JSON.parse(turns[0].jpegBuffer.toString())
      modelPages.push(frame.page)
      checkpointNotices.push(/^ACTION_CHECKPOINT:/m.test(turns[0].text))
      const chunks = scriptedReply(frame, options)
      for (const chunk of chunks) onTextDelta(chunk)
      return { text: chunks.join(''), ttftMs: 0, totalMs: 0 }
    },
  })
  try {
    const result = await engine.runToCompletion(scenario === 'static' ? 'Fill the mock worksheet.' : 'Fill the mock two-page form.')
    const expected = scenario === 'static' ? staticValues : { Name: 'Amber', Code: 'cedar' }
    const verified = result.status === 'completed' && result.summary.startsWith('verified ') &&
      Object.entries(expected).every(([name, value]) => native.values[name] === value)
    return {
      scenario, mode, success: verified && native.wrongWrites === 0, verified,
      steps: modelPages.length, captures: native.captures, wrongWrites: native.wrongWrites,
      values: { ...native.values }, modelPages, checkpointNotices, summary: result.summary, status: result.status,
      events: native.events, history: result.history,
    }
  } finally {
    await engine.dispose()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = []
  const scenarios = [
    { label: 'static form', scenario: 'static' },
    { label: 'dynamic, Enter 4th', scenario: 'dynamic' },
    { label: 'dynamic, type+Enter 2nd', scenario: 'dynamic', options: { combinedSubmit: true } },
  ]
  for (const { label, scenario, options } of scenarios) {
    for (const mode of actionCheckpointModes) {
      const { success, steps, captures, wrongWrites } = await runActionCheckpointCase(mode, scenario, options)
      results.push({ scenario: label, mode, success, steps, captures, wrongWrites })
    }
  }
  console.table(results)
}
