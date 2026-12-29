/**
 * Standalone benchmark. Uses an isolated Chrome profile, real browser
 * input and JPEG pixels, DOM-derived control metadata and scripted replies.
 * No native desktop input, provider requests or existing profile are used.
 * Usage: node bench/action-checkpoints-browser.mjs [browser-executable] [v1-engine-module]
 * CHECKPOINT_BROWSER_SCENARIO=animated adds unrelated repainting to the delayed form.
 * CHECKPOINT_BROWSER_SCENARIO=skeleton replaces the form with a visible loading indicator.
 * CHECKPOINT_BROWSER_SCENARIO=slow extends the repaint delay to 500 ms.
 * CHECKPOINT_BROWSER_V2_ENGINE can point at a V2 engine.js for a side-by-side comparison.
 * CHECKPOINT_BROWSER_V3_FULL_ONLY=1 adds a V3 run without observer probes.
 */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { SkydiveEngine } from '../lib/engine.js'
const [explicitBrowser, v1EnginePath] = process.argv.slice(2)
const scenario = process.env.CHECKPOINT_BROWSER_SCENARIO || 'default'
if (!['default', 'animated', 'skeleton', 'slow'].includes(scenario)) throw new Error('Unknown checkpoint browser scenario: ' + scenario)
const v2EnginePath = process.env.CHECKPOINT_BROWSER_V2_ENGINE
const includeV3FullOnly = process.env.CHECKPOINT_BROWSER_V3_FULL_ONLY === '1'
const CheckpointV1Engine = v1EnginePath ? (await import(pathToFileURL(resolve(v1EnginePath)).href)).SkydiveEngine : null
const CheckpointV2Engine = v2EnginePath ? (await import(pathToFileURL(resolve(v2EnginePath)).href)).SkydiveEngine : null
if (v1EnginePath && !CheckpointV1Engine) throw new Error('The v1 module must export SkydiveEngine')
if (v2EnginePath && !CheckpointV2Engine) throw new Error('The v2 module must export SkydiveEngine')

