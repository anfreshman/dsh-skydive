import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'
import { fixture } from '../bench/voice-micro-turn.mjs'
import { voiceServer } from '../bench/voice-upload-fixture.mjs'

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

// Run the whole client against an in-memory DSH host. Provide a synthetic
// AudioContext, hook storage, and a surface for the pet's HTML and handlers.
async function setup(t, { offline = false, nativePet = false } = {}) {
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: true, voiceFastDirection: true })
  const run = await engine.start('选择左边')
  await f.ready
  const speech = Promise.withResolvers(), recognizing = Promise.withResolvers()
  const http = voiceServer(engine, () => { recognizing.resolve(); return speech.promise })
  const listeners = [], requests = [], buttons = new Map()
  const changes = []
  const audio = { connect() {}, disconnect() {} }
  const host = {
    get firstChild() { return !!this.innerHTML },
    querySelector(selector) {
      if (!this.innerHTML?.includes('id="' + selector.slice(1) + '"')) return null
      return { style: {}, addEventListener: (event, fn) => buttons.set(selector + event, fn) }
    },
  }
  let spec, dispose, deadline
  const sandbox = {
    setTimeout(fn, ms) {
      if (ms !== 240) return setTimeout(fn, ms)
      deadline = fn
      return fn
    },
    clearTimeout(timer) {
      if (timer === deadline) deadline = null
      else clearTimeout(timer)
    },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    window: {
      __ModuleLoader__: { load(value) { spec = value } },
      AudioContext: class {
        sampleRate = 16000
        createMediaStreamSource() { return audio }
        createScriptProcessor() { return audio }
        close() {}
      },
    },
    document: { createElement: () => host, body: { appendChild() {} }, getElementById: () => ({}) },
    EventSource: class {
      addEventListener(type, fn) { if (type === 'state') listeners.push(fn) }
      close() {}
    },
    async fetch(path, options) {
      if (path.endsWith('/config')) {
        const patch = JSON.parse(options.body)
        changes.push(patch)
        engine.updateConfig(patch)
        return { ok: true, json: async () => ({ ok: true }) }
      }
      if (path.endsWith('/status')) return { json: async () => ({ ok: true, nativePet, snapshot: engine.getSnapshot() }) }
      if (path.endsWith('/pet/sync')) {
        const body = JSON.parse(options.body)
        if (body.voiceOnset && offline) throw new Error('sync offline')
        if (nativePet) engine.updatePetUi(body)
        return { json: async () => ({ ok: true, nativePet }) }
      }
      requests.push(path)
      if (offline && path.includes('/onset')) throw new Error('offline')
      if (path.includes('/onset')) return { ok: true, json: async () => ({ ok: true, held: false }) } // Delivered manually.
      const res = await http.post(path, Buffer.from(options.body))
      return { ok: true, json: async () => res.body }
    },
  }
  vm.runInNewContext(source, sandbox)
  const states = [], cleanup = []
  let first = true, idx = 0, flush, advanced, preview
  const react = {
    createElement(tag, props, ...children) {
      if (tag === 'button' && children[0] === '说完了') flush = props.onClick
      if (tag === 'button' && children[0] === '高级参数/外部端点 ▼') advanced = props.onClick
      if (tag === 'input' && props?.type === 'checkbox') return props
      if (tag === 'label' && children[1]?.startsWith?.('提前一帧等待插话')) preview = children[0]
      return children.flat(Infinity).join(' ')
    },
    useCallback: fn => fn, useRef: () => ({}),
    useState(value) {
      const slot = idx++
      if (first) states[slot] = typeof value === 'function' ? value() : value
      return [states[slot], v => { states[slot] = v }]
    },
    useEffect(fn) { if (first) cleanup.push(fn()) },
  }
  const ui = spec.factory(name => name === 'react' ? react : {})
  const render = () => {
    idx = 0
    flush = undefined
    preview = undefined
    const output = ui.SkydiveConsoleSection()
    first = false
    return output
  }
  const publish = snapshot => listeners.forEach(fn => fn({ data: JSON.stringify({ data: snapshot }) }))
  engine.on('event', event => { if (event.type === 'state') publish(event.data) })
  ui.apply({ effect(cb) { dispose = cb() }, slots: { inject() {} } })
  const frame = Promise.withResolvers()
  t.after(async () => {
    listeners.length = 0
    dispose()
    cleanup.forEach(fn => fn?.())
    frame.resolve()
    f.tail.resolve('')
    speech.resolve('')
    http.dispose()
    await engine.dispose()
  })
  render()
  await tick()
  if (nativePet) sandbox.window.__DSH_SKYDIVE_WAKE_PET__()
  else buttons.get('#sd-pet-micclick')()
  await tick()
  const samples = Float32Array.from({ length: 320 * 36 }, (_, i) =>
    i >= 320 * 24 && i % 320 < 240 ? 0.22 * Math.sin(i * Math.PI / 16) : 0)
  audio.onaudioprocess({ inputBuffer: { getChannelData: () => samples } })
  assert.match(requests[0], /\/voice\/onset/)
  if (!nativePet) engine.updatePetUi({ speaking: true, listening: true })
  return { ...f, speech, recognizing: recognizing.promise, post: http.post, publish, frame,
    changes, advanced: () => advanced(), preview: () => { render(); return preview },
    expire: () => deadline?.(),
    displays: () => [host.innerHTML, render(), Object.values(engine._buildDesktopPetPayload()).join(' ')],
    flush: surface => surface === 'pet' ? buttons.get('#sd-pet-flushclick') : flush,
    host, requests, done: run.promise }
}

