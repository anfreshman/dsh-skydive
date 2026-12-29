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
const staticOverlappingControls = [
  { ...staticControls[0], w: 16, h: 16 },
  ...staticControls.slice(1),
  { ...control(5, 'Toolbar', 146, 129, 'Button'), w: 120, h: 100 },
]
const beforeSubmit = [
  control(1, 'Name', 120, 120),
  control(2, 'Continue', 120, 220),
  control(3, 'Code', 120, 320),
]
const beforeLink = beforeSubmit.map((el) => el.n === 'Continue' ? { ...el, r: 'Hyperlink' } : el)
const beforeCoordinateSubmit = beforeSubmit.map((el) => el.n === 'Continue' ? { ...el, r: 'Button', w: 110, h: 42 } : el)
// Inside the control rectangle, but beyond the engine's 36px near-center lookup.
const continueClick = { x: 155, y: 229 }
const afterSubmit = [
  control(3, 'Unrelated note', 120, 320),
  control(4, 'Code', 420, 420),
]

class MockDesktop extends EventEmitter {
  constructor(scenario, { failEnterOnce, linkSubmit, coordinateSubmit, slowSubmitMs, ignoreSubmit, overlappingControls, failCheckpointConfirmation }) {
    super()
    this.page = scenario === 'static' ? 'static' : 'start'
    this.failEnterOnce = failEnterOnce
    this.linkSubmit = linkSubmit
    this.coordinateSubmit = coordinateSubmit
    this.slowSubmitMs = slowSubmitMs || 0
    this.ignoreSubmit = ignoreSubmit
    this.overlappingControls = overlappingControls
    this.failCheckpointConfirmation = failCheckpointConfirmation
    this.checkpointSamples = 0
    this.transitionAt = null
    this.submitRequests = 0
    this.values = Object.create(null)
    this.focus = ''
    this.revision = 0
    this.lastCapture = -1
    this.captures = 0
    this.wrongWrites = 0
    this.events = []
  }

  get controls() {
    if (this.page === 'static') return this.overlappingControls ? staticOverlappingControls : staticControls
    if (this.page === 'start') {
      if (this.coordinateSubmit) return beforeCoordinateSubmit
      return this.linkSubmit ? beforeLink : beforeSubmit
    }
    return afterSubmit
  }

  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async fastHash() {
    this.updateDisplay()
    const changed = this.lastCapture !== this.revision
    return { ok: true, hash: String(this.revision), hammingDiff: changed ? 12 : 0 }
  }
  async dispose() {}

  enterDetails() {
    this.page = 'details'
    this.focus = ''
    this.transitionAt = null
    this.revision++
  }

  submit() {
    this.submitRequests++
    if (this.ignoreSubmit || this.failCheckpointConfirmation) return
    if (!this.slowSubmitMs) this.enterDetails()
    else if (this.transitionAt === null) this.transitionAt = performance.now() + this.slowSubmitMs
  }

  updateDisplay() {
    if (this.transitionAt !== null && performance.now() >= this.transitionAt) this.enterDetails()
  }

  async capture({ includeZoom, includeCheckpointSignals }) {
    this.updateDisplay()
    this.captures++
    if (this.failCheckpointConfirmation && includeCheckpointSignals && ++this.checkpointSamples === 2) {
      this.enterDetails()
      this.events.push({ kind: 'capture_failed', page: this.page })
      if (this.failCheckpointConfirmation === 'reject') throw new Error('mock_capture_failure')
      return { ok: false, error: 'mock_capture_failure' }
    }
    const changed = this.lastCapture !== this.revision
    this.lastCapture = this.revision
    this.events.push({ kind: 'capture', page: this.page })
    this.emit('capture')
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
        focusRole: this.controls.find(({ n }) => n === this.focus)?.r || '',
        focusIsPassword: false,
      },
      elements: this.controls.map((el) => ({ ...el, val: this.values[el.n] || '' })),
    }
  }

  async act(payload) {
    this.updateDisplay()
    this.events.push({ kind: 'action', page: this.page, ...payload })
    if (payload.action === 'move') return { ok: true }
    if (payload.action === 'wait') {
      const remaining = this.transitionAt === null ? payload.ms : this.transitionAt - performance.now()
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(payload.ms, remaining))))
      this.updateDisplay()
      return { ok: true }
    }
    if (payload.action === 'click') {
      this.focus = this.controls.find(({ x, y, w = 0, h = 0 }) => (
        Math.abs(payload.x - x) <= w / 2 && Math.abs(payload.y - y) <= h / 2
      ))?.n || ''
      if ((this.linkSubmit || this.coordinateSubmit) && this.focus === 'Continue') this.submit()
    } else if (payload.action === 'type' || payload.action === 'type_delta') {
      if (!this.focus || this.focus === 'Continue') return { ok: false, error: 'not_an_input' }
      // Identical labels on the two pages refer to different fields.
      const target = this.page === 'start' && this.focus === 'Code' ? 'Unrelated note' : this.focus
      this.values[target] = (this.values[target] || '') + payload.text
      if (target === 'Unrelated note') this.wrongWrites++
      if (payload.enter && this.page === 'start') {
        this.submit()
      }
    } else if (payload.action === 'key' && payload.combo === 'enter' && this.focus === 'Continue') {
      if (this.failEnterOnce) {
        this.failEnterOnce = false
        return { ok: false, error: 'mock_key_dispatch_failed' }
      }
      this.submit()
    } else {
      return { ok: false, error: 'unexpected_mock_action' }
    }
    this.revision++
    return { ok: true }
  }
}

