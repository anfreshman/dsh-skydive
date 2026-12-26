import test from 'node:test'
import assert from 'node:assert/strict'

import { SkydiveEngine, DEFAULT_CONFIG } from '../lib/engine.js'

test('maxActionsPerStep defaults to 8 while explicit values stay clamped to 1..8', () => {
  assert.equal(DEFAULT_CONFIG.maxActionsPerStep, 8)
  const native = { on() {}, off() {}, async dispose() {} }
  const engine = new SkydiveEngine({}, { native })
  assert.equal(engine.config.maxActionsPerStep, 8)
  assert.equal(engine.updateConfig({ maxActionsPerStep: 5 }).maxActionsPerStep, 5)
  assert.equal(engine.updateConfig({ maxActionsPerStep: 99 }).maxActionsPerStep, 8)
  assert.equal(engine.updateConfig({ maxActionsPerStep: 0 }).maxActionsPerStep, 8)
})
