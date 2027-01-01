// node bench/drag-permit-browser.mjs [chrome-executable] > results.json
// Replay geometry only. Speech, loss and check timing are simulated.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { simulateDrag } from './drag-permit-loss.mjs'

function install(radius, acceptAnywhere) {
  document.body.innerHTML = '<div id="goal"></div><div id="item"></div>'
  const goal = document.getElementById('goal')
  const item = document.getElementById('item')
  function place(el, x, r) {
    el.style.cssText = 'position:absolute;top:100px;transform:translate(-50%,-50%);' +
      'background:steelblue;left:' + x + 'px;width:' + (2*r+1) + 'px;height:41px'
  }
  place(goal, 460, radius)
  place(item, 100, 6)
  window.drop = null
  item.onmousedown = down => {
    item.style.pointerEvents = 'none'
    let moves = 0
    document.onmousemove = event => {
      if (event.buttons === 1) {
        moves++
        item.style.left = event.clientX + 'px'
      }
    }
    document.onmouseup = up => {
      document.onmousemove = document.onmouseup = null
      const hit = document.elementFromPoint(up.clientX, up.clientY) === goal
      const committed = acceptAnywhere || hit
      item.style.left = (committed ? up.clientX : down.clientX) + 'px'
      const rect = item.getBoundingClientRect()
      window.drop = { trusted: down.isTrusted && up.isTrusted, moves, hit, committed,
        releaseX: up.clientX, releaseY: up.clientY, finalX: rect.x + rect.width / 2,
        finalY: rect.y + rect.height / 2 }
    }
  }
  return devicePixelRatio
}

const profile = await mkdtemp(join(tmpdir(), 'drag-permit-'))
const chrome = spawn(process.argv[2] || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-component-update', '--force-device-scale-factor=1', '--window-size=800,600', 'about:blank',
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
const closed = once(chrome, 'close').catch(() => {})
const input = chrome.stdio[3]
const output = chrome.stdio[4].setEncoding('utf8')[Symbol.asyncIterator]()
let buffer = '', id = 0, sessionId
// Serial CDP commands over private pipes. Ignore unsolicited events.
async function send(method, params = {}) {
  input.write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0')
  for (;;) {
    while (!buffer.includes('\0')) {
      const chunk = await output.next()
      if (chunk.done) throw new Error('Chrome closed during ' + method)
      buffer += chunk.value
    }
    const end = buffer.indexOf('\0')
    const message = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    if (message.id !== id) continue
    if (message.error) throw new Error(message.error.message)
    return message.result
  }
}

async function evaluate(expression) {
  const response = await send('Runtime.evaluate', { expression, returnByValue: true })
  assert.ok(!response.exceptionDetails, response.exceptionDetails?.text)
  return response.result.value
}

async function replay(row, model, radius) {
  const anywhere = model === 'any-release'
  assert.equal(await evaluate('(' + install + ')(' + radius + ',' + anywhere + ')'), 1)
  const mouse = (type, x) => send('Input.dispatchMouseEvent', {
    type, x, y: 100, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  })
  let x = 100
  await mouse('mousePressed', x)
  for (let step = 1; step <= row.moved; step++) {
    x = 100 + 360 * step / row.steps
    await mouse('mouseMoved', x)
  }
  await mouse('mouseReleased', x)
  const observed = await evaluate('window.drop')
  const predicted = anywhere ? row.anyReleaseCommit : row.inTarget
  assert.equal(observed.trusted, true)
  assert.equal(observed.moves, row.moved)
  assert.equal(observed.releaseX, row.x)
  assert.equal(observed.releaseY, 100)
  assert.equal(observed.hit, row.inTarget)
  assert.equal(observed.committed, predicted)
  assert.equal(observed.finalX, predicted ? row.x : 100)
  assert.equal(observed.finalY, 100)
  return { model, ...row, predicted, observed }
}

const watchdog = setTimeout(() => chrome.kill(), 30000)
try {
  await once(chrome, 'spawn')
  const { product } = await send('Browser.getVersion')
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
  const rows = []
  const lost = ['candidate', 'retry', 'onset', 'onsetRetry', 'sync']
  for (const speechAt of [0, Infinity]) {
    for (const policy of ['notifications', 'up-only', 'both', 'before-entry']) {
      for (const [model, targetRadius] of [['narrow', 4], ['wide', 30], ['any-release', 4]]) {
        const row = simulateDrag({ steps: 18, speechAt, lost, policy, targetRadius })
        rows.push({ scenario: speechAt === 0 ? 'noticesLost' : 'quiet', ...await replay(row, model, targetRadius) })
      }
    }
  }
  console.log(JSON.stringify({ product, lost, scope: 'Headless mouse replay of simulated stops. Any-release uses a 4px gate and accepts every release. No native OS input or real speech.', rows }, null, 2))
} finally {
  clearTimeout(watchdog)
  chrome.kill()
  await closed
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
}
