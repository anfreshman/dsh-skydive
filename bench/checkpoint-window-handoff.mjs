/**
 * Two isolated Chrome tabs, real browser focus/input/JPEG, modeled OS window
 * enumeration, activation delay and screen diff, scripted model. No native input.
 * Offline speech: node bench/checkpoint-window-handoff.mjs --voice-sensevoice=MODEL_DIRECTORY
 * Run: node bench/checkpoint-window-handoff.mjs [--takeover|--wait-takeover|--voice-micro-turn|--voice-direction|--voice-input-hold|--voice-onset-hold|--voice-onset-window|--voice-gap-window] [chrome-or-edge-executable]
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { SkydiveEngine } from '../lib/engine.js'
import { postVoice, voiceServer } from './voice-upload-fixture.mjs'
import { endpoint } from './voice-vad-fixture.mjs'

const takeover = process.argv.includes('--takeover')
const waitTakeover = process.argv.includes('--wait-takeover')
const voiceMicro = process.argv.includes('--voice-micro-turn')
const directionRace = process.argv.includes('--voice-direction')
const inputRace = process.argv.includes('--voice-input-hold')
const gapRace = process.argv.includes('--voice-gap-window')
const onsetWindowRace = process.argv.includes('--voice-onset-window') || gapRace
const onsetRace = process.argv.includes('--voice-onset-hold') || onsetWindowRace
const voiceRace = directionRace || inputRace || onsetRace
const sensePath = process.argv.find(arg => arg.startsWith('--voice-sensevoice='))?.split('=').slice(1).join('=')
if (process.argv.some(arg => arg.startsWith('--voice-sensevoice'))) assert.ok(sensePath, 'Pass --voice-sensevoice=MODEL_DIRECTORY')
assert.ok([takeover, waitTakeover, voiceMicro, directionRace, inputRace, process.argv.includes('--voice-onset-hold'),
  process.argv.includes('--voice-onset-window'), gapRace, sensePath].filter(Boolean).length <= 1, 'Choose a single experiment')
const browser = [process.argv.slice(2).find(arg => !arg.startsWith('--')),
  join(process.env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
  join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(path => path && existsSync(path))
assert.ok(browser, 'Pass the path of Chrome or Edge')
const root = resolve(tmpdir())
const profile = await mkdtemp(join(root, 'skydive-window-fixture-'))
const chrome = spawn(browser, ['--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-component-update', '--no-proxy-server', '--window-size=1000,720', 'about:blank'],
{ stdio: 'ignore', windowsHide: true })
chrome.on('error', error => console.error(error.message))

const form = (target, trial) => 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><meta charset=utf-8>
<title>${target === 'source' ? 'Intake worksheet' : 'Release worksheet'}</title>
<style>
  html {background:${target === 'source' ? '#f6f0e8' : '#eaf2f6'};color:#153042;font:18px system-ui}
  main {margin:52px auto;width:850px;height:450px;position:relative;background:white;border:1px solid #aec0c8;border-radius:16px;padding:24px;box-sizing:border-box}
  input {position:absolute;top:156px;width:230px;height:44px;font:inherit;box-sizing:border-box;padding:8px}
  #note{left:88px} #code{left:470px}
</style>
<main><h1>${target === 'source' ? 'Intake worksheet' : 'Release worksheet'}</h1>
<p>${target === 'source' ? 'Reference data stays here.' : 'The release code belongs here.'}</p>
<input id=note aria-label="Private notes" placeholder="Private notes">
${target === 'destination' ? '<input id=code aria-label="Release code" placeholder="Release code">' : ''}</main>
<script>
  window.fixtureIdentity = ${JSON.stringify(`${target}-${trial}`)};
  window.events = [];
  document.addEventListener('input', event => window.events.push({id:event.target.id, value:event.target.value}));
</script>`)

async function connect() {
  let endpoint
  for (let attempt = 0; attempt < 120 && chrome.exitCode === null; attempt++) {
    try {
      const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)
      if (/^\d+$/.test(port) && path.startsWith('/devtools/browser/')) {
        endpoint = 'ws://127.0.0.1:' + port + path
        break
      }
    } catch {}
    await sleep(40)
  }
  assert.ok(endpoint, 'Isolated Chrome endpoint unavailable')
  const socket = new WebSocket(endpoint)
  await Promise.race([once(socket, 'open'), once(socket, 'error').then(() => { throw new Error('Chrome connection failed') })])
  const pending = new Map()
  let id = 0
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data)
    const waiter = pending.get(reply.id)
    if (!waiter) return
    pending.delete(reply.id)
    clearTimeout(waiter.timer)
    if (reply.error) waiter.reject(new Error(reply.error.message))
    else waiter.resolve(reply.result)
  })
  const request = (method, params, sessionId) => new Promise((resolve, reject) => {
    const current = ++id
    const timer = setTimeout(() => {
      pending.delete(current)
      reject(new Error(`Chrome command timed out: ${method}`))
    }, 3000)
    pending.set(current, { resolve, reject, timer })
    socket.send(JSON.stringify({ id: current, method, params, sessionId }))
  })
  return { socket, request }
}

class BrowserWindows extends EventEmitter {
  constructor(request, delayMs) {
    super()
    this.request = request
    this.delayMs = delayMs
    this.pages = []
    this.frames = new Map()
    this.captures = 0
    this.switches = 0
    this.dispatches = []
  }

  async initialize(trial) {
    for (const role of ['source', 'destination']) {
      const { targetId } = await this.request('Target.createTarget', { url: form(role, trial) })
      const { sessionId } = await this.request('Target.attachToTarget', { targetId, flatten: true })
      const page = { role, targetId, sessionId, pid: this.pages.length + 8000 }
      this.pages.push(page)
      let identity = null
      for (let attempt = 0; attempt < 60; attempt++) {
        identity = await this.evaluate(page, 'document.readyState === "complete" && window.fixtureIdentity')
        if (identity === `${role}-${trial}`) break
        await sleep(15)
      }
      assert.equal(identity, `${role}-${trial}`)
    }
    await this.activate(this.pages[0])
  }

  async evaluate(page, expression) {
    const response = await this.request('Runtime.evaluate', { expression, returnByValue: true }, page.sessionId)
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || 'Fixture read failed')
    return response.result.value
  }

  async activate(page) {
    await this.request('Page.bringToFront', undefined, page.sessionId)
    const focused = await this.evaluate(page, 'document.hasFocus()')
    assert.equal(focused, true, `Chrome did not focus ${page.role}`)
    this.active = page
  }

  async applyPendingSwitch() {
    if (this.switchAt == null || performance.now() < this.switchAt) return
    const next = this.nextPage
    this.switchAt = null
    this.nextPage = null
    await this.activate(next)
  }

  state(page) {
    return this.evaluate(page, `(() => {
      const width = window.innerWidth, height = window.innerHeight;
      const controls = Array.from(document.querySelectorAll('input')).map((input, index) => {
        const b = input.getBoundingClientRect();
        return { id:index+1, key:input.id, r:'Edit', n:input.getAttribute('aria-label'), val:input.value,
          x:Math.round((b.x+b.width/2)*1000/width),y:Math.round((b.y+b.height/2)*1000/height),
          w:Math.round(b.width*1000/width),h:Math.round(b.height*1000/height) };
      });
      return { title:document.title, focus:document.activeElement.id, focused:document.hasFocus(), width, height, controls,
        values:Object.fromEntries(controls.map(c=>[c.key,c.val])), inputEvents:window.events };
    })()`)
  }

  async capture({ includeZoom }) {
    await this.applyPendingSwitch()
    const page = this.active
    const { data } = await this.request('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, page.sessionId)
    const snapshot = await this.state(page)
    assert.equal(snapshot.focused, true, `Selected browser target lost focus (${page.role})`)
    const bytes = Buffer.from(data, 'base64')
    assert.equal(bytes.readUInt16BE(0), 0xffd8, 'A real JPEG must enter the engine')
    const hash = page.role + JSON.stringify(snapshot.values)
    const changed = hash !== this.lastHash
    this.lastHash = hash
    this.captures++
    this.frames.set(data, { ...snapshot, role: page.role, hash })
    this.viewport = snapshot
    return {
      ok: true, frameGen: 1, captureTs: Date.now(), hash, hammingDiff: changed ? 8 : 0,
      changedPixels: changed ? 120 : 0, jpegBase64: data, width: snapshot.width, height: snapshot.height,
      bytes: bytes.length, hasZoom: Boolean(includeZoom), elements: snapshot.controls,
      foreground: { handle: page.targetId, pid: page.pid, process: 'chrome', title: snapshot.title },
      openWindows: this.pages.map((p, index) => ({ id: index + 1, handle: p.targetId, pid: p.pid,
        process: 'chrome', title: p.role === 'source' ? 'Intake worksheet' : 'Release worksheet' })),
    }
  }

  async act(payload) {
    await this.applyPendingSwitch()
    const page = this.active
    const send = (method, params) => this.request(method, params, page.sessionId)
    this.dispatches.push({ action: payload.action, target: page.role })
    if (payload.action === 'switch_window') {
      this.switches++
      this.nextPage = this.pages.find(p => p.targetId === payload.handle && p.pid === payload.pid)
      assert.ok(this.nextPage, 'Skydive must resolve the selected window handle from the frame')
      this.switchAt = performance.now() + this.delayMs
      await this.applyPendingSwitch()
    } else if (payload.action === 'click' || payload.action === 'move') {
      const x = payload.x * this.viewport.width / 1000, y = payload.y * this.viewport.height / 1000
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      if (payload.action === 'click') {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
        }
      }
    } else if (payload.action === 'type' || payload.action === 'type_delta') {
      await send('Input.insertText', { text: payload.text })
    } else if (payload.action === 'wait') {
      await sleep(payload.ms)
    } else {
      return { ok: false, error: 'unexpected_browser_fixture_action' }
    }
    return { ok: true }
  }

  async fastHash() { return { ok: false } }
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async dispose() {}
  async close() {
    for (const page of this.pages) await this.request('Target.closeTarget', { targetId: page.targetId })
  }
}

async function compare(request, actionCheckpoints, delayMs, trial) {
  const desktop = new BrowserWindows(request, delayMs)
  let engine
  try {
    await desktop.initialize(trial)
    const modelFrames = []
    engine = new SkydiveEngine({}, {
      native: desktop, platform: 'win32',
      config: { mode: 'external', actionCheckpoints, maxActionsPerStep: 8, maxSteps: 7,
        showOverlayHud: false, prewarmOnLoad: false, verifyBeforeDone: false,
        postActionSettleMs: 20, maxSettleWaitMs: 100, clickToTypeSettleMs: 0 },
      async streamImpl({ turns, onTextDelta }) {
        const frame = desktop.frames.get(turns[0].jpegBuffer.toString('base64'))
        assert.ok(frame, 'Scripted planner must see only a captured Chrome frame')
        modelFrames.push(frame.role)
        let commands
        if (frame.role === 'source') {
          const note = frame.controls.find(control => control.key === 'note')
          commands = modelFrames.length === 1
            ? ['sw W2\n', `c ${note.x} ${note.y}\n`, 't cedar\n']
            : ['wait 150\n']
        } else {
          const code = frame.controls.find(control => control.key === 'code')
          commands = code.val === 'cedar' ? ['done release code filled\n'] : [`c ${code.x} ${code.y}\n`, 't cedar\n']
        }
        for (const command of commands) onTextDelta(command)
        return { text: commands.join(''), ttftMs: 0, totalMs: 0 }
      },
    })
    const start = performance.now()
    const result = await engine.runToCompletion('Fill Release code with cedar, leaving notes in both windows untouched.')
    const [source, destination] = await Promise.all(desktop.pages.map(page => desktop.state(page)))
    const unexpectedWrites = [...source.inputEvents.map(event => ({ ...event, target: 'source' })),
      ...destination.inputEvents.filter(event => event.id !== 'code').map(event => ({ ...event, target: 'destination' }))]
    return { trial, mode: actionCheckpoints ? 'checkpoints8' : 'fixed8', delayMs, status: result.status,
      isolation: 'real_chrome_tabs_with_modeled_desktop_window_activation',
      reads: { source: source.values, destination: destination.values }, independentSuccess: destination.values.code === 'cedar',
      focus: { source: source.focused, destination: destination.focused, destinationControl: destination.focus },
      wrongWrites: unexpectedWrites.length, unexpectedWrites, captures: desktop.captures, switches: desktop.switches,
      modelFrames, elapsedMs: Math.round(performance.now() - start),
      observations: engine.history.filter(item => item.kind === 'checkpoint_observation'),
      dispatches: desktop.dispatches }
  } finally {
    await engine?.dispose()
    await desktop.close()
  }
}

// Hold the first click acknowledgement and old model tail independently while
// the user takes over. The marker is typed into Chrome independently of the
// agent, so even a transient overwrite fails.
async function checkTakeover(request, ackDelayMs, modelTailDelayMs, trial, interruptibleWaits = false) {
  const desktop = new BrowserWindows(request, 0)
  const marker = 'user-' + trial
  const frames = []
  const marks = {}
  const firstAction = Promise.withResolvers()
  const releaseAck = Promise.withResolvers()
  const releaseModel = Promise.withResolvers()
  const act = desktop.act.bind(desktop)
  desktop.supportsStreamingType = false
  desktop.act = async payload => {
    if (payload.action === 'wait') {
      assert.ok(waitTakeover && !interruptibleWaits)
      assert.equal(payload.ms, 900)
      marks.wait = performance.now()
      firstAction.resolve()
    }
    const result = await act(payload)
    if (payload.action === 'click') {
      if (desktop.active.role === 'source') {
        firstAction.resolve()
        await releaseAck.promise
      } else {
        marks.clicked = performance.now()
        marks.clickedControl = (await desktop.state(desktop.active)).focus
      }
    }
    return result
  }
  let engine, timer, tailTimer, oldStream
  const run = async () => {
    await desktop.initialize(trial)
    engine = new SkydiveEngine({}, {
      native: desktop, platform: 'win32',
      config: { mode: 'external', actionCheckpoints: true, interruptibleWaits, maxActionsPerStep: 8, maxSteps: 5,
        showOverlayHud: false, prewarmOnLoad: false, verifyBeforeDone: false,
        postActionSettleMs: 20, maxSettleWaitMs: 100, clickToTypeSettleMs: 0 },
      async streamImpl({ turns, signal, onTextDelta }) {
        const frame = desktop.frames.get(turns[0].jpegBuffer.toString('base64'))
        frames.push(frame.role)
        if (frames.length === 1) {
          assert.equal(frame.role, 'source')
          oldStream = { signal, onTextDelta }
          onTextDelta(waitTakeover ? 'w 900\nt obsolete\n' : 'c #1\nt obsolete\n')
          await releaseModel.promise
          onTextDelta('t late on old model return\n')
          return { text: '' }
        }
        assert.equal(frame.role, 'destination')
        assert.equal(frame.values.note, marker)
        if (frames.length === 2) {
          marks.frame = performance.now()
          assert.equal(frame.focus, 'note')
          assert.equal(frame.values.code, '')
          assert.match(turns[0].text, /HUMAN_TAKEOVER_NACK/)
          oldStream.onTextDelta('t late after resume\ndone obsolete\n')
        }
        const code = frame.controls.find(control => control.key === 'code')
        const text = code.val === 'cedar' ? 'done verified\n' : 'c #' + code.id + '\nt cedar\n'
        onTextDelta(text)
        return { text }
      },
    })
    engine.on('event', ({ type, data }) => {
      if (type === 'wait_started') {
        assert.ok(waitTakeover && interruptibleWaits)
        assert.equal(data.ms, 900)
        marks.wait = performance.now()
        firstAction.resolve()
      }
      if (type === 'state' && data.status === 'paused_takeover') marks.pause ??= performance.now()
    })
    const first = await engine.start('Fill Release code with cedar and leave both notes untouched.')
    await Promise.race([firstAction.promise, first.promise.then(() => { throw new Error('No initial action') })])
    if (waitTakeover) await sleep(100)
    const [source, destination] = desktop.pages
    assert.equal((await desktop.state(source)).focus, waitTakeover ? '' : 'note')
    const before = desktop.dispatches.length
    if (waitTakeover) assert.deepEqual(desktop.dispatches, interruptibleWaits ? [] : [{ action: 'wait', target: 'source' }])
    marks.preempt = performance.now()
    desktop.emit('preempt', { reason: 'physical_mouse_takeover' })
    assert.ok(oldStream.signal.aborted && marks.pause >= marks.preempt)
    await desktop.activate(destination)
    await desktop.evaluate(destination, "document.getElementById('note').focus()")
    await request('Input.insertText', { text: marker }, destination.sessionId)
    oldStream.onTextDelta('t late during pause\ndone obsolete\n')
    marks.resume = performance.now()
    tailTimer = setTimeout(() => {
      marks.modelRelease = performance.now()
      releaseModel.resolve()
    }, modelTailDelayMs)
    const pending = engine.resume('The release worksheet is open.')
    if (!waitTakeover) {
      await sleep(ackDelayMs)
      assert.equal(engine.getSnapshot().status, 'paused_takeover')
      assert.equal(desktop.dispatches.length, before)
      assert.deepEqual(frames, ['source'])
      marks.ackRelease = performance.now()
      releaseAck.resolve()
    }
    assert.equal((await first.promise).status, 'paused_takeover')
    const resumed = await pending
    assert.equal(resumed.runId, first.runId)
    const result = await resumed.promise
    assert.equal(result.status, 'completed')
    await releaseModel.promise
    const [a, b] = await Promise.all(desktop.pages.map(page => desktop.state(page)))
    assert.deepEqual(a.inputEvents, [])
    assert.deepEqual(b.inputEvents, [{ id: 'note', value: marker }, { id: 'code', value: 'cedar' }])
    assert.deepEqual(b.values, { note: marker, code: 'cedar' })
    assert.equal(a.values.note, '')
    assert.deepEqual(frames, ['source', 'destination', 'destination'])
    assert.equal(marks.clickedControl, 'code')
    assert.deepEqual(desktop.dispatches.slice(before), [
      { action: 'click', target: 'destination' }, { action: 'type', target: 'destination' },
    ])
    assert.ok(marks.frame >= (marks.ackRelease ?? marks.resume) && marks.clicked >= marks.frame)
    const ms = (start, end) => Number((marks[end] - marks[start]).toFixed(3))
    return { trial, status: result.status, modelFrames: frames, dispatches: desktop.dispatches,
      clickedControl: marks.clickedControl,
      ...(waitTakeover ? { interruptibleWaits, waitMs: 900, waitToPreemptMs: ms('wait', 'preempt') }
        : { ackDelayMs, ackReleaseToValidClickMs: ms('ackRelease', 'clicked') }),
      modelTailDelayMs, isolation: 'headless Chrome, scripted model, synthetic takeover event and independent bridge/model delays',
      inputEvents: { source: a.inputEvents, destination: b.inputEvents },
      preemptToPausedEventMs: ms('preempt', 'pause'), resumeToFrameMs: ms('resume', 'frame'),
      resumeToValidClickMs: ms('resume', 'clicked'),
      modelReleaseAfterResumeMs: ms('resume', 'modelRelease') }
  }
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Takeover trial timed out')), 12000)
    })
    return await Promise.race([run(), deadline])
  } finally {
    clearTimeout(timer)
    clearTimeout(tailTimer)
    releaseAck.resolve()
    releaseModel.resolve()
    await engine?.dispose()
    await desktop.close()
  }
}

// 25 voiced frames followed by the real client's 24-frame hangover.
// Let the filter settle before the first silent frame.
const tone = Buffer.from(Int16Array.from({ length: 25 * 320 },
  (_, i) => i % 320 < 240 ? 6000 * Math.sin(i * Math.PI / 16) : 0).buffer)

// Isolated Chrome integration for the voiceMicroTurn experiment. The first
// scripted model reply is held before any action, then a deterministic voice
// steer asks for the right field. With the experiment enabled the engine must
// abandon that reply and capture a fresh frame. The browser itself is real,
// while voice recognition and model output remain scripted.
async function checkVoiceMicro(request, enabled, trial, modelTailDelayMs, queued = false, fault = '', flushAfterMs = null, early = false, gap = null) {
  // Losing both routes leaves only the WAV upload as a barrier.
  // Check the actual timing below before attributing a write to either phase.
  const holdBeforeUpload = enabled && fault !== 'all-lost'
  const duringAsr = onsetRace && modelTailDelayMs > 1000
  const unguardedWrite = !holdBeforeUpload && !duringAsr
  // In the direction race both arms use micro-turns. Only the local
  // interpretation of a finalized direction differs between them.
  let semanticCalls = 0
  const desktop = new BrowserWindows(request, 0)
  const clicked = Promise.withResolvers()
  const acknowledge = Promise.withResolvers()
  const firstStream = Promise.withResolvers()
  const oldTail = Promise.withResolvers()
  const lateReply = Promise.withResolvers()
  const finishStream = Promise.withResolvers()
  const frames = []
  const marks = {}
  const inputStarts = []
  let engine, timer, tailTimer, server
  const run = async () => {
    await desktop.initialize(trial)
    const [source, destination] = desktop.pages
    await desktop.activate(destination)
    for (const page of desktop.pages) {
      await desktop.evaluate(page, `(() => {
        window.interactions = []
        for (const kind of ['focusin', 'focusout', 'click', 'input']) {
          document.addEventListener(kind, e => window.interactions.push({
            kind, id: e.target.id || e.target.tagName, focus: document.activeElement.id,
            ...(kind === 'input' ? {value: e.target.value} : {})
          }), true)
        }
      })()`)
    }
    desktop.supportsStreamingType = false
    const act = desktop.act.bind(desktop)
    desktop.act = async payload => {
      inputStarts.push(performance.now())
      const result = await act(payload)
      if (queued && payload.action === 'click' && !marks.clicked) {
        marks.clicked = performance.now()
        clicked.resolve()
        await acknowledge.promise
        marks.ack = performance.now()
      }
      if (payload.action === 'type') {
        const acknowledgedAt = performance.now()
        const state = await desktop.state(desktop.active)
        const last = state.inputEvents.at(-1)
        assert.equal(state.focus, last?.id)
        assert.equal(last?.value, payload.text)
        if (desktop.active === destination && last.id === 'code' && last.value === 'cedar') {
          marks.corrected ??= acknowledgedAt
        }
        if (last.id === 'note') marks.staleWrite ??= acknowledgedAt
      }
      return result
    }
    engine = new SkydiveEngine({}, {
      native: desktop, platform: 'win32',
      config: { mode: 'external', voiceMicroTurn: voiceRace || enabled, voiceFastDirection: onsetRace || inputRace || (directionRace && enabled),
        voiceInputHold: onsetRace || (inputRace && enabled), voiceOnsetHold: onsetRace && enabled, voiceEarlyGuard: early,
        maxActionsPerStep: 4, maxSteps: 4, showOverlayHud: false, prewarmOnLoad: false,
        verifyBeforeDone: false, postActionSettleMs: 20, maxSettleWaitMs: 100, clickToTypeSettleMs: 0 },
      async voiceInterpretImpl() {
        semanticCalls++
        if (directionRace) await sleep(240)
        return JSON.stringify({ intent: 'steer', steer: '改到右边' })
      },
      async streamImpl({ turns, signal, onTextDelta }) {
        const frame = desktop.frames.get(turns[0].jpegBuffer.toString('base64'))
        assert.equal(frame?.role, 'destination')
        const code = frame.controls.find(control => control.key === 'code')
        const note = frame.controls.find(control => control.key === 'note')
        frames.push({ step: turns[0].step, codeY: code.y, noteX: note.x, noteY: note.y, hash: frame.hash })
        if (frames.length === 1) {
          firstStream.resolve(signal)
          await oldTail.promise // Deliberately ignore the abort and deliver obsolete actions.
          marks.oldReply = performance.now()
          // Trigger speculative movement separately so a stray move cannot
          // escape detection just because it leaves no DOM focus/input event.
          onTextDelta(`c ${note.x} ${note.y} `)
          await Promise.resolve()
          onTextDelta('\nt cedar\n')
          // Keep the original run alive through upload even if the field
          // was already written. Neither arm may start a second task.
          if (onsetRace) await finishStream.promise
          onTextDelta('done left\n')
          lateReply.resolve()
        } else {
          marks.freshReply = performance.now()
          assert.match(turns[0].text, /LIVE_USER_VOICE.*改到右边/)
          assert.notEqual(code.y, frames[0].codeY, 'The right control moved during the old reply')
          onTextDelta('c #' + code.id + '\nt cedar\ndone right\n')
        }
        return { text: '' }
      },
    })
    const started = await engine.start('Type cedar in the left field.')
    const oldSignal = await Promise.race([firstStream.promise, started.promise.then(() => { throw new Error('No model call') })])
    if (queued) {
      // The full reply has returned. The browser already registered the click
      // but the bridge hasn't acknowledged it, so typing is still queued.
      oldTail.resolve()
      await Promise.all([lateReply.promise, clicked.promise])
      assert.equal((await desktop.state(destination)).focus, 'note')
    }
    await desktop.evaluate(destination, "document.getElementById('code').style.top = '280px'")
    marks.start = performance.now()
    if (voiceRace) tailTimer = setTimeout(() => oldTail.resolve(), modelTailDelayMs)
    const transcribe = async () => {
      marks.asrStart = performance.now()
      if (onsetRace) assert.equal(engine.getSnapshot().voiceInputPending, true)
      finishStream.resolve()
      await sleep(220)
      marks.asrEnd = performance.now()
      return '改到右边'
    }
    let voice
    if (onsetRace) {
      server = voiceServer(engine, transcribe)
      let onset, candidate
      const attempts = [], syncs = []
      const pcm = gap ? Buffer.from(tone) : tone
      if (gap) pcm.fill(0, 40 * 32, (40 + gap.ms) * 32)
      let followup
      function adjust(url) {
        marks.adjustedAt = performance.now()
        marks.event = url.includes('/resume?') ? 'resume' : 'end'
        if (gap && !gap.adaptive) return
        followup = server.post(url, Buffer.alloc(0))
        return followup
      }
      const snapshot = engine.getSnapshot()
      if (gap && !gap.adaptive) snapshot.voiceCandidateVersion = 1
      const { path, wav } = await endpoint(pcm, snapshot, url => {
        attempts.push(url)
        marks.onset ??= performance.now()
        if (fault === 'both-lost' || fault === 'all-lost') throw new Error('Notification lost')
        if (fault === 'both-stalled') return new Promise(() => {})
        if (fault === 'bad-ack') return { status: 200, body: { ok: true } }
        if (attempts.length === 1 && fault === 'lost') throw new Error('First notification lost')
        if (attempts.length === 1 && fault === 'stalled') return new Promise(() => {})
        marks.delivered = performance.now()
        onset = server.post(url)
        return onset
      }, true, { flushAfterMs, onCandidateEnd: adjust, onCandidateResume: adjust, onCandidate(url) {
        marks.candidate = performance.now()
        candidate = server.post(url)
        return candidate
      }, onSync(url, payload) {
        syncs.push(JSON.parse(payload).voiceOnset)
        if (fault === 'all-lost') throw new Error('Sync lost')
        marks.delivered = performance.now()
        onset = server.post(url, Buffer.from(payload))
        return onset
      } })
      marks.syncs = syncs.length
      assert.equal(Boolean(candidate), early)
      if (early) {
        assert.equal((await candidate).body.deferred, true)
        assert.ok(marks.candidate < marks.delivered)
      }
      if (gap) {
        assert.ok(marks.candidate < marks.oldReply && marks.oldReply < marks.delivered)
        const response = (await followup)?.body
        marks.adjusted = response?.extended ?? response?.released ?? false
      }
      assert.equal(syncs.length, Number(['both-lost', 'both-stalled', 'bad-ack', 'all-lost'].includes(fault)))
      if (syncs.length) {
        const query = new URL(path, 'http://fixture.invalid').searchParams
        assert.deepEqual(syncs[0], { turn: query.get('turn'), scope: query.get('scope'), cancel: false })
      }
      assert.equal(Boolean(onset), holdBeforeUpload)
      if (holdBeforeUpload) assert.equal((await onset).body.held, true)
      marks.attempts = attempts.length
      assert.equal(marks.attempts, fault ? 2 : Number(enabled))
      for (const url of attempts) assert.equal(url.replace('/onset', '/utterance'), path)
      assert.equal(engine.getSnapshot().voiceInputPending, holdBeforeUpload)
      assert.equal(engine.getSnapshot().runId, started.runId)
      assert.equal(engine.getSnapshot().status, 'running')
      marks.upload = performance.now()
      voice = (await server.post(path, wav)).body
      assert.equal(voice.intent, 'steer')
      assert.equal(voice.snapshot.runId, started.runId)
      if (duringAsr) assert.ok(marks.asrStart <= marks.oldReply && marks.oldReply < marks.asrEnd)
      else assert.ok(marks.oldReply < marks.upload)
      assert.ok((marks.oldReply - marks.start < 500) === (modelTailDelayMs < 500))
      if (holdBeforeUpload && !onsetWindowRace) assert.ok(marks.delivered < marks.oldReply)
      if (unguardedWrite) assert.ok(marks.staleWrite < marks.upload)
    } else voice = inputRace ? (await postVoice(engine, transcribe)).body : await engine.handleVoiceText('改到右边')
    if (voiceRace) {
      assert.equal(semanticCalls, directionRace && !enabled ? 1 : 0)
      if (onsetRace || enabled) {
        assert.equal(voice.routeMode, 'exact_voice_direction')
        assert.equal(oldSignal.aborted, true)
      }
    } else assert.equal(voice.hotInjected, true)
    if (queued) {
      await sleep(120)
      assert.equal(frames.length, 1)
      assert.equal(desktop.captures, 1)
      assert.deepEqual(desktop.dispatches.map(d => d.action), ['move', 'click'])
      acknowledge.resolve()
    } else if (!voiceRace) {
      assert.equal(oldSignal.aborted, enabled)
      tailTimer = setTimeout(() => oldTail.resolve(), modelTailDelayMs)
    }
    const result = await started.promise
    marks.complete = performance.now()
    assert.equal(result.status, 'completed', result.summary)
    await lateReply.promise
    await sleep(0)
    const [a, b] = await Promise.all([desktop.state(source), desktop.state(destination)])
    const [sourceEvents, events] = await Promise.all(desktop.pages.map(page => desktop.evaluate(page, 'window.interactions')))
    const interaction = id => [
      { kind: 'focusin', id, focus: id },
      { kind: 'click', id, focus: id },
      { kind: 'input', id, focus: id, value: 'cedar' },
    ]
    if (directionRace || inputRace) {
      const elapsed = time => time == null ? null : +(time - marks.start).toFixed(1)
      if (inputRace && enabled) assert.ok(marks.freshReply >= marks.asrEnd)
      assert.equal(a.focused, false)
      assert.deepEqual(sourceEvents, [])
      assert.deepEqual(a.inputEvents, [])
      const staleWrites = b.inputEvents.filter(e => e.id === 'note').length
      const correctedWrites = b.inputEvents.filter(e => e.id === 'code').length
      assert.equal(b.inputEvents.length, staleWrites + correctedWrites)
      assert.equal(b.focused, true)
      assert.equal(b.values.note, staleWrites ? 'cedar' : '')
      assert.equal(b.values.code, correctedWrites ? 'cedar' : '')
      if (enabled || modelTailDelayMs > 240 || !staleWrites) {
        assert.equal(voice.intent, 'steer')
        assert.deepEqual(events, interaction('code'))
        assert.deepEqual(b.inputEvents, [{ id: 'code', value: 'cedar' }])
        assert.deepEqual(desktop.dispatches.map(d => d.action), ['click', 'type'])
        assert.deepEqual(frames.map(frame => frame.step), [1, 1])
        assert.equal(b.focus, 'code')
        assert.ok(marks.freshReply <= marks.corrected && marks.corrected <= marks.complete)
      } else {
        // A reported completion alone is insufficient. Account for every
        // action, including the speculative move before the obsolete click.
        assert.equal(voice.intent, 'stale_voice')
        assert.deepEqual(events, interaction('note'))
        assert.deepEqual(b.inputEvents, [{ id: 'note', value: 'cedar' }])
        assert.deepEqual(desktop.dispatches.map(d => d.action), ['move', 'click', 'type'])
        assert.equal(b.focus, 'note')
        assert.equal(marks.corrected, undefined)
      }
      assert.ok(desktop.dispatches.every(d => d.target === 'destination'))
      return {
        trial, enabled, modelTailDelayMs, semanticDelayMs: inputRace ? 0 : 240, semanticCalls, status: result.status,
        ...(inputRace && { asrStartMs: elapsed(marks.asrStart), asrEndMs: elapsed(marks.asrEnd) }),
        voiceIntent: voice.intent, routeMode: voice.routeMode, staleWrites, correctedWrites,
        correctionToWriteMs: elapsed(marks.corrected), oldReplyMs: elapsed(marks.oldReply),
        frames, dispatches: desktop.dispatches, values: b.values, interactions: events,
        isolation: inputRace ? 'headless Chrome real JPEG/focus/input, PCM16 upload, scripted 220ms ASR and model'
          : 'headless Chrome real JPEG/focus/input, scripted transcript, semantic delay and model',
      }
    }
    // A move, click or write already on its way to Chrome may finish after
    // detection. Check the dispatch boundary separately from DOM effects.
    const oldActions = desktop.dispatches.slice(0, -2).map(d => d.action)
    if (onsetWindowRace) {
      assert.equal(inputStarts.length, desktop.dispatches.length)
      assert.deepEqual(oldActions, ['move', 'click', 'type'].slice(0, oldActions.length))
      if (gap) {
        // A fixed or shortened guard can expire before ordinary onset.
        // Count every stale action in that interval, including partial clicks.
        assert.ok(inputStarts.slice(0, -2).every(time => time >= marks.oldReply && time < marks.delivered))
      } else if (enabled) assert.ok(inputStarts.slice(0, -2).every(time => time < (marks.candidate ?? marks.delivered)))
      else assert.equal(oldActions.length, 3)
      assert.ok(inputStarts.at(-2) >= marks.freshReply)
    }
    const expectStaleWrite = onsetWindowRace ? oldActions.length === 3 : unguardedWrite
    const oldMove = onsetWindowRace ? oldActions.length >= 1 : queued || expectStaleWrite
    const oldClick = onsetWindowRace ? oldActions.length >= 2 : queued || expectStaleWrite
    const expected = expectStaleWrite ? [{ id: 'note', value: 'cedar' }] : []
    assert.deepEqual(a.inputEvents, [])
    assert.deepEqual(b.inputEvents, [...expected, { id: 'code', value: 'cedar' }])
    assert.deepEqual(b.values, { note: expectStaleWrite ? 'cedar' : '', code: 'cedar' })
    assert.equal(a.focused, false)
    assert.equal(b.focused, true)
    assert.equal(b.focus, 'code')
    assert.deepEqual(sourceEvents, [])
    assert.deepEqual(desktop.dispatches, [
      ...(oldMove ? ['move'] : []), ...(oldClick ? ['click'] : []), ...(expectStaleWrite ? ['type'] : []), 'click', 'type',
    ].map(action => ({ action, target: 'destination' })))
    assert.deepEqual(events, [
      ...(oldClick ? [...interaction('note').slice(0, expectStaleWrite ? 3 : 2), { kind: 'focusout', id: 'note', focus: '' }] : []),
      ...interaction('code'),
    ])
    const admitted = onsetWindowRace ? !enabled || marks.oldReply < marks.delivered : oldClick
    assert.deepEqual(frames.map(frame => frame.step), admitted ? [1, 2] : [1, 1])
    // This fixture hashes the active tab and field values, not layout or pixels.
    // Moving the target alone cannot invalidate that hash.
    assert.equal(frames[0].hash === frames[1].hash, !expectStaleWrite)
    assert.ok(marks.start <= marks.freshReply && marks.freshReply <= marks.corrected && marks.corrected <= marks.complete)
    if (queued) assert.ok(marks.oldReply <= marks.clicked && marks.clicked <= marks.start &&
      marks.start <= marks.ack && marks.ack <= marks.freshReply)
    else assert.ok(marks.start <= marks.oldReply)
    if (enabled && modelTailDelayMs === 900) assert.ok(marks.complete < marks.oldReply)
    else assert.ok(marks.oldReply <= marks.freshReply)
    if (onsetRace) {
      assert.ok(marks.upload <= marks.asrStart && marks.asrEnd <= marks.freshReply)
      assert.equal(marks.staleWrite !== undefined, expectStaleWrite)
      assert.ok(desktop.dispatches.every(d => d.target === 'destination'))
    }
    const elapsed = time => time == null ? null : +(time - marks.start).toFixed(1)
    return {
      trial, enabled, modelTailDelayMs, status: result.status, frames, captures: desktop.captures,
      phase: onsetRace ? (duringAsr ? 'asr' : modelTailDelayMs < 500 ? 'speaking' : 'hangover')
        : queued ? 'click-awaiting-ack' : 'before-reply', dispatches: desktop.dispatches,
      ...(onsetRace && { fault, flushAfterMs, syncs: marks.syncs, attempts: marks.attempts, deliveredMs: elapsed(marks.delivered),
        onsetMs: elapsed(marks.onset), uploadMs: elapsed(marks.upload),
        staleWriteMs: elapsed(marks.staleWrite), asrStartMs: elapsed(marks.asrStart), asrEndMs: elapsed(marks.asrEnd),
        uploadToWriteMs: +(marks.corrected - marks.upload).toFixed(1), focus: b.focus, voiceIntent: voice.intent }),
      ...(gap && { gapMs: gap.ms, adaptive: gap.adaptive, event: marks.event ?? null,
        eventMs: elapsed(marks.adjustedAt), accepted: marks.adjusted }),
      ...(onsetWindowRace && { early, candidateMs: elapsed(marks.candidate), oldActions, inputStartsMs: inputStarts.map(elapsed),
        guardBeforeOldReply: (marks.candidate ?? marks.delivered) < marks.oldReply,
        guardBeforeFirstInput: (marks.candidate ?? marks.delivered) < inputStarts[0] }),
      ...(queued ? { clickMs: elapsed(marks.clicked), ackMs: elapsed(marks.ack) } : {}),
      staleWrites: b.inputEvents.filter(event => event.id === 'note').length,
      correctedWrites: b.inputEvents.filter(event => event.id === 'code').length,
      correctionToWriteMs: elapsed(marks.corrected), oldReplyMs: elapsed(marks.oldReply),
      freshReplyMs: elapsed(marks.freshReply), completedMs: elapsed(marks.complete),
      hashScope: 'modeled tab and field values only; excludes layout and pixels',
      values: b.values, inputEvents: b.inputEvents, interactions: events,
      isolation: onsetRace
        ? 'headless Chrome real JPEG/focus/input, timed from 500ms PCM tone start, actual client VAD, scripted ASR and model'
        : 'headless Chrome real JPEG/focus/input with scripted voice intent and model',
    }
  }
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Voice micro-turn trial timed out')), 12000)
    })
    return await Promise.race([run(), deadline])
  } finally {
    clearTimeout(timer)
    clearTimeout(tailTimer)
    acknowledge.resolve()
    oldTail.resolve()
    finishStream.resolve()
    server?.dispose()
    await engine?.dispose()
    await desktop.close()
  }
}

let connection
try {
  connection = await connect()
  const rows = []
  if (sensePath) {
    const { speechHandoff } = await import('./voice-browser-speech.mjs')
    rows.push(...await speechHandoff(() => new BrowserWindows(connection.request, 0), sensePath))
  }
  for (let trial = 1; !sensePath && trial <= 3; trial++) {
    if (gapRace) {
      for (const ms of [80, 120, 140, 160, 180, 200, 240]) {
        for (const adaptive of trial % 2 ? [false, true] : [true, false]) {
          rows.push(await checkVoiceMicro(connection.request, true, trial, 100, false, '', null, true, { ms, adaptive }))
        }
      }
      continue
    }
    if (voiceRace) {
      for (const delayMs of onsetWindowRace ? [50, 100, 130, 160] : onsetRace ? [250, 690, 880] : [50, 400]) {
        if (onsetWindowRace) {
          const arms = [[false, false], [true, false], [true, true]]
          for (let i = 0; i < arms.length; i++) {
            const [enabled, early] = arms[(i + trial - 1) % arms.length]
            rows.push(await checkVoiceMicro(connection.request, enabled, trial, delayMs, false, '', null, early))
          }
          continue
        }
        for (const enabled of trial % 2 ? [false, true] : [true, false]) {
          rows.push(await checkVoiceMicro(connection.request, enabled, trial, delayMs))
        }
      }
      if (onsetRace && !onsetWindowRace) {
        for (const fault of ['lost', 'stalled']) {
          rows.push(await checkVoiceMicro(connection.request, true, trial, 350, false, fault))
        }
        for (const fault of ['both-lost', 'all-lost']) {
          for (const delayMs of [350, 1100]) {
            rows.push(await checkVoiceMicro(connection.request, true, trial, delayMs, false, fault))
          }
        }
        rows.push(await checkVoiceMicro(connection.request, true, trial, 420, false, 'both-stalled'))
        rows.push(await checkVoiceMicro(connection.request, true, trial, 350, false, 'bad-ack'))
        rows.push(await checkVoiceMicro(connection.request, true, trial, 250, false, '', 120))
      }
      continue
    }
    if (voiceMicro) {
      for (const delayMs of [0, 900]) {
        for (const enabled of trial % 2 ? [false, true] : [true, false]) {
          rows.push(await checkVoiceMicro(connection.request, enabled, trial, delayMs))
        }
      }
      for (const enabled of trial % 2 ? [true, false] : [false, true]) {
        rows.push(await checkVoiceMicro(connection.request, enabled, trial, 0, true))
      }
      continue
    }
    if (waitTakeover) {
      for (const interruptible of trial % 2 ? [false, true] : [true, false]) {
        rows.push(await checkTakeover(connection.request, null, 0, trial, interruptible))
      }
      continue
    }
    for (const delayMs of [0, 250]) {
      if (takeover) {
        for (const modelTailDelayMs of [0, 900]) {
          rows.push(await checkTakeover(connection.request, delayMs, modelTailDelayMs, trial))
        }
      } else {
        for (const actionCheckpoints of [false, true]) rows.push(await compare(connection.request, actionCheckpoints, delayMs, trial))
      }
    }
  }
  console.log(JSON.stringify(rows, null, 2))
  if (sensePath) {
    assert.ok(rows.every(row => row.passed), 'Inspect the failed speech handoffs above')
  } else if (!takeover && !waitTakeover && !voiceMicro && !voiceRace) {
    assert.ok(rows.every(row => row.status === 'completed' && row.independentSuccess && row.switches === 1))
    assert.ok(rows.every(row => !row.focus.source && row.focus.destination && row.focus.destinationControl === 'code'))
    assert.ok(rows.every(row => row.wrongWrites === (row.mode === 'fixed8' ? 1 : 0)))
    assert.ok(rows.every(row => row.mode === 'checkpoints8' || row.unexpectedWrites[0].target === (row.delayMs ? 'source' : 'destination')))
    assert.ok(rows.filter(row => row.mode === 'checkpoints8').every(row =>
      row.modelFrames[1] === 'destination' && row.observations.some(observation => observation.outcome === 'stable')))
  }
} finally {
  connection?.socket.close()
  chrome.kill()
  if (chrome.exitCode == null) await Promise.race([once(chrome, 'exit').catch(() => {}), sleep(1000)])
  if (dirname(resolve(profile)) === root && basename(profile).startsWith('skydive-window-fixture-')) {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}
