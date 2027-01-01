import test from 'node:test'
import assert from 'node:assert/strict'
import { simulateDrag, lossMatrix, permitCheck } from '../bench/drag-permit-loss.mjs'

test('drag model distinguishes normal up from cleanup at the target', () => {
  const rows = lossMatrix()
  const outcomes = name => rows.filter(r => r.scenario === name).map(r => [r.completedLastMove, r.reason])
  assert.deepEqual(outcomes('noticesLost'), [[true, 'normal'], [true, 'veto'], [false, 'veto'], [false, 'veto']])
  assert.deepEqual(outcomes('quietOffline'), [[true, 'normal'], [true, 'timeout'], [false, 'timeout'], [false, 'timeout']])
  assert.deepEqual(outcomes('quietStalled'), outcomes('quietOffline'))
  assert.deepEqual(outcomes('lateSpeech'), [[true, 'normal'], [true, 'veto'], [true, 'veto'], [true, 'veto']])
  const late = rows.find(r => r.scenario === 'afterLastSample' && r.policy === 'both')
  assert.ok(late.normalUp && late.checks.at(-1).sampled < 241 && late.at > 241)
  assert.deepEqual(rows.filter(r => r.scenario === 'quiet').map(r => r.at), [182, 224, 244, 244])
  for (const row of rows) assert.notEqual(row.normalUp, row.cleanupUp)
})

test('partial loss separates late cancellation from preventing the last move', () => {
  const lost = ['candidate', 'retry']
  const run = steps => simulateDrag({ policy: 'notifications', steps, lost })
  assert.equal(run(8).normalUp, true)
  assert.equal(run(12).normalUp, true)
  assert.equal(run(14).completedLastMove, true)
  assert.equal(run(14).cleanupUp, true)
  assert.equal(run(18).completedLastMove, false)
  assert.equal(run(18).at, 144)
})

test('rejects negative speech time', () => {
  assert.throws(() => simulateDrag({ speechAt: -1 }), RangeError)
})

test('both checks fail closed for early strong speech across all 32 notice masks', () => {
  const channels = ['candidate', 'retry', 'onset', 'onsetRetry', 'sync']
  for (let steps = 6; steps <= 24; steps++) {
    for (let mask = 0; mask < 32; mask++) {
      const lost = channels.filter((_, i) => mask & (1 << i))
      const row = simulateDrag({ steps, lost })
      assert.ok(row.cleanupUp && !row.completedLastMove)
    }
  }
  const slow = simulateDrag({ speechAt: Infinity, timeoutMs: 32, roundTripMs: 32 })
  assert.equal(slow.reason, 'timeout')
  assert.equal(slow.at, 188)
})

test('skipping the last move can still commit on rounded or wide targets', () => {
  const rows = lossMatrix()
  for (const scenario of ['short', 'wide']) {
    const last = rows.find(r => r.scenario === scenario && r.policy === 'both')
    const entry = rows.find(r => r.scenario === scenario && r.policy === 'before-entry')
    assert.ok(!last.completedLastMove && last.inTarget)
    assert.ok(!entry.inTarget && entry.midRoute && entry.anyReleaseCommit)
  }
})

test('a full quiet frame is required at both checks across all 20 phases', () => {
  for (let framePhase = 0; framePhase < 20; framePhase++) {
    const result = simulateDrag({ speechAt: Infinity, policy: 'before-entry', framePhase })
    assert.equal(result.checks.length, 2)
    for (const check of result.checks) {
      assert.equal(check.outcome, 'allow')
      assert.ok(check.sampled >= check.sent + 4 + 20)
      assert.equal(check.at, check.sampled + 4)
    }
  }
  assert.ok(simulateDrag({ speechAt: Infinity, audioStalled: true }).falsePause)
})

test('a quiet reply must be fresh, single use and bound to this guard, drag and stage', () => {
  const request = { guardId: 3, dragId: 2, stage: 'entry', sent: 10, deadline: 62 }
  const reply = { ...request, start: 20, end: 40, quiet: true }
  const consume = permitCheck(request)
  assert.equal(consume(reply, 44), true)
  assert.equal(consume(reply, 45), false)
  for (const change of [{ guardId: 4 }, { dragId: 1 }, { stage: 'mouse-up' }, { sent: 9 },
    { quiet: false }, { start: 9, end: 29 }, { start: 21 }]) {
    assert.equal(permitCheck(request)({ ...reply, ...change }, 40), false)
  }
  assert.equal(permitCheck(request)(reply, 39), false)
  assert.equal(permitCheck(request)(reply, 53), false)
  assert.equal(permitCheck(request)({ ...reply, start: 38, end: 58 }, 62), false)
})