function scriptedReply(frame, { optimistic, replanAfterSubmit, combinedSubmit, linkSubmit, coordinateSubmit, slowSubmitMs, ignoreSubmit, overlappingControls }) {
  if (frame.page === 'static') {
    const work = Object.entries(staticValues).flatMap(([name, value], i) => (
      frame.values[name] === value ? [] : [
        overlappingControls && i === 0 ? 'c 120 120\n' : `c #${i + 1}\n`,
        `t ${value}\n`,
      ]
    ))
    return work.length ? work : ['done verified four fields\n']
  }
  if (frame.page === 'start') {
    if (ignoreSubmit && frame.values.Name === 'Amber') return ['fail the submit never opened details\n']
    // In the delayed case, the script expects to have sent Enter by the time
    // Name is visible. Give the desktop time to respond before issuing it again.
    if (slowSubmitMs && frame.values.Name === 'Amber') return ['wait 100\n']
    return [
      ...(combinedSubmit
        ? ['c #1\n', 'te Amber\n']
        : [
            ...(frame.values.Name === 'Amber' ? [] : ['c #1\n', 't Amber\n']),
            ...(frame.focus === 'Continue' ? [] : [
              coordinateSubmit ? `c ${continueClick.x} ${continueClick.y}\n` : 'c #2\n',
            ]),
            ...(linkSubmit || coordinateSubmit ? [] : ['k enter\n']),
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
  const checkpointFrameNotices = []
  let staleAfterSubmitModels = 0
  let checkpointCapturedDuringStream = false
  const Engine = options.Engine ?? SkydiveEngine
  const engine = new Engine({}, {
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
      ...options.config,
    },
    async streamImpl({ turns, onTextDelta }) {
      const frame = JSON.parse(turns[0].jpegBuffer.toString())
      modelPages.push(frame.page)
      if (frame.page === 'start' && native.submitRequests) staleAfterSubmitModels++
      checkpointNotices.push(/^ACTION_CHECKPOINT:/m.test(turns[0].text))
      checkpointFrameNotices.push(/^CHECKPOINT_FRAME: (.*)$/m.exec(turns[0].text)?.[1] || '')
      const chunks = scriptedReply(frame, options)
      for (const chunk of chunks) {
        onTextDelta(chunk)
        if (options.gateStreamTail && chunk === 'k enter\n' && modelPages.length === 1) {
          // Keep the model stream open while the queued Enter and observation
          // execute. Bound the gate so a serial implementation can finish.
          checkpointCapturedDuringStream = await new Promise((resolve) => {
            const onCapture = () => {
              clearTimeout(timeout)
              resolve(true)
            }
            const timeout = setTimeout(() => {
              native.off('capture', onCapture)
              resolve(false)
            }, 1_000)
            native.once('capture', onCapture)
          })
        }
      }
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
      staleAfterSubmitModels, checkpointCapturedDuringStream,
      values: { ...native.values }, modelPages, checkpointNotices, checkpointFrameNotices,
      summary: result.summary, status: result.status,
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
    { label: 'dynamic, coordinate button 3rd', scenario: 'dynamic', options: { coordinateSubmit: true } },
    { label: 'dynamic, Enter + ~300ms redraw', scenario: 'dynamic', options: { slowSubmitMs: 300 } },
  ]
  for (const { label, scenario, options } of scenarios) {
    for (const mode of actionCheckpointModes) {
      const { success, steps, captures, wrongWrites, staleAfterSubmitModels } = await runActionCheckpointCase(mode, scenario, options)
      results.push({ scenario: label, mode, success, steps, captures, wrongWrites, staleAfterSubmitModels })
    }
  }
  console.table(results)
}