const home = resolve(tmpdir())
const executable = [
  explicitBrowser,
  join(process.env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
  join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find(path => path && existsSync(path))
if (!executable) throw new Error('Pass a Chrome or Edge executable as the first argument')
const profile = await mkdtemp(join(home, 'checkpoint-browser-profile-'))
const chrome = spawn(executable, [
  '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
  '--window-size=1000,720', 'about:blank',
], { windowsHide: true, stdio: 'ignore' })
chrome.once('error', error => console.error(error.message))

const PIXEL_WIDTH = 80
const PIXEL_HEIGHT = 48
const PHASE_MARKER_SIZE = 16
const PHASE_COLORS = { start: '#e22936', loading: '#27d85c', details: '#3d4bea' }
const PHASE_CHANNELS = Object.keys(PHASE_COLORS)

function readFixtureState() {
  const viewport = { width: window.innerWidth, height: window.innerHeight }
  const controls = Array.from(document.querySelectorAll('input, button, [role="progressbar"]')).map((el, i) => {
    const b = el.getBoundingClientRect()
    return {
      id: i + 1, r: el.getAttribute('role') || (el.tagName === 'BUTTON' ? 'Button' : 'Edit'), idName: el.id,
      n: el.getAttribute('aria-label') || el.textContent, val: el.value || '',
      x: Math.round((b.x + b.width / 2) * 1000 / viewport.width),
      y: Math.round((b.y + b.height / 2) * 1000 / viewport.height),
      w: Math.round(b.width * 1000 / viewport.width), h: Math.round(b.height * 1000 / viewport.height),
    }
  })
  return { viewport, controls, phase: window.phase, entry: window.entry, submissions: window.submissions }
}

function pixelDifference(before, after) {
  if (!before) return { changedPixels: after.length, diffBox: null }
  let changedPixels = 0
  let left = PIXEL_WIDTH, right = -1, top = PIXEL_HEIGHT, bottom = -1
  for (let i = 0; i < after.length; i++) {
    if (Math.abs(before[i] - after[i]) <= 16) continue
    changedPixels++
    const x = i % PIXEL_WIDTH, y = Math.floor(i / PIXEL_WIDTH)
    left = Math.min(left, x); right = Math.max(right, x)
    top = Math.min(top, y); bottom = Math.max(bottom, y)
  }
  const normalize = (value, limit) => Math.round(value * 1000 / limit)
  return { changedPixels, diffBox: changedPixels ? [normalize(left, PIXEL_WIDTH), normalize(top, PIXEL_HEIGHT),
    normalize(right + 1, PIXEL_WIDTH), normalize(bottom + 1, PIXEL_HEIGHT)] : null }
}

function differenceHash(px) {
  let bits = 0n
  for (let y = 0; y < 8; y++) {
    let previous
    for (let x = 0; x < 9; x++) {
      const left = Math.floor(x * PIXEL_WIDTH / 9)
      const right = Math.floor((x + 1) * PIXEL_WIDTH / 9)
      const top = Math.floor(y * PIXEL_HEIGHT / 8)
      const bottom = Math.floor((y + 1) * PIXEL_HEIGHT / 8)
      let sum = 0
      for (let sy = top; sy < bottom; sy++) {
        for (let sx = left; sx < right; sx++) sum += px[sy * PIXEL_WIDTH + sx]
      }
      const value = Math.round(sum / ((bottom - top) * (right - left)))
      if (x > 0 && previous > value) bits |= 1n << BigInt(y * 8 + x - 1)
      previous = value
    }
  }
  return bits.toString(16).padStart(16, '0')
}

function hammingDistance(a, b) {
  let remaining = BigInt(`0x${a}`) ^ BigInt(`0x${b}`)
  let distance = 0
  while (remaining) {
    remaining &= remaining - 1n
    distance++
  }
  return distance
}

let nextFixtureId = 0

function makeForm(delayMs, fixtureId) {
  return `<!doctype html><meta charset=utf-8><title>Local test worksheet</title>
<style>
  html {background:#faf7ef;color:#1b3040;font:16px system-ui}
  #phase-marker {position:fixed;top:0;left:0;width:${PHASE_MARKER_SIZE}px;height:${PHASE_MARKER_SIZE}px;
                 pointer-events:none;background:${PHASE_COLORS.start}}
  main {margin:48px auto; width:850px;height:540px;box-sizing:border-box;padding:32px;background:white;
        border:1px solid #bccad2;border-radius:20px;position:relative}
  h1 {font-size:32px} p {font-size:18px}
  input,button {position:absolute;box-sizing:border-box;height:46px;border:1px solid #739194;border-radius:8px;
                width:240px;padding:0 13px;left:105px;font:17px system-ui}
  #name{top:130px} #continue{top:230px;width:140px;color:white;background:#426f69}
  #preview,#notes,#code{top:350px} #code{left:490px}
  #progress{position:absolute;left:105px;top:230px;width:300px;height:46px;background:#e1e9eb;
            border-radius:8px;display:grid;place-items:center}
  ${scenario === 'animated' ? `
  #activity {position:absolute;right:36px;top:36px;width:212px;height:142px;border-radius:12px;
             animation:activity 251ms steps(1,end) infinite}
  @keyframes activity {
    0%  {background:linear-gradient(90deg,#f0cb67 25%,#313a63 25%)}
    25% {background:linear-gradient(90deg,#f0cb67 50%,#313a63 50%)}
    50% {background:linear-gradient(90deg,#f0cb67 75%,#313a63 75%)}
    75% {background:linear-gradient(90deg,#313a63 50%,#f0cb67 50%)}
  }
  ` : ''}
</style>
<div id=phase-marker aria-hidden=true></div>
<main><h1>Registration</h1>${scenario === 'animated' ? '<aside id=activity aria-hidden=true></aside>' : ''}
<section id=fields><p>Enter your name and continue.</p>
  <input id=name aria-label="Name" placeholder="Name"><button id=continue>Continue</button>
  <input id=preview aria-label="Preview code" placeholder="Preview code">
</section></main>
<script>
  const colors = ${JSON.stringify(PHASE_COLORS)};
  const setPhase = phase => {
    window.phase = phase;
    document.querySelector('#phase-marker').style.backgroundColor = colors[phase];
  };
  setPhase('start');
  window.fixtureId = ${fixtureId};
  window.entry = {name:'',code:'',preview:'',notes:''};
  window.submissions = 0;
  document.addEventListener('input', e => { window.entry[e.target.id] = e.target.value; });
  document.querySelector('#continue').addEventListener('click', () => {
    if (window.phase !== 'start') return;
    setPhase('loading');
    window.submissions++;
    if (${scenario === 'skeleton'}) {
      document.querySelector('#fields').innerHTML = '<p>Opening the confirmation page…</p><div id=progress role=progressbar aria-label="Loading confirmation page">Loading…</div>';
    } else {
      document.querySelector('#fields p').textContent = 'Opening the confirmation page…';
    }
    const details = () => {
      document.querySelector('#fields').innerHTML = '<p>Use the current confirmation code field.</p><input id=notes aria-label="Unrelated notes" placeholder="Unrelated notes"><input id=code aria-label="Confirmation code" placeholder="Confirmation code">';
      setPhase('details');
    };
    if (${delayMs}) setTimeout(details, ${delayMs}); else details();
  });
</script>`
}

async function connect() {
  let endpoint
  for (let i = 0; i < 120 && chrome.exitCode === null; i++) {
    try {
      const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]
      const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
      endpoint = targets.find(target => target.type === 'page')?.webSocketDebuggerUrl
      if (endpoint) break
    } catch {}
    await sleep(50)
  }
  if (!endpoint) throw new Error('Headless Chrome debugging endpoint unavailable')
  const socket = new WebSocket(endpoint)
  await Promise.race([once(socket, 'open'), once(socket, 'error').then(() => { throw new Error('WebSocket connection failed') })])
  const request = new Map()
  let id = 0
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data)
    const waiter = request.get(reply.id)
    if (!waiter) return
    request.delete(reply.id)
    clearTimeout(waiter.timer)
    if (reply.error) waiter.reject(Error(reply.error.message))
    else waiter.resolve(reply.result)
  })
  const send = (method, params) => new Promise((resolve, reject) => {
    const msgId = ++id
    const timer = setTimeout(() => {
      request.delete(msgId)
      reject(Error('CDP timeout for ' + method))
    }, 5000)
    request.set(msgId, { resolve, reject, timer })
    socket.send(JSON.stringify({ id: msgId, method, params }))
  })
  return { send, socket }
}

class BrowserDesktop extends EventEmitter {
  constructor(send, delayMs, mode) {
    super()
    this.send = send
    this.delayMs = delayMs
    this.captures = 0
    this.discardedCaptures = 0
    this.alignmentFailures = 0
    this.checkpointFastProbe = mode !== 'checkpoints-v3-full'
    this.probes = 0
    this.probeAttempts = 0
    this.captureMs = 0
    this.captureBytes = 0
    this.probeMs = 0
    this.probeBytes = 0
    this.viewport = null
    this.snapshots = new Map()
  }
  async evaluate(expression, awaitPromise = false) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || 'Cannot read fixture')
    return res.result.value
  }
  async reset() {
    const fixtureId = ++nextFixtureId
    await this.send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(makeForm(this.delayMs, fixtureId)) })
    for (let i = 0; i < 50; i++) {
      if (await this.evaluate(`document.readyState === "complete" && window.fixtureId === ${fixtureId} && Boolean(window.entry)`)) return
      await sleep(20)
    }
    throw new Error('Local form did not initialize')
  }
  state() {
    return this.evaluate(`(${readFixtureState})()`)
  }
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async dispose() {}
  async pixels(data, withSnapshot = false) {
    return this.evaluate(`(async () => {
      const img = new Image();
      img.src = 'data:image/jpeg;base64,${data}';
      await img.decode();
      const surface = new OffscreenCanvas(${PIXEL_WIDTH}, ${PIXEL_HEIGHT});
      const ctx = surface.getContext('2d', { willReadFrequently: true });
      let marker = null, snapshot = null;
      if (${withSnapshot}) {
        const center = ${PHASE_MARKER_SIZE / 2};
        const x = Math.floor(center * img.naturalWidth / window.innerWidth);
        const y = Math.floor(center * img.naturalHeight / window.innerHeight);
        ctx.drawImage(img, x, y, 1, 1, 0, 0, 1, 1);
        marker = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
        snapshot = (${readFixtureState})();
      }
      ctx.drawImage(img, 0, 0, ${PIXEL_WIDTH}, ${PIXEL_HEIGHT});
      // The marker is instrumentation, so exclude its margin from both the
      // full and reduced images used for pixel differences and hashes.
      ctx.fillStyle = '#faf7ef';
      const markerMargin = ${PHASE_MARKER_SIZE + 16};
      ctx.fillRect(0, 0, Math.ceil(markerMargin * ${PIXEL_WIDTH} / window.innerWidth),
                   Math.ceil(markerMargin * ${PIXEL_HEIGHT} / window.innerHeight));
      const { data } = ctx.getImageData(0, 0, ${PIXEL_WIDTH}, ${PIXEL_HEIGHT});
      const luminance = hex => hex.toString(16).padStart(2, '0');
      let raw = '';
      for (let i = 0; i < data.length; i += 4) {
        raw += luminance(Math.round(data[i] * 0.21 + data[i+1] * 0.72 + data[i+2] * 0.07));
      }
      return { raw, marker, snapshot, width:img.naturalWidth, height:img.naturalHeight };
    })()`, true).then(({ raw, ...sample }) => ({ ...sample, px: Buffer.from(raw, 'hex') }))
  }
  async capture({ includeZoom }) {
    const start = performance.now()
    let aligned
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data } = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 })
      const captureTs = Date.now()
      const bytes = Buffer.byteLength(data, 'base64')
      this.captures++
      this.captureBytes += bytes
      const { px, snapshot, marker } = await this.pixels(data, true)
      const channel = marker.findIndex((value, index) => marker.every((other, i) => i === index || value - other > 45))
      const imagePhase = PHASE_CHANNELS[channel]
      if (imagePhase && imagePhase === snapshot.phase) {
        aligned = { data, px, snapshot, bytes, captureTs }
        break
      }
      this.discardedCaptures++
      if (attempt === 1) {
        this.alignmentFailures++
        this.captureMs += performance.now() - start
        throw new Error(`Screenshot phase ${imagePhase || 'unknown'} differs from DOM phase ${snapshot.phase}`)
      }
    }
    const { data, px, snapshot, bytes, captureTs } = aligned
    const { changedPixels, diffBox } = pixelDifference(this.lastPixels, px)
    const hash = differenceHash(px)
    const hammingDiff = this.captureHash ? hammingDistance(this.captureHash, hash) : 64
    this.viewport = snapshot.viewport
    // JPEG bytes are a key to the corresponding real layout snapshot for a
    // scripted model. The fixture never calls a real vision model.
    this.snapshots.set(data, snapshot)
    this.lastPixels = px
    this.captureHash = hash
    this.captureMs += performance.now() - start
    return {
      ok: true, frameGen: 1, captureTs, foreground: { process: 'chrome', title: 'Local test worksheet' },
      hash, hammingDiff, changedPixels, diffBox,
      width: snapshot.viewport.width, height: snapshot.viewport.height, jpegBase64: data,
      bytes,
      elements: snapshot.controls, hasZoom: Boolean(includeZoom),
    }
  }
  async fastHash() {
    if (!this.viewport) return { ok: false }
    this.probeAttempts++
    const start = performance.now()
    const { width, height } = this.viewport
    // Scale the entire (unscrolled, device-scale 1) fixture viewport before
    // encoding. No layout snapshot or full-capture baseline is updated.
    const { data } = await this.send('Page.captureScreenshot', {
      format: 'jpeg', quality: 80, clip: { x: 0, y: 0, width, height, scale: 160 / width },
    })
    const reduced = await this.pixels(data)
    assert.ok(reduced.width <= 161 && reduced.width < width && reduced.height < height, 'Probe must return a reduced raster')
    const hash = differenceHash(reduced.px)
    this.probes++
    this.probeBytes += Buffer.byteLength(data, 'base64')
    this.lastProbeRaster = [reduced.width, reduced.height]
    const ms = performance.now() - start
    this.probeMs += ms
    return { ok: true, hash, hammingDiff: this.captureHash ? hammingDistance(this.captureHash, hash) : 64, ms }
  }
  async act(action) {
    if (action.action === 'click' || action.action === 'move') {
      const x = action.x * this.viewport.width / 1000
      const y = action.y * this.viewport.height / 1000
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      if (action.action === 'click') {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
        }
      }
    } else if (action.action === 'type' || action.action === 'type_delta') {
      await this.send('Input.insertText', { text: action.text })
    } else if (action.action === 'wait') {
      await sleep(action.ms)
    } else {
      return { ok: false, error: 'unexpected_browser_fixture_action' }
    }
    return { ok: true }
  }
}

