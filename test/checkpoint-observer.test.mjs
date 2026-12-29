import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { SkydiveEngine } from '../lib/engine.js'
import { isCheckpointClick } from '../lib/checkpoints.js'

const control = (n, x) => ({ r: 'Edit', n, x, y: 200, w: 80, h: 35, modal: true })

function frame(hash, elements = [], deltas = {}) {
  return {
    ok: true, hash, frameGen: 1, captureTs: Date.now(), hasZoom: false,
    elements, foreground: { process: 'mock', title: 'dialog' },
    jpegBase64: Buffer.from(hash).toString('base64'),
    ...deltas,
  }
}

test('a modal input remains batchable for both numbered and coordinate clicks', () => {
  const edit = control('Display name', 100)
  assert.equal(isCheckpointClick({ a: 'click', elId: 1 }, [edit], edit), false)
  assert.equal(isCheckpointClick({ a: 'click', x: 105, y: 199 }, [edit]), false)
  assert.equal(isCheckpointClick({ a: 'click', x: 105, y: 199, button: 'right' }, [edit]), true)
})

test('a quiet return to the original layout does not confirm a transient semantic change', async () => {
  const start = [control('Original', 100), control('Other', 300)]
  const flash = [control('Transient', 100), control('Overlay', 300)]
  const native = Object.assign(new EventEmitter(), {
    async dispose() {},
    async capture() { return samples.shift() || frame('original', start) },
  })
  const samples = [frame('temporary', flash), frame('original', start)]
  const engine = new SkydiveEngine({}, { native })
  try {
    const observed = await engine._observeCheckpointFrame({
      mode: 'external', postActionSettleMs: 20, checkpointMaxWaitMs: 260,
    }, new AbortController().signal, { before: frame('original', start), hadEarlierActions: true })
    assert.equal(observed.checkpointSettle.outcome, 'timed_out')
    assert.equal(observed.cap.hash, 'original')
    assert.equal(observed.checkpointSettle.structureChanged, false)
  } finally {
    await engine.dispose()
  }
})

test('successive visual-only scrolls count as progress even when delivered frames are quiet', async () => {
  let offset = 0
  let lastOffset = 0
  const quietFrames = []
  const native = Object.assign(new EventEmitter(), {
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    async capture({ includeZoom }) {
      const changed = offset !== lastOffset
      lastOffset = offset
      return frame(String(offset), [], {
        changedPixels: changed ? 120 : 0, hammingDiff: changed ? 8 : 0, hasZoom: includeZoom,
      })
    },
    async act({ action }) {
      if (action === 'scroll') offset++
      return { ok: true }
    },
  })
  const engine = new SkydiveEngine({}, {
    native,
    config: {
      mode: 'external', actionCheckpoints: true, checkpointMaxWaitMs: 120, postActionSettleMs: 20,
      maxStuckSteps: 2, maxSteps: 5, showOverlayHud: false, prewarmOnLoad: false, verifyBeforeDone: false,
    },
    async streamImpl({ turns, onTextDelta }) {
      if (turns[0].text.includes('CHECKPOINT_FRAME: A change was observed')) quietFrames.push(offset)
      const text = offset === 3 ? 'done verified scrolled\n' : 's -200\n'
      onTextDelta(text)
      return { text }
    },
  })
  try {
    const result = await engine.runToCompletion('Scroll the local canvas three times')
    assert.equal(result.status, 'completed')
    assert.equal(result.summary, 'verified scrolled')
    assert.deepEqual(quietFrames, [1, 2, 3])
  } finally {
    await engine.dispose()
  }
})

test('a stream failure cancels further observations and keeps later lines from acting', async () => {
  let captures = 0
  const actions = []
  let observedFirstFrame
  const firstObservation = new Promise((resolve) => { observedFirstFrame = resolve })
  const native = Object.assign(new EventEmitter(), {
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    async capture() {
      captures++
      if (captures === 2) observedFirstFrame()
      return frame('unchanged')
    },
    async act({ action }) {
      actions.push(action)
      return { ok: true }
    },
  })
  const engine = new SkydiveEngine({}, {
    native,
    config: {
      mode: 'external', actionCheckpoints: true, postActionSettleMs: 20,
      showOverlayHud: false, prewarmOnLoad: false,
    },
    async streamImpl({ onTextDelta }) {
      onTextDelta('s -200\n')
      await firstObservation
      onTextDelta('c 200 200\nt late\n')
      throw new Error('scripted stream interruption')
    },
  })
  try {
    const result = await engine.runToCompletion('Scroll the local canvas')
    assert.equal(result.status, 'failed')
    assert.equal(result.summary, 'scripted stream interruption')
    await new Promise((resolve) => setTimeout(resolve, 110))
    assert.equal(captures, 2)
    assert.deepEqual(actions, ['scroll'])
  } finally {
    await engine.dispose()
  }
})
