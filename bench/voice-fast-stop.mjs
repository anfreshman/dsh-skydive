/**
 * Compare finalized transcript to local abort, with no audio, network or
 * desktop input. Model a semantic request using CHECKPOINT_VOICE_SEMANTIC_MS.
 * Usage: node bench/voice-fast-stop.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'

const configuredDelay = process.env.CHECKPOINT_VOICE_SEMANTIC_MS
const semanticMs = configuredDelay == null ? 240 : Number(configuredDelay)
assert.ok(Number.isFinite(semanticMs) && semanticMs >= 0 && semanticMs <= 2000)

async function trial(mode, index) {
  let start
  let abortMs
  let openStream
  let classifierCalls = 0
  const ready = new Promise(resolve => { openStream = resolve })
  const native = Object.assign(new EventEmitter(), {
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async dispose() {},
    async capture() {
      return {
        ok: true, hash: 'mock', captureTs: Date.now(), frameGen: 1, foreground: { process: 'test' },
        elements: [], jpegBase64: Buffer.from('frame').toString('base64'),
      }
    },
    async act() { assert.fail('No action should reach the desktop fixture') },
  })
  const engine = new SkydiveEngine({}, {
    native,
    config: { voiceFastStop: mode === 'exact', prewarmOnLoad: false, showOverlayHud: false },
    async voiceInterpretImpl() {
      classifierCalls++
      await sleep(semanticMs)
      return JSON.stringify({ intent: 'stop' })
    },
    async streamImpl({ signal, onTextDelta }) {
      await new Promise(resolve => {
        signal.addEventListener('abort', () => {
          abortMs = performance.now() - start
          resolve()
        }, { once: true })
        openStream()
      })
      onTextDelta('c 500 500\nt stale\n')
      return { text: '', totalMs: 0 }
    },
  })
  try {
    const active = await engine.start('Check the local view')
    await ready
    start = performance.now()
    const result = await engine.handleVoiceText('停止操作。', { provider: 'sensevoice-local' })
    assert.equal(result.intent, 'stop')
    assert.equal(result.snapshot.status, 'stopped')
    await active.promise
    assert.equal(classifierCalls, mode === 'exact' ? 0 : 1)
    assert.ok(Number.isFinite(abortMs))
    assert.equal(engine.state.totalActions, 0)
    return { trial: index, mode, classifierCalls, abortMs: +abortMs.toFixed(3) }
  } finally {
    await engine.dispose()
  }
}

const results = []
for (let i = 1; i <= 10; i++) {
  for (const mode of i % 2 ? ['semantic', 'exact'] : ['exact', 'semantic']) {
    results.push(await trial(mode, i))
  }
}
console.log(JSON.stringify({ simulatedSemanticMs: semanticMs, results }, null, 2))
