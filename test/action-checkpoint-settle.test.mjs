import test from 'node:test'
import assert from 'node:assert/strict'

import { runActionCheckpointCase } from '../bench/action-checkpoints.mjs'

test('a coordinate click inside a button boundary discards stale actions before typing', async () => {
  const options = { coordinateSubmit: true }
  const [fixed8, checkpoints8] = await Promise.all(
    ['fixed8', 'checkpoints8'].map((mode) => runActionCheckpointCase(mode, 'dynamic', options)),
  )

  assert.equal(fixed8.verified, true)
  assert.equal(fixed8.wrongWrites, 1)
  assert.equal(checkpoints8.success, true)
  assert.deepEqual(checkpoints8.values, { Name: 'Amber', Code: 'cedar' })
  assert.deepEqual(checkpoints8.modelPages, ['start', 'details', 'details'])

  const button = checkpoints8.events.findIndex(({ action, x, y }) => action === 'click' && x === 155 && y === 229)
  assert.notEqual(button, -1)
  const firstDetailsCapture = checkpoints8.events.findIndex(({ kind, page }) => kind === 'capture' && page === 'details')
  assert.ok(firstDetailsCapture > button)
  assert.ok(checkpoints8.events.slice(button + 1, firstDetailsCapture).every(({ kind }) => kind === 'capture'))
})

test('a smaller edit control overlapping a button does not interrupt a static batch', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'static', { overlappingControls: true })

  assert.equal(result.success, true)
  assert.equal(result.steps, 2)
  assert.equal(result.captures, 2)
  assert.ok(!result.history.some(({ kind }) => kind === 'action_checkpoint'))
})

test('checkpoint observation holds the model through a delayed redraw despite earlier typing', async () => {
  const options = { slowSubmitMs: 300, config: { checkpointMaxWaitMs: 650 } }
  const [fixed8, checkpoints8] = await Promise.all(
    ['fixed8', 'checkpoints8'].map((mode) => runActionCheckpointCase(mode, 'dynamic', options)),
  )

  assert.equal(fixed8.verified, true)
  assert.equal(fixed8.wrongWrites, 1)
  assert.ok(fixed8.staleAfterSubmitModels > 0)
  assert.equal(checkpoints8.success, true)
  assert.equal(checkpoints8.staleAfterSubmitModels, 0)
  assert.deepEqual(checkpoints8.modelPages, ['start', 'details', 'details'])
  assert.equal(checkpoints8.events.filter(({ action, combo }) => action === 'key' && combo === 'enter').length, 1)
})

test('observation starts while the model still streams the discarded part of the reply', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', {
    gateStreamTail: true,
    optimistic: true,
  })

  assert.equal(result.checkpointCapturedDuringStream, true)
  assert.equal(result.success, true)
  assert.equal(result.wrongWrites, 0)
  assert.equal(result.summary, 'verified code')
})

test('an unchanged screen times out with an unconfirmed transition notice', async () => {
  const result = await runActionCheckpointCase('checkpoints8', 'dynamic', {
    ignoreSubmit: true,
    config: { checkpointMaxWaitMs: 120 },
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.summary, 'the submit never opened details')
  assert.equal(result.wrongWrites, 0)
  assert.deepEqual(result.modelPages, ['start', 'start'])
  assert.deepEqual(result.checkpointNotices, [false, true])
  assert.match(result.checkpointFrameNotices[1], /transition result is not yet confirmed/)
  assert.ok(result.captures > result.steps, 'the checkpoint must take local observations before requerying the model')
})

test('a failed observation discards the earlier frame and captures again before calling the model', async () => {
  for (const failCheckpointConfirmation of ['error', 'reject']) {
    const result = await runActionCheckpointCase('checkpoints8', 'dynamic', { failCheckpointConfirmation })
    const failure = result.events.findIndex(({ kind }) => kind === 'capture_failed')
    assert.ok(failure > 0)
    assert.deepEqual(result.events[failure - 1], { kind: 'capture', page: 'start' })
    assert.deepEqual(result.events[failure + 1], { kind: 'capture', page: 'details' })
    assert.equal(result.success, true)
    assert.deepEqual(result.modelPages, ['start', 'details', 'details'])
    assert.equal(result.staleAfterSubmitModels, 0)
    assert.match(result.checkpointFrameNotices[1], /transition result is not yet confirmed/)
  }
})
