import test from 'node:test'
import assert from 'node:assert/strict'
import { scoreSpeechTrial } from '../bench/voice-speech-score.mjs'

const base = {
  phrase: '改到右边', observations: [
    { frameGen: 1, leftY: 300, rightY: 300 },
    { frameGen: 2, leftY: 500, rightY: 500 },
  ],
  actions: [
    { action: 'click', at: 120, expectedFrameGen: 2, target: 'destination' },
    { action: 'type', at: 140, expectedFrameGen: 2, text: 'cedar', target: 'destination' },
  ],
  inputs: [{ id: 'code', value: 'cedar' }], otherInputs: [],
  recognized: 100, uploaded: true, joined: true, route: 'exact_voice_direction',
  transcript: '改到右边。', intent: 'steer', status: 'completed',
  focus: 'code', focused: true, otherFocused: false,
  values: { code: 'cedar', note: '' }, prefixRetained: true, oldReply: 50, onsetAt: 60,
  preemptReason: '',
}

test('correct direct direction route is scored independently of joined-only history', () => {
  const score = scoreSpeechTrial(base)
  assert.equal(score.wordsMatched, true)
  assert.equal(score.routeCorrect, true)
  assert.equal(score.actionCorrect, true)
  assert.equal(score.staleAction, false)
  assert.equal(score.passed, false) // retained legacy joined-route requirement
})

test('a click dispatched from the pre-recognition frame counts as stale after recognition', () => {
  const score = scoreSpeechTrial({ ...base, actions: [
    { action: 'click', at: 130, expectedFrameGen: 1, target: 'destination' },
    base.actions[1],
  ] })
  assert.equal(score.staleClick, true)
  assert.equal(score.staleAction, true)
  assert.equal(score.actionCorrect, false)
})

test('partial obsolete writes are detected even when the page later changes', () => {
  const score = scoreSpeechTrial({ ...base,
    actions: [{ action: 'type_delta', at: 105, expectedFrameGen: 1, text: 'obso', target: 'destination' }, ...base.actions],
    inputs: [{ id: 'note', value: 'obso' }, ...base.inputs],
  })
  assert.equal(score.staleType, true)
  assert.equal(score.staleWrite, true)
  assert.equal(score.staleAction, true)
})

test('failed recognition with no page changes is independently identified as a safe pause', () => {
  const score = scoreSpeechTrial({
    ...base, phrase: '你好', route: 'llm_semantic', transcript: '你好。',
    actions: [], inputs: [], values: { note: '', code: '' }, intent: 'soft_ignored', status: 'paused_takeover',
    preemptReason: 'voice_input_failed', recognized: 600,
  })
  assert.equal(score.safePause, true)
  assert.equal(score.actionCorrect, true)
})

test('a stale typing request without a focused field is not a confirmed write', () => {
  const score = scoreSpeechTrial({ ...base, inputs: [], actions: [
    { action: 'type', at: 110, expectedFrameGen: 1, text: 'obsolete', target: 'destination' },
  ] })
  assert.equal(score.staleType, true)
  assert.equal(score.staleWrite, false)
  assert.equal(score.actionCorrect, false)
})

test('no generation or an early input cannot earn a correct action score', () => {
  for (const update of [{ expectedFrameGen: undefined }, { at: 99 }]) {
    const score = scoreSpeechTrial({ ...base, actions: [{ ...base.actions[0], ...update }, base.actions[1]] })
    assert.equal(score.actionCorrect, false)
  }
})

test('the historical route still passes for a joined repeated prefix on a fresh frame', () => {
  const score = scoreSpeechTrial({ ...base, route: 'joined_voice_direction', transcript: '改改到右边。' })
  assert.equal(score.passed, true)
  assert.equal(score.wordsMatched, false)
  assert.equal(score.routeCorrect, true)
})
