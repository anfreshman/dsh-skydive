/**
 * Local HTTP/SSE control experiment. No API key, model service or real desktop.
 * Run: node bench/checkpoint-stream-tail.mjs [trials per condition, default 5]
 */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'

import { SkydiveEngine } from '../lib/engine.js'

const trials = Number(process.argv[2] ?? 5)
if (!Number.isInteger(trials) || trials < 1 || trials > 30) throw new Error('Use 1 to 30 trials per condition')
const tailDelays = [0, 400, 900]
const redrawMs = 145
const firstTokenMs = 30
const goal = 'Enter confirmation code cedar on the details page.'
const button = { id: 1, r: 'Button', n: 'Continue', x: 180, y: 210, w: 130, h: 52 }
const field = { id: 2, r: 'Edit', n: 'Confirmation code', x: 670, y: 390, w: 200, h: 52 }
const staleX = 370
const staleY = 450

function frameFor({ phase, value }) {
  return Buffer.from(JSON.stringify({ phase, value }))
}

function makeDesktop(events) {
  let transitionAt = Infinity
  let phase = 'start'
  let value = ''
  let focus = false
  let revision = 0
  let lastRevision = -1
  const actions = []
  const staleActions = []
  return Object.assign(new EventEmitter(), {
    supportsStreamingType: false,
    snapshot: () => ({ phase, value, actions, staleActions }),
    async armGuard() { return { ok: true } },
    async disarmGuard() { return { ok: true } },
    async releaseInputs() { return { ok: true } },
    async dispose() {},
    async capture({ includeZoom }) {
      if (phase === 'start' && performance.now() >= transitionAt) {
        phase = 'details'
        revision++
      }
      const image = frameFor({ phase, value })
      const changed = lastRevision !== revision
      lastRevision = revision
      return {
        ok: true, frameGen: 1, captureTs: Date.now(), hash: String(revision), hasZoom: Boolean(includeZoom),
        jpegBase64: image.toString('base64'), bytes: image.length, changedPixels: changed ? 80 : 0,
        hammingDiff: changed ? 8 : 0,
        foreground: { process: 'fixture', title: phase, focusText: focus ? value : '' },
        elements: phase === 'start' ? [button] : [{ ...field, val: value }],
      }
    },
    async act({ action, x, y, text }) {
      if ((x === staleX && y === staleY) || text === 'discarded text') staleActions.push(action)
      if (action === 'move') return { ok: true }
      if (action === 'click' && x === button.x && y === button.y && phase === 'start' && transitionAt === Infinity) {
        events.checkpointDispatchAt = performance.now()
        transitionAt = events.checkpointDispatchAt + redrawMs
        actions.push('continue')
        return { ok: true }
      }
      if (action === 'click' && x === field.x && y === field.y && phase === 'details') {
        focus = true
        actions.push('focus')
        return { ok: true }
      }
      if (action === 'type' && focus) {
        value += text
        revision++
        actions.push('type')
        return { ok: true }
      }
      return { ok: false, error: 'unexpected_fixture_action' }
    },
  })
}

function sendDelta(res, content) {
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
}

const cases = new Map()
const server = createServer(async (req, res) => {
  const key = /^\/([^/]+)\/v1\/chat\/completions$/.exec(req.url)?.[1]
  const trial = cases.get(key)
  if (req.method !== 'POST' || !trial) {
    res.writeHead(404).end()
    return
  }
  const turn = trial.requests.push({ at: performance.now(), state: null })
  let timer
  res.on('close', () => {
    clearTimeout(timer)
    if (turn === 1) {
      trial.transport = res.writableEnded ? 'natural_close' : 'client_disconnect'
      trial.firstCloseAt = performance.now()
    }
  })
  try {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const payload = JSON.parse(raw)
    const image = payload.messages[1].content.find(part => part.type === 'image_url').image_url.url
    const state = JSON.parse(Buffer.from(image.slice(image.indexOf(',') + 1), 'base64').toString())
    trial.requests[turn - 1].state = state
    const finish = () => res.end('data: [DONE]\n\n')
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    timer = setTimeout(() => {
      if (turn === 1 && state.phase === 'start') {
        sendDelta(res, 'c #1\nc ' + staleX + ' ')
        sendDelta(res, staleY + '\nt discarded text\ndone stale claim\n')
        if (trial.tailMs === 0) finish()
        else timer = setTimeout(() => {
          sendDelta(res, 'say discarded status\n')
          finish()
        }, trial.tailMs)
      } else if (turn === 2 && state.phase === 'details' && !state.value) {
        sendDelta(res, 'c #2\nt cedar\n')
        finish()
      } else if (turn === 3 && state.phase === 'details' && state.value === 'cedar') {
        sendDelta(res, 'done verified confirmation code\n')
        finish()
      } else {
        sendDelta(res, 'fail fixture sent an unexpected frame\n')
        finish()
      }
    }, firstTokenMs)
  } catch {
    if (!res.headersSent) res.writeHead(400)
    res.end()
  }
})

