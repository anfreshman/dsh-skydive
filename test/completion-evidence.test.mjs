import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'

class FormDesktop extends EventEmitter {
  constructor({ failFirstClick = false } = {}) {
    super()
    this.failFirstClick = failFirstClick
    this.value = ''
    this.focused = false
    this.revision = 0
    this.lastRevision = -1
    this.actions = []
  }

  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async dispose() {}

  async capture({ includeZoom } = {}) {
    const changed = this.lastRevision !== this.revision
    this.lastRevision = this.revision
    const image = Buffer.from(JSON.stringify({ value: this.value, focused: this.focused }))
    return {
      ok: true,
      frameGen: 1,
      captureTs: Date.now(),
      hash: String(this.revision),
      changedPixels: changed ? 60 : 0,
      hammingDiff: changed ? 8 : 0,
      jpegBase64: image.toString('base64'),
      bytes: image.length,
      hasZoom: Boolean(includeZoom),
      foreground: {
        process: 'fixture',
        title: 'Display name form',
        focusName: this.focused ? 'Display name' : '',
        focusText: this.focused ? this.value : '',
      },
      elements: [{ id: 1, r: 'Edit', n: 'Display name', x: 500, y: 260, w: 300, h: 50, val: this.value }],
    }
  }

  async act({ action, text }) {
    if (action === 'move' || action === 'wait') return { ok: true }
    if (action === 'click') {
      this.actions.push('click')
      if (this.failFirstClick) {
        this.failFirstClick = false
        return { ok: false, error: 'fixture_click_failed' }
      }
      this.focused = true
      this.revision++
      return { ok: true }
    }
    if (action === 'type' || action === 'type_delta') {
      this.actions.push(`type:${text}`)
      if (!this.focused) return { ok: false, error: 'fixture_no_focus' }
      this.value += text
      this.revision++
      return { ok: true }
    }
    return { ok: false, error: 'unexpected_fixture_action' }
  }
}

async function runFixture(replies, { failFirstClick, maxSteps = 6, reflect, plan, buildPlan } = {}) {
  const native = new FormDesktop({ failFirstClick })
  const modelFrames = []
  const auditFrames = []
  const goal = plan ? 'Open the form, fill Display name, verify the saved value.' : 'Set Display name to Amber.'
  const engine = new SkydiveEngine({}, {
    native,
    config: {
      mode: 'external',
      verifyCompletionEvidence: true,
      verifyBeforeDone: Boolean(reflect),
      maxSteps,
      showOverlayHud: false,
      prewarmOnLoad: false,
      postActionSettleMs: 20,
      maxSettleWaitMs: 20,
      clickToTypeSettleMs: 0,
    },
    ...(plan ? { planLlmImpl: buildPlan || (async () => JSON.stringify(plan)) } : {}),
    async streamImpl({ turns, onTextDelta }) {
      const frame = JSON.parse(turns[0].jpegBuffer.toString())
      const reply = replies[modelFrames.length]
      modelFrames.push(frame)
      const chunks = typeof reply === 'function' ? await reply(frame, turns[0].text) : reply
      if (!chunks) throw new Error('Unexpected extra model turn')
      for (const chunk of chunks) onTextDelta(chunk)
      return { text: chunks.join(''), ttftMs: 0, totalMs: 0 }
    },
    ...(reflect ? {
      async reflectLlmImpl(request) {
        const frame = JSON.parse(request.jpegBuffer.toString())
        auditFrames.push(frame)
        return JSON.stringify(reflect(frame))
      },
    } : {}),
  })
  try {
    const result = await engine.runToCompletion(goal)
    return { result, value: native.value, actions: native.actions, modelFrames, auditFrames }
  } finally {
    await engine.dispose()
  }
}

const write = ['c #1\n', 't Am', 'ber\n']
const verifyFilled = ({ value }) => value === 'Amber' ? ['done Display name verified\n'] : ['fail Display name missing\n']

test('completion evidence waits for a post-action frame before accepting a same-reply done', async () => {
  const { result, value, modelFrames, actions } = await runFixture([
    [...write, 'do', 'ne before seeing the result\n'],
    verifyFilled,
  ])
  assert.equal(result.status, 'completed')
  assert.equal(result.summary, 'Display name verified')
  assert.equal(value, 'Amber')
  assert.deepEqual(modelFrames.map(frame => frame.value), ['', 'Amber'])
  assert.deepEqual(actions, ['click', 'type:Amber'])
})

const plan = ['Enter the display name', 'Verify the saved value']

test('completion evidence does not apply a milestone claim to a plan added during the model turn', async () => {
  const build = Promise.withResolvers()
  const { result } = await runFixture([
    async (_frame, prompt) => {
      assert.doesNotMatch(prompt, /\[CURRENT\]/)
      build.resolve(JSON.stringify(plan))
      for (let i = 0; i < 6; i++) await Promise.resolve()
      return ['next a claim from the old prompt\n']
    },
  ], { maxSteps: 1, plan, buildPlan: () => build.promise })
  assert.deepEqual(result.plan, plan)
  assert.equal(result.planIdx, 0)
  assert.equal(result.status, 'failed')
  assert.ok(result.history.some(event => event.kind === 'completion_basis_changed'))
})