async function compare(send, mode, delayMs) {
  const desktop = new BrowserDesktop(send, delayMs, mode)
  await desktop.reset()
  const modelFrames = []
  const Engine = mode === 'checkpoints-v1' ? CheckpointV1Engine : mode === 'checkpoints-v2' ? CheckpointV2Engine : SkydiveEngine
  const engine = new Engine({}, {
    native: desktop,
    // The fixture models the Windows reduced-raster capability on any host.
    platform: 'win32',
    config: {
      mode: 'external', showOverlayHud: false, prewarmOnLoad: false, verifyBeforeDone: false,
      maxActionsPerStep: 8, maxSteps: 7, postActionSettleMs: 20, maxSettleWaitMs: 100,
      clickToTypeSettleMs: 0, actionCheckpoints: mode !== 'fixed8', checkpointFastProbe: mode === 'checkpoints8',
    },
    async streamImpl({ turns, onTextDelta }) {
      const frame = desktop.snapshots.get(turns[0].jpegBuffer.toString('base64'))
      if (!frame) throw new Error('Missing layout snapshot for captured JPEG')
      modelFrames.push(frame.phase)
      const controls = frame.controls
      const coordinate = id => {
        const el = controls.find(row => row.idName === id)
        return 'c ' + el.x + ' ' + el.y + '\n'
      }
      const commands = frame.phase === 'start'
        ? [coordinate('name'), 't Amber\n', coordinate('continue'), coordinate('preview'), 't cedar\n']
        : frame.phase === 'loading'
          ? ['wait 150\n']
          : frame.entry.code !== 'cedar'
            ? [coordinate('code'), 't cedar\n']
            : ['done confirmation code verified\n']
      for (const command of commands) onTextDelta(command)
      return { text: commands.join(''), ttftMs: 0, totalMs: 0 }
    },
  })
  const start = performance.now()
  try {
    const result = await engine.runToCompletion('Fill out the local test worksheet with Amber and confirmation code cedar.')
    assert.equal(desktop.probes, desktop.probeAttempts, 'Every scheduled probe must produce a reduced image')
    assert.equal(desktop.alignmentFailures, 0, 'A mismatched image/layout pair must succeed on retry')
    const observations = engine.history.filter(item => item.kind === 'checkpoint_observation')
      .map(({ kind, ts, ...observation }) => observation)
    if (mode === 'checkpoints-v3-full') {
      assert.ok(observations.length > 0 && observations.every(item => item.probes === 0), 'Full-only must disable observer probes')
    }
    const state = await desktop.state()
    const wrongWrites = Number(Boolean(state.entry.preview)) + Number(Boolean(state.entry.notes))
    const success = result.status === 'completed' && state.entry.name === 'Amber' && state.entry.code === 'cedar'
    return {
      ...(scenario !== 'default' || v2EnginePath || includeV3FullOnly ? {
        scenario,
        probes: desktop.probes,
        probeBytes: desktop.probeBytes,
        probeRaster: desktop.lastProbeRaster ?? null,
        probeMs: Math.round(desktop.probeMs),
        captureBytes: desktop.captureBytes,
        captureMs: Math.round(desktop.captureMs),
        observations,
      } : {}),
      delayMs, mode, modelCalls: modelFrames.length, captures: desktop.captures, wrongWrites, success,
      discardedCaptures: desktop.discardedCaptures,
      staleLoadingFrames: modelFrames.filter(frame => frame === 'loading').length,
      elapsedMs: Math.round(performance.now() - start), entry: state.entry, modelFrames, summary: result.summary,
    }
  } finally {
    await engine.dispose()
  }
}