test('preview setting follows the early guard, saves just its flag and is disabled with Dexter', async t => {
  const f = await setup(t)
  f.advanced()
  assert.equal(f.preview(), undefined)
  f.engine.updateConfig({ voiceEarlyGuard: true })
  f.publish(f.engine.getSnapshot())
  const input = f.preview()
  assert.equal(input.checked, false)
  assert.equal(input.disabled, false)
  await input.onChange({ target: { checked: true } })
  await tick()
  assert.deepEqual(f.changes, [{ voiceCandidatePreview: true }])
  assert.equal(f.preview().checked, true)
  assert.equal(f.engine.getSnapshot().voiceCandidatePreviewEnabled, false)
  f.engine.updateConfig({ dexterEnabled: true })
  f.publish(f.engine.getSnapshot())
  assert.equal(f.preview().disabled, true)
})

for (const nativePet of [false, true]) {
  for (const offline of [false, true]) {
    test('missing pause snapshot warns until confirmed, native=' + nativePet + ', lost=' + offline, async t => {
      const f = await setup(t, { offline, nativePet })
      await tick()
      assert.equal(f.requests.length, offline ? 2 : 1)
      const visible = () => f.displays().slice(nativePet ? 1 : 0, nativePet ? 3 : 2)
      for (const value of visible()) assert.match(value, /等待暂停确认/)
      f.expire()
      for (const value of visible()) {
        assert.match(value, /暂停未确认/)
        assert.match(value, /动作可能仍在执行，需要立即停止请按 Esc/)
        assert.doesNotMatch(value, /已暂停新动作/)
      }
      assert.equal((await f.post(f.requests[0])).body.held, true)
      for (const value of visible()) {
        assert.match(value, /已暂停新动作/)
        assert.doesNotMatch(value, /暂停未确认/)
      }
    })
  }
}

test('an earlier recognition ending after the deadline exposes an unconfirmed second onset', async t => {
  const f = await setup(t)
  const base = f.engine.getSnapshot()
  f.publish({ ...base, voiceInputPending: true })
  f.expire()
  for (const value of f.displays().slice(0, 2)) {
    assert.match(value, /已暂停新动作/)
    assert.doesNotMatch(value, /暂停未确认/)
  }
  f.publish(f.engine.getSnapshot())
  for (const value of f.displays().slice(0, 2)) {
    assert.match(value, /暂停未确认/)
    assert.doesNotMatch(value, /已暂停新动作/)
  }
})

for (const surface of ['pet', 'console']) {
  test(surface + ' signals local speech, confirmed hold, recognition and new frame in order', { timeout: 4000 }, async t => {
    const f = await setup(t)
    const { engine } = f
    for (const value of f.displays()) {
      assert.match(value, /等待暂停确认/)
      assert.doesNotMatch(value, /已暂停新动作|极速操控中|极速执行中|160ms 自动/)
    }
    const unconfirmed = engine.getSnapshot()
    assert.equal((await f.post(f.requests[0])).body.held, true)
    const held = engine.getSnapshot()
    f.publish(unconfirmed)
    for (const value of f.displays()) {
      assert.match(value, /已暂停新动作/)
      assert.match(value, /等待完整语音/)
      assert.doesNotMatch(value, /等待暂停确认|极速操控中|极速执行中/)
    }
    const started = Promise.withResolvers()
    const capture = engine.native.capture
    engine.native.capture = async () => { started.resolve(); await f.frame.promise; return capture() }
    const flush = f.flush(surface)
    flush()
    flush()
    await f.recognizing
    engine.updatePetUi({ speaking: false, transcribing: true })
    assert.equal(f.requests.length, 2)
    assert.equal(f.requests[1], f.requests[0].replace('/onset', '/utterance'))
    assert.match(f.host.innerHTML, /转写中/)
    f.publish(held)
    for (const value of f.displays()) assert.match(value, /正在识别语音/)
    f.tail.resolve('k left\ndone stale\n')
    f.speech.resolve('改到上边')
    await started.promise
    for (const value of f.displays()) assert.match(value, /等待新画面/)
    assert.deepEqual(f.actions, [])
    f.frame.resolve()
    assert.equal((await f.done).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['up'])
    assert.doesNotMatch(f.host.innerHTML, /已暂停新动作|等待新画面/)
  })
}

test('pause shows the failure and release warning even over an older reply', { timeout: 4000 }, async t => {
  const f = await setup(t)
  const { engine } = f
  engine.state.lastPetReply = '之前的回复'
  engine.native.disarmGuard = async () => ({ ok: false })
  await f.post(f.requests[0])
  await f.post(f.requests[0] + '&cancel=1')
  f.tail.resolve('')
  assert.equal((await f.done).preemptReason, 'voice_input_failed')
  for (const value of f.displays()) {
    assert.match(value, /未能确认语音指令/)
    assert.match(value, /无法确认按键和鼠标按钮已释放/)
    assert.doesNotMatch(value, /已安全释放按键|极速操控中|之前的回复|旧回复/)
  }
  f.publish({ ...engine.getSnapshot(), summary: '<模拟窗口>' })
  assert.match(f.host.innerHTML, /&lt;模拟窗口&gt;/)
})
