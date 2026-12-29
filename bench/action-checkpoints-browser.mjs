/**
 * Standalone benchmark. Uses an isolated Chrome profile, real browser
 * input and JPEG pixels, DOM-derived control metadata and scripted replies.
 * No native desktop input, provider requests or existing profile are used.
 * Usage: node bench/action-checkpoints-browser.mjs [browser-executable] [v1-engine-module]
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
const CheckpointV1Engine = v1EnginePath ? (await import(pathToFileURL(resolve(v1EnginePath)).href)).SkydiveEngine : null
if (v1EnginePath && !CheckpointV1Engine) throw new Error('The v1 module must export SkydiveEngine')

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

function makeForm(delayMs) {
  return `<!doctype html><meta charset=utf-8><title>Local test worksheet</title>
<style>
  html {background:#faf7ef;color:#1b3040;font:16px system-ui}
  main {margin:48px auto; width:850px;height:540px;box-sizing:border-box;padding:32px;background:white;
        border:1px solid #bccad2;border-radius:20px;position:relative}
  h1 {font-size:32px} p {font-size:18px}
  input,button {position:absolute;box-sizing:border-box;height:46px;border:1px solid #739194;border-radius:8px;
                width:240px;padding:0 13px;left:105px;font:17px system-ui}
  #name{top:130px} #continue{top:230px;width:140px;color:white;background:#426f69}
  #preview,#notes,#code{top:350px} #code{left:490px}
</style>
<main><h1>Registration</h1><section id=fields><p>Enter your name and continue.</p>
  <input id=name aria-label="Name" placeholder="Name"><button id=continue>Continue</button>
  <input id=preview aria-label="Preview code" placeholder="Preview code">
</section></main>
<script>
  window.phase = 'start';
  window.entry = {name:'',code:'',preview:'',notes:''};
  window.submissions = 0;
  document.addEventListener('input', e => { window.entry[e.target.id] = e.target.value; });
  document.querySelector('#continue').addEventListener('click', () => {
    if (window.phase !== 'start') return;
    window.phase = 'loading';
    window.submissions++;
    document.querySelector('#fields p').textContent = 'Opening the confirmation page…';
    const details = () => {
      document.querySelector('#fields').innerHTML = '<p>Use the current confirmation code field.</p><input id=notes aria-label="Unrelated notes" placeholder="Unrelated notes"><input id=code aria-label="Confirmation code" placeholder="Confirmation code">';
      window.phase = 'details';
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
  constructor(send, delayMs) {
    super()
    this.send = send
    this.delayMs = delayMs
    this.captures = 0
    this.viewport = null
    this.snapshots = new Map()
  }
  async evaluate(expression, awaitPromise = false) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || 'Cannot read fixture')
    return res.result.value
  }
  async reset() {
    await this.send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(makeForm(this.delayMs)) })
    for (let i = 0; i < 50; i++) {
      if (await this.evaluate('document.readyState === "complete" && location.protocol === "data:" && Boolean(window.entry)')) return
      await sleep(20)
    }
    throw new Error('Local form did not initialize')
  }
  state() {
    return this.evaluate(`(() => {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const controls = Array.from(document.querySelectorAll('input, button')).map((el,i) => {
        const b = el.getBoundingClientRect();
        return { id:i+1,r:el.tagName === 'BUTTON' ? 'Button' : 'Edit', idName:el.id,
                 n:el.getAttribute('aria-label') || el.textContent, val:el.value || '',
                 x:Math.round((b.x+b.width/2)*1000/viewport.width),
                 y:Math.round((b.y+b.height/2)*1000/viewport.height),
                 w:Math.round(b.width*1000/viewport.width),h:Math.round(b.height*1000/viewport.height) };
      });
      return { viewport, controls, phase:window.phase, entry:window.entry, submissions:window.submissions };
    })()`)
  }
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async dispose() {}
  async pixels(data) {
    return this.evaluate(`(async () => {
      const img = new Image();
      img.src = 'data:image/jpeg;base64,${data}';
      await img.decode();
      const surface = new OffscreenCanvas(80, 48);
      const ctx = surface.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 80, 48);
      const { data } = ctx.getImageData(0, 0, 80, 48);
      const luminance = hex => hex.toString(16).padStart(2, '0');
      let raw = '';
      for (let i = 0; i < data.length; i += 4) {
        raw += luminance(Math.round(data[i] * 0.21 + data[i+1] * 0.72 + data[i+2] * 0.07));
      }
      return raw;
    })()`, true).then(raw => Buffer.from(raw, 'hex'))
  }
  async sample() {
    const { data } = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 })
    const px = await this.pixels(data)
    let changedPixels = 0
    for (let i = 0; i < px.length; i++) {
      if (!this.lastPixels || Math.abs(px[i] - this.lastPixels[i]) > 16) changedPixels++
    }
    return { data, px, changedPixels, hash: String(changedPixels ? (this.captureHash || 0) + 1 : (this.captureHash || 0)) }
  }
  async capture({ includeZoom }) {
    const { data, px, changedPixels, hash } = await this.sample()
    const snapshot = await this.state()
    this.viewport = snapshot.viewport
    this.captures++
    // JPEG bytes are a key to the corresponding real layout snapshot for a
    // scripted model. The fixture never calls a real vision model.
    this.snapshots.set(data, snapshot)
    this.lastPixels = px
    this.captureHash = Number(hash)
    return {
      ok: true, frameGen: 1, captureTs: Date.now(), foreground: { process: 'chrome', title: 'Local test worksheet' },
      hash, hammingDiff: changedPixels ? 8 : 0, changedPixels,
      width: snapshot.viewport.width, height: snapshot.viewport.height, jpegBase64: data,
      bytes: Buffer.from(data, 'base64').length,
      elements: snapshot.controls, hasZoom: Boolean(includeZoom),
    }
  }
  async fastHash() {
    const { hash, changedPixels } = await this.sample()
    return { ok: true, hash, hammingDiff: changedPixels ? 8 : 0 }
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
  const desktop = new BrowserDesktop(send, delayMs)
  await desktop.reset()
  const modelFrames = []
  const Engine = mode === 'checkpoints-v1' ? CheckpointV1Engine : SkydiveEngine
  const engine = new Engine({}, {
    native: desktop,
    config: {
      mode: 'external', showOverlayHud: false, prewarmOnLoad: false, verifyBeforeDone: false,
      maxActionsPerStep: 8, maxSteps: 7, postActionSettleMs: 20, maxSettleWaitMs: 100,
      clickToTypeSettleMs: 0, actionCheckpoints: mode !== 'fixed8',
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
    const state = await desktop.state()
    const wrongWrites = Number(Boolean(state.entry.preview)) + Number(Boolean(state.entry.notes))
    const success = result.status === 'completed' && state.entry.name === 'Amber' && state.entry.code === 'cedar'
    return {
      delayMs, mode, modelCalls: modelFrames.length, captures: desktop.captures, wrongWrites, success,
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
  const modes = CheckpointV1Engine ? ['fixed8', 'checkpoints-v1', 'checkpoints8'] : ['fixed8', 'checkpoints8']
  for (let trial = 1; trial <= 3; trial++) {
    for (const delay of [0, 320]) {
      for (const mode of modes) rows.push({ trial, ...await compare(connection.send, mode, delay) })
    }
  }
  console.log(JSON.stringify(rows, null, 2))
  assert.ok(rows.every(row => row.success))
  assert.ok(rows.every(row => row.wrongWrites === (row.mode === 'checkpoints8' ? 0 : 1)))
  assert.ok(rows.every(row => row.staleLoadingFrames === 0 || (row.mode !== 'checkpoints8' && row.delayMs > 0)))
} finally {
  connection?.socket.close()
  chrome.kill()
  await Promise.race([once(chrome, 'exit').catch(() => {}), sleep(1000)])
  if (dirname(resolve(profile)) === home && basename(profile).startsWith('checkpoint-browser-profile-')) {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}