let connection
try {
  connection = await connect()
  const rows = []
  const modes = ['fixed8', ...(CheckpointV1Engine ? ['checkpoints-v1'] : []),
    ...(CheckpointV2Engine ? ['checkpoints-v2'] : []),
    ...(includeV3FullOnly ? ['checkpoints-v3-full'] : []), 'checkpoints8']
  for (let trial = 1; trial <= 3; trial++) {
    for (const delay of scenario === 'default' ? [0, 320] : [scenario === 'slow' ? 500 : 320]) {
      for (const mode of modes) rows.push({ trial, ...await compare(connection.send, mode, delay) })
    }
  }
  console.log(JSON.stringify(rows, null, 2))
  const isV3 = row => ['checkpoints8', 'checkpoints-v3-full'].includes(row.mode)
  assert.ok(rows.every(row => row.success || (scenario === 'skeleton' && !isV3(row))))
  assert.ok(rows.every(row => {
    if (scenario === 'skeleton') return !isV3(row) || row.wrongWrites === 0
    return row.wrongWrites === (['fixed8', 'checkpoints-v1'].includes(row.mode) ? 1 : 0)
  }))
  if (scenario === 'default') {
    assert.ok(rows.every(row => row.staleLoadingFrames === 0 || (row.mode !== 'checkpoints8' && row.delayMs > 0)))
  }
} finally {
  connection?.socket.close()
  chrome.kill()
  await Promise.race([once(chrome, 'exit').catch(() => {}), sleep(1000)])
  if (dirname(resolve(profile)) === home && basename(profile).startsWith('checkpoint-browser-profile-')) {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}
