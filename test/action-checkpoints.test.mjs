import test from 'node:test'
import assert from 'node:assert/strict'

import { runActionCheckpointCase } from '../bench/action-checkpoints.mjs'

test('checkpoint mode preserves the eight-action batch in a static form', async () => {
  const modes = ['fixed4', 'fixed8', 'checkpoints8']
  const results = await Promise.all(modes.map((mode) => runActionCheckpointCase(mode, 'static')))

  assert.ok(results.every(({ success }) => success))
  assert.deepEqual(results.map(({ steps }) => steps), [3, 2, 2])
  assert.deepEqual(results.map(({ captures }) => captures), [3, 2, 2])
})

test('checkpoint mode revisits the screen before typing into a relocated field', async () => {
  const [fixed4, fixed8, checkpoints8] = await Promise.all(
    ['fixed4', 'fixed8', 'checkpoints8'].map((mode) => runActionCheckpointCase(mode, 'dynamic')),
  )
  assert.equal(fixed4.success, true)
  assert.equal(fixed8.verified, true, 'nominal completion can hide side effects')
  assert.equal(fixed8.success, false)
  assert.equal(fixed8.values['Unrelated note'], 'cedar')
  assert.equal(fixed8.wrongWrites, 1)
  assert.equal(checkpoints8.success, true)
  assert.deepEqual(checkpoints8.values, { Name: 'Amber', Code: 'cedar' })
  assert.deepEqual(checkpoints8.modelPages, ['start', 'details', 'details'])
  assert.deepEqual(checkpoints8.checkpointNotices, [false, true, false])

  const enter = checkpoints8.events.findIndex((event) => event.action === 'key' && event.combo === 'enter')
  assert.notEqual(enter, -1)
  assert.deepEqual(checkpoints8.events[enter + 1], { kind: 'capture', page: 'details' },
    'no speculative cursor move, click or type can reach this desktop before the new frame')
})

test('checkpoint mode ignores a completion claim made against the pre-navigation frame', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', { optimistic: true })
  assert.equal(result.summary, 'verified code')
  assert.equal(result.success, true)
  assert.deepEqual(result.modelPages, ['start', 'details', 'details'])
})

test('a failed navigation action leaves the rest of its batch held', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', { failEnterOnce: true })
  const enter = result.events.findIndex((event) => event.action === 'key' && event.combo === 'enter')
  assert.notEqual(enter, -1)
  assert.deepEqual(result.events[enter + 1], { kind: 'capture', page: 'start' })
  assert.equal(result.success, true)
  assert.deepEqual(result.modelPages, ['start', 'start', 'details', 'details'])
  assert.deepEqual(result.checkpointNotices, [false, false, true, false])
})

test('a checkpoint on the final allowed step cannot claim an unobserved result', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', { maxSteps: 1, optimistic: true })
  assert.equal(result.status, 'failed')
  assert.equal(result.success, false)
  assert.deepEqual(result.modelPages, ['start'])
  assert.deepEqual(result.values, { Name: 'Amber' })
  assert.ok(result.events.some((event) => event.action === 'key' && event.combo === 'enter'))
  assert.notEqual(result.summary, 'optimistic completion')
})

test('a queued checkpoint takes precedence over a stale replan in the same streamed reply', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', { replanAfterSubmit: true })
  assert.equal(result.success, true)
  assert.deepEqual(result.modelPages, ['start', 'details', 'details'])
  assert.ok(!result.history.some(({ kind }) => kind === 'replan_requested'))
})

test('a transition beyond the action cap cannot be followed by an optimistic completion', async () => {
  const options = { maxActionsPerStep: 3, optimistic: true }
  const limited = await runActionCheckpointCase('checkpoints8', 'dynamic', { ...options, maxSteps: 1 })
  assert.equal(limited.status, 'failed')
  assert.match(limited.summary, /未执行计划中的界面切换/)
  assert.ok(!limited.events.some((event) => event.action === 'key'))
  assert.ok(!limited.history.some(({ kind }) => kind === 'action_checkpoint'))

  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', options)
  assert.equal(result.success, true)
  assert.deepEqual(result.modelPages, ['start', 'start', 'details', 'details'])
  assert.deepEqual(result.checkpointNotices, [false, true, true, false])
  assert.equal(result.history.filter(({ kind }) => kind === 'action_checkpoint').length, 1)
})

test('an early type+Enter checkpoint catches stale writes missed by both fixed caps', async () => {
  const early = { combinedSubmit: true }
  const [fixed4, fixed8, result] = await Promise.all([
    runActionCheckpointCase('fixed4', 'dynamic', early),
    runActionCheckpointCase('fixed8', 'dynamic', early),
    runActionCheckpointCase('checkpoints8', 'dynamic', { ...early, optimistic: true }),
  ])
  for (const baseline of [fixed4, fixed8]) {
    assert.equal(baseline.verified, true)
    assert.equal(baseline.success, false)
    assert.equal(baseline.wrongWrites, 1)
  }
  assert.equal(result.success, true)
  assert.deepEqual(result.values, { Name: 'Amber', Code: 'cedar' })
  assert.deepEqual(result.modelPages, ['start', 'details', 'details'])
  const submits = result.events.filter((event) => event.action === 'type' && event.enter)
  assert.equal(submits.length, 1)
  assert.equal(submits[0].text, 'Amber')
  assert.deepEqual(result.events[result.events.indexOf(submits[0]) + 1], { kind: 'capture', page: 'details' })
})

test('clicking a numbered hyperlink uses the accessibility role as a checkpoint', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', { linkSubmit: true, optimistic: true })
  assert.equal(result.success, true)
  assert.deepEqual(result.values, { Name: 'Amber', Code: 'cedar' })
  const link = result.events.findIndex((event) => event.action === 'click' && event.x === 120 && event.y === 220)
  assert.notEqual(link, -1)
  assert.deepEqual(result.events[link + 1], { kind: 'capture', page: 'details' })
})
