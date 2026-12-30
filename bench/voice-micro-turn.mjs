import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'

export function fixture({ enabled, prefix = '', streaming = false, maxSteps = 2 } = {}) {
  const calls = [], actions = []
  const ready = Promise.withResolvers(), tail = Promise.withResolvers()
  const tailFinished = Promise.withResolvers()
  let captures = 0
  const native = Object.assign(new EventEmitter(), {
    supportsStreamingType: streaming,
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async dispose() {},
    async act(request) { actions.push({ ...request, ts: performance.now() }); return { ok: true } },
    async capture() {
      return { ok: true, frameGen: ++captures, hash: String(captures), changedPixels: 70,
        foreground: { process: 'fixture', title: `Mock ${captures}` }, elements: [{ id: captures, n: `target-${captures}`, x: captures * 10, y: captures * 10 }], jpegBase64: Buffer.from(`frame-${captures}`).toString('base64'), bytes: 3 }
    },
  })
  const engine = new SkydiveEngine({}, {
    native, platform: 'win32',
    config: { mode: 'external', maxSteps, prewarmOnLoad: false, verifyBeforeDone: false,
      showOverlayHud: false, ...(enabled === undefined ? {} : { voiceMicroTurn: enabled }) },
    voiceInterpretImpl: async ({ prompt }) => JSON.stringify({ intent: 'steer', steer: prompt.split('USER_SPOKE: ').at(-1) }),
    async streamImpl(req) {
      calls.push(req)
      if (calls.length === 1) {
        if (prefix) req.onTextDelta(prefix)
        ready.resolve()
        // Provider deliberately ignores cancellation.
        try {
          const text = await tail.promise
          req.onTextDelta(text)
          return { text }
        } finally {
          tailFinished.resolve(performance.now())
        }
      }
      const voice = req.turns[0].text.split('\n').find(line => line.startsWith('LIVE_USER_VOICE')) || ''
      const direction = [...voice.matchAll(/(上|下|左|右)边/g)].at(-1)?.[1]
      const key = ({ 上: 'up', 下: 'down', 左: 'left', 右: 'right' })[direction] || 'right'
      const text = 'k ' + key + '\ndone corrected\n'
      req.onTextDelta(text)
      return { text }
    },
  })
  return { engine, actions, calls, ready: ready.promise, tail, tailFinished: tailFinished.promise, captures: () => captures }
}

async function sample(enabled, tailMs, trial) {
  const f = fixture({ enabled })
  try {
    const { promise } = await f.engine.start('选择左边')
    await f.ready
    const start = performance.now()
    const last = trial % 2 ? '上边' : '下边'
    const expected = trial % 2 ? 'up' : 'down'
    await f.engine.handleVoiceText('改到右边')
    await f.engine.handleVoiceText('再改到' + last)
    const late = delay(tailMs).then(() => f.tail.resolve('k left\ndone stale\n'))
    const result = await promise
    await late
    const delivered = await f.tailFinished
    assert.equal(result.status, 'completed')
    assert.equal(f.calls.length, 2)
    assert.match(f.calls[1].turns[0].text, new RegExp('LIVE_USER_VOICE.*改到右边.*再改到' + last))
    assert.deepEqual(f.actions.map(a => a.combo), enabled ? [expected] : ['left', expected])
    assert.deepEqual(f.calls.map(c => c.turns[0].step), enabled ? [1, 1] : [1, 2])
    const elapsed = time => +(time - start).toFixed(2)
    return { trial, enabled, tailMs, expected, ms: elapsed(f.actions.at(-1).ts), oldReplyMs: elapsed(delivered),
      stale: f.actions.filter(a => a.combo === 'left').length, captures: f.captures(),
      actions: f.actions.map(a => ({ combo: a.combo, ms: elapsed(a.ts) })) }
  } finally {
    await f.engine.dispose()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runs = []
  for (const tailMs of [0, 250, 900]) {
    for (const enabled of [false, true]) {
      const samples = []
      for (let i = 1; i <= 5; i++) samples.push(await sample(enabled, tailMs, i))
      const sorted = samples.map(s => s.ms).sort((a, b) => a - b)
      runs.push({ tailMs, enabled, n: samples.length, medianMs: sorted[2], maxMs: sorted.at(-1),
        stale: samples.reduce((sum, s) => sum + s.stale, 0), samples })
    }
  }
  console.log(JSON.stringify({ scope: 'In-memory mock input, synthetic voice intents and model. Timed from first correction to final key dispatch.', runs }, null, 2))
}