const round = value => +value.toFixed(1)
async function runTrial({ sequence, trialNumber, checkpointStopStream, tailMs }) {
  const key = 'trial-' + sequence
  const trial = { tailMs, requests: [], checkpointDispatchAt: NaN, firstCloseAt: NaN, transport: 'open' }
  cases.set(key, trial)
  const native = makeDesktop(trial)
  const engine = new SkydiveEngine({}, {
    native,
    config: {
      mode: 'external', externalBaseUrl: `http://127.0.0.1:${server.address().port}/${key}/v1`,
      externalModel: 'local-fixture', externalApiKey: '',
      actionCheckpoints: true, checkpointStopStream, verifyBeforeDone: false, maxSteps: 6,
      showOverlayHud: false, prewarmOnLoad: false, postActionSettleMs: 20, maxSettleWaitMs: 20,
      clickToTypeSettleMs: 0, checkpointFastProbe: false, verifyCompletionEvidence: true,
    },
  })
  const watchdog = setTimeout(() => { engine.stop().catch(() => {}) }, 5000)
  try {
    const started = performance.now()
    const result = await engine.runToCompletion(goal)
    const elapsed = performance.now() - started
    const { phase, value, actions, staleActions } = native.snapshot()
    assert.equal(result.status, 'completed')
    assert.equal(result.summary, 'verified confirmation code')
    assert.equal(phase, 'details')
    assert.equal(value, 'cedar')
    assert.deepEqual(actions, ['continue', 'focus', 'type'])
    assert.deepEqual(staleActions, [])
    assert.deepEqual(trial.requests.map(({ state }) => state), [
      { phase: 'start', value: '' }, { phase: 'details', value: '' }, { phase: 'details', value: 'cedar' },
    ])
    assert.ok(Number.isFinite(trial.checkpointDispatchAt))
    assert.ok(Number.isFinite(trial.firstCloseAt))
    return {
      trial: trialNumber, tailMs, checkpointStopStream,
      taskToFirstInputMs: round(trial.checkpointDispatchAt - started),
      checkpointToNextRequestMs: round(trial.requests[1].at - trial.checkpointDispatchAt),
      verifiedTaskMs: round(elapsed),
      firstResponseCloseAfterInputMs: round(trial.firstCloseAt - trial.checkpointDispatchAt),
      transport: trial.transport, staleActions: staleActions.length, modelRequests: trial.requests.length,
    }
  } finally {
    clearTimeout(watchdog)
    cases.delete(key)
    await engine.dispose()
  }
}

function describe(rows, name) {
  const sample = rows.map(row => row[name]).sort((a, b) => a - b)
  const center = Math.floor(sample.length / 2)
  return { min: sample[0], median: round((sample[center] + sample[Math.floor((sample.length - 1) / 2)]) / 2), max: sample.at(-1) }
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  let sequence = 0
  // Exclude one pair from the report to remove first-fetch setup from the sample.
  for (const checkpointStopStream of [false, true]) {
    await runTrial({ sequence: sequence++, checkpointStopStream, trialNumber: 0, tailMs: 0 })
  }
  const rows = []
  for (let trialNumber = 1; trialNumber <= trials; trialNumber++) {
    for (const tailMs of tailDelays) {
      for (const checkpointStopStream of trialNumber % 2 ? [false, true] : [true, false]) {
        rows.push(await runTrial({ sequence: sequence++, checkpointStopStream, trialNumber, tailMs }))
      }
    }
  }
  const summary = tailDelays.flatMap(tailMs => [false, true].map(checkpointStopStream => {
    const group = rows.filter(row => row.tailMs === tailMs && row.checkpointStopStream === checkpointStopStream)
    return {
      tailMs, checkpointStopStream, trials: group.length,
      taskToFirstInputMs: describe(group, 'taskToFirstInputMs'),
      checkpointToNextRequestMs: describe(group, 'checkpointToNextRequestMs'),
      verifiedTaskMs: describe(group, 'verifiedTaskMs'),
      clientDisconnects: group.filter(row => row.transport === 'client_disconnect').length,
      staleActions: group.reduce((n, row) => n + row.staleActions, 0),
    }
  }))
  console.log(JSON.stringify({
    fixture: { transport: 'loopback HTTP/SSE', firstTokenDelayMs: firstTokenMs, redrawMs, desktop: 'simulated' },
    summary, rows,
  }, null, 2))
  assert.ok(rows.filter(row => row.tailMs > 0 && row.checkpointStopStream)
    .every(row => row.transport === 'client_disconnect'), 'optimized transports must disconnect before the scripted tail closes')
  assert.ok(rows.filter(row => !row.checkpointStopStream)
    .every(row => row.transport === 'natural_close' &&
      row.checkpointToNextRequestMs >= row.firstResponseCloseAfterInputMs), 'baseline must wait for natural closure')
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