test('completion evidence never advances remaining milestones from a bare done, even at the step limit', async () => {
  const { result, modelFrames } = await runFixture([
    write,
    ['done incorrectly early\n'],
    (_frame, prompt) => {
      assert.match(prompt, /COMPLETION_DEFERRED: Further milestones remain/)
      return ['done incorrectly at the limit\n']
    },
  ], { maxSteps: 3, plan })
  assert.equal(modelFrames.length, 3)
  assert.equal(result.status, 'failed')
  assert.equal(result.planIdx, 0)
  assert.equal(result.history.filter(event => event.reason === 'remaining_plan').length, 2)
})

test('completion evidence cannot verify an unseen final milestone with next and done together', async () => {
  const { result } = await runFixture([
    write,
    ['next Amber entered\n', 'done before final verification\n'],
  ], { maxSteps: 2, plan })
  assert.equal(result.status, 'failed')
  assert.equal(result.planIdx, 1)
  assert.ok(result.history.some(event => event.reason === 'remaining_plan'))
})

test('completion evidence requires overall done after the final next', async () => {
  const replies = [
    write,
    ['next Amber entered\n'],
    ['next Amber verified\n'],
  ]
  const unconfirmed = await runFixture(replies, { maxSteps: 3, plan })
  assert.equal(unconfirmed.result.status, 'failed')
  assert.equal(unconfirmed.result.planIdx, plan.length)
  const confirmed = await runFixture([...replies, verifyFilled], { maxSteps: 4, plan })
  assert.equal(confirmed.result.status, 'completed')
  assert.equal(confirmed.result.planIdx, plan.length)
})

test('completion evidence rejects a done that contradicts an incomplete final milestone note', async () => {
  const { result } = await runFixture([
    write,
    ['next Amber entered\n'],
    ['next 文件名不对，需重命名\n', 'done despite unfinished work\n'],
  ], { maxSteps: 3, plan })
  assert.equal(result.status, 'failed')
  assert.equal(result.planIdx, 1)
  assert.ok(result.history.some(event => event.reason === 'incomplete_milestone_note'))
})

test('completion evidence never accepts a claim after the audit rejects it twice', async () => {
  const { result, auditFrames } = await runFixture([
    write,
    ['next Amber entered\n'],
    ...Array.from({ length: 3 }, () => ['done claim\n']),
  ], {
    maxSteps: 5,
    plan,
    reflect: () => ({ completed: false, reason: 'Value not saved', nextFix: 'Save the entered value' }),
  })
  assert.equal(auditFrames.length, 2)
  assert.equal(result.status, 'failed')
  assert.ok(result.history.some(event => event.reason === 'audit_budget_exhausted'))
})

test('completion evidence fails closed when an enabled auditor is unavailable', async () => {
  const { result } = await runFixture([
    write,
    ['next Amber entered\n'],
    verifyFilled,
  ], { maxSteps: 3, plan, reflect: () => null })
  assert.equal(result.status, 'failed')
  assert.ok(result.history.some(event => event.reason === 'audit_unavailable'))
})

test('completion evidence does not turn step-budget exhaustion into task success', async () => {
  const withoutClaim = await runFixture([write], { maxSteps: 1 })
  assert.equal(withoutClaim.value, 'Amber')
  assert.equal(withoutClaim.modelFrames.length, 1)
  assert.notEqual(withoutClaim.result.status, 'completed')

  const beforeObservation = await runFixture([[...write, 'done unobserved on final step\n']], { maxSteps: 1 })
  assert.equal(beforeObservation.value, 'Amber')
  assert.equal(beforeObservation.modelFrames.length, 1)
  assert.notEqual(beforeObservation.result.status, 'completed')
})

test('completion evidence rejects a same-reply done when a native failure holds the batch', async () => {
  const { result, value, actions, modelFrames } = await runFixture([
    [...write, 'done despite click failure\n'],
    ({ value }) => value ? ['fail unexpected write\n'] : write,
    verifyFilled,
  ], { failFirstClick: true })
  assert.equal(result.status, 'completed')
  assert.equal(result.summary, 'Display name verified')
  assert.equal(value, 'Amber')
  assert.deepEqual(modelFrames.map(frame => frame.value), ['', '', 'Amber'])
  assert.deepEqual(actions, ['click', 'click', 'type:Amber'])
})

test('completion audit uses the post-action frame after the last write', async () => {
  const { result, value, modelFrames, auditFrames } = await runFixture([
    ['c #1\n'],
    ['w 20\n'],
    ['w 20\n'],
    ['w 20\n'],
    ['t Amber\n', 'done before observing Amber\n'],
    verifyFilled,
  ], {
    maxSteps: 7,
    reflect: ({ value }) => value === 'Amber'
      ? { completed: true, reason: 'Amber is visible in Display name.' }
      : { completed: false, reason: 'Display name is empty.', nextFix: 'Fill Display name.' },
  })
  assert.equal(result.status, 'completed')
  assert.equal(result.summary, 'Display name verified')
  assert.equal(value, 'Amber')
  assert.deepEqual(modelFrames.map(frame => frame.value), ['', '', '', '', '', 'Amber'])
  assert.deepEqual(auditFrames, [{ value: 'Amber', focused: true }])
})
