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
async function setup(t, { offline = false, nativePet = false, split = false, silent = false } = {}) {
  const f = fixture({ enabled: true })
  const { engine } = f
  engine.updateConfig({ voiceInputHold: true, voiceOnsetHold: true, voiceFastDirection: true })
  if (split) {
    engine.updateConfig({ voiceEarlyGuard: true, voiceSplitOnset: true })
    engine.voiceInterpretImpl = () => JSON.stringify({ intent: 'ignore' })
  }
  const run = await engine.start('选择左边')
  await f.ready
  const speech = Promise.withResolvers(), recognizing = Promise.withResolvers()
  const http = voiceServer(engine, () => { recognizing.resolve(); return speech.promise })
  const listeners = [], requests = [], buttons = new Map(), directionButtons = new Map(), confirmations = []
  const changes = [], resumeCalls = []
  const audio = { connect() {}, disconnect() {} }
  const host = {
    get firstChild() { return !!this.innerHTML },
    querySelector(selector) {
      if (!this.innerHTML?.includes('id="' + selector.slice(1) + '"')) return null
      return { style: {}, addEventListener: (event, fn) => buttons.set(selector + event, fn) }
    },
  }
  let spec, dispose, deadline, pressDeadline, resumeReply
  const sandbox = {
    setTimeout(fn, ms) {
      if (ms === 4000) return pressDeadline = fn
      if (ms !== 240) return setTimeout(fn, ms)
      deadline = fn
      return fn
    },
    clearTimeout(timer) {
      if (timer === pressDeadline) pressDeadline = null
      else if (timer === deadline) deadline = null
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
      if (path === '/skydive/voice/confirm-direction') {
        confirmations.push({ method: options.method, ...JSON.parse(options.body) })
      }
      requests.push(path)
      if (path === '/skydive/resume' && resumeReply) {
        resumeCalls.push({ method: options.method, body: JSON.parse(options.body) })
        return { ok: true, json: async () => resumeReply }
      }
      if (offline && path.includes('/onset')) throw new Error('offline')
      if (path.includes('/onset')) return { ok: true, json: async () => ({ ok: true, held: false }) } // Delivered manually.
      // Continuous synthetic PCM does not generate a join marker by itself.
      const url = split && path.includes('/voice/utterance') ? path + '&joined=1' : path
      const res = await http.post(url, Buffer.from(options.body))
      return { ok: true, json: async () => res.body }
    },
  }
  vm.runInNewContext(source, sandbox)
  const states = [], cleanup = []
  let first = true, idx = 0, flush, advanced, preview, press, dragBrake, dragBrakeRetry, dragConfirm, retryRelease
  const react = {
    createElement(tag, props, ...children) {
      if (tag === 'button' && children[0] === '说完了') flush = props.onClick
      if (tag === 'button' && children[0] === '先停再说') press = props.onClick
      if (tag === 'button' && children[0] === '重试释放输入') retryRelease = props.onClick
      if (tag === 'button' && children[0] === '高级参数/外部端点 ▼') advanced = props.onClick
      if (tag === 'input' && props?.type === 'checkbox') return props
      if (tag === 'label' && children[1]?.startsWith?.('提前一帧等待插话')) preview = children[0]
      if (tag === 'label' && children[1]?.startsWith?.('听到强音就松开拖拽')) dragBrake = { input: children[0], title: props.title }
      if (tag === 'label' && children[1]?.startsWith?.('拖拽暂停通知未送达时重试一次')) dragBrakeRetry = { input: children[0], title: props.title }
      if (tag === 'label' && children[1]?.startsWith?.('拖拽被语音打断后手动核对方向')) dragConfirm = { input: children[0], title: props.title }
      if (tag === 'button' && props?.['aria-label']?.startsWith?.('改到')) {
        directionButtons.set(props['aria-label'], props.onClick)
      }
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
    press = undefined
    retryRelease = undefined
    preview = undefined
    dragBrake = undefined
    dragBrakeRetry = undefined
    dragConfirm = undefined
    directionButtons.clear()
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
  const speak = () => audio.onaudioprocess({ inputBuffer: { getChannelData: () => samples } })
  if (!silent) speak()
  const onset = requests.find(path => path.includes('/voice/onset'))
  if (!silent) assert.ok(onset)
  if (!nativePet) engine.updatePetUi({ speaking: !silent, listening: true })
  return { ...f, speech, recognizing: recognizing.promise, post: http.post, publish, frame,
    changes, advanced: () => advanced(), preview: () => { render(); return preview },
    dragBrake: () => { render(); return dragBrake },
    dragBrakeRetry: () => { render(); return dragBrakeRetry },
    dragConfirm: () => { render(); return dragConfirm },
    expire: () => deadline?.(),
    expirePress: () => pressDeadline?.(),
    speak, mic: () => buttons.get('#sd-pet-micclick')(),
    press(surface) {
      if (surface === 'console') { render(); return press }
      if (host.querySelector('#sd-pet-press')) return buttons.get('#sd-pet-pressclick')
    },
    displays: () => [host.innerHTML, render(), Object.values(engine._buildDesktopPetPayload()).join(' ')],
    flush: surface => surface === 'pet' ? buttons.get('#sd-pet-flushclick') : flush,
    host, requests, onset, confirmations,
    resumeCalls, setResumeReply(value) { resumeReply = value },
    retryRelease(surface) {
      if (surface === 'console') { render(); return retryRelease }
      if (host.querySelector('#sd-pet-retry-release')) return buttons.get('#sd-pet-retry-releaseclick')
    },
    direction(surface, direction) {
      if (surface === 'console') return directionButtons.get('改到' + direction + '边并继续')
      const selector = '#sd-pet-direction-' + ['左', '右', '上', '下'].indexOf(direction)
      return host.querySelector(selector) ? buttons.get(selector + 'click') : undefined
    },
    done: run.promise }
}

for (const surface of ['pet', 'console']) {
  test(surface + ' reserves one turn before speech and waits for its own pause confirmation', { timeout: 4000 }, async t => {
    const f = await setup(t, { silent: true })
    const press = f.press(surface)
    assert.equal(press(), true)
    assert.equal(press(), false)
    const [path] = f.requests
    assert.match(path, /^\/skydive\/voice\/onset\?turn=v2_\d{13}_press-[\w-]+&scope=/)
    const base = f.engine.getSnapshot()
    assert.equal(new URL(path, 'http://localhost').searchParams.get('scope'), base.voiceOnsetScope)
    assert.equal(f.press(surface), undefined)
    await tick()
    f.publish({ ...base, voiceInputPending: true, voicePressTurn: 'other' })
    for (const text of f.displays().slice(0, 2)) {
      assert.match(text, /等待你说话/)
      assert.doesNotMatch(text, /已暂停新动作|说完了/)
    }
    f.expire()
    for (const text of f.displays().slice(0, 2)) assert.match(text, /暂停未确认/)
    assert.equal((await f.post(path)).body.held, true)
    for (const text of f.displays().slice(0, 2)) assert.match(text, /已暂停新动作，请在 4 秒内开口/)
    f.speak()
    f.expirePress()
    assert.equal(f.press(surface), undefined)
    for (const text of f.displays().slice(0, 2)) {
      assert.match(text, /说完了/)
      assert.doesNotMatch(text, /4 秒内开口|暂停未确认/)
    }
    assert.deepEqual(f.requests, [path])
    f.flush(surface)()
    await f.recognizing
    assert.deepEqual(f.requests, [path, path.replace('/onset', '/utterance')])
    f.tail.resolve('k left\ndone stale\n')
    f.speech.resolve('改到上边')
    assert.equal((await f.done).status, 'completed')
    assert.deepEqual(f.actions.map(a => a.combo), ['up'])
  })
}

test('a lost press retries only its original turn and never confirms a pause locally', async t => {
  const f = await setup(t, { silent: true, offline: true })
  assert.equal(f.press('console')(), true)
  await tick()
  const [path] = f.requests
  assert.deepEqual(f.requests, [path, path])
  f.expire()
  for (const text of f.displays().slice(0, 2)) {
    assert.match(text, /暂停未确认/)
    assert.doesNotMatch(text, /已暂停新动作/)
  }
  f.speak()
  f.expirePress()
  assert.deepEqual(f.requests, [path, path])
  for (const text of f.displays().slice(0, 2)) assert.match(text, /说完了/)
})

for (const reason of ['silence', 'mic', 'scope']) {
  test('press reservation cancels once on ' + reason, async t => {
    const f = await setup(t, { silent: true })
    const base = f.engine.getSnapshot()
    const press = f.press('pet')
    f.publish({ ...base, voicePressEnabled: false })
    assert.equal(f.press('console'), undefined)
    assert.equal(press(), false)
    f.publish(base)
    assert.equal(press(), true)
    const [path] = f.requests
    if (reason === 'mic') f.mic()
    if (reason === 'scope') f.publish({ ...base, voiceOnsetScope: 'next' })
    f.expirePress()
    f.expire()
    assert.deepEqual(f.requests, [path, path + '&cancel=1'])
    assert.equal(press(), false)
    for (const text of f.displays().slice(0, 2)) {
      assert.doesNotMatch(text, /等待你说话|暂停未确认/)
      if (reason === 'silence') assert.match(text, /未检测到开口[\s\S]*继续[\s\S]*急停/)
    }
  })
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

test('Windows drag brake requires takeover and every early speech guard, warns about drops and saves only its flag', async t => {
  const f = await setup(t, { silent: true })
  f.advanced()
  const config = { nativeTakeover: true, voiceMicroTurn: true, voiceInputHold: true, voiceOnsetHold: true, voiceEarlyGuard: true }
  for (const key of Object.keys(config)) {
    f.engine.updateConfig({ ...config, [key]: false })
    f.publish(f.engine.getSnapshot())
    assert.equal(f.dragBrake(), undefined, key)
  }
  f.engine.updateConfig(config)
  f.publish(f.engine.getSnapshot())
  const { input, title } = f.dragBrake()
  assert.equal(input.checked, false)
  assert.match(title, /仅限 Windows.*任务开始前.*连续两帧强音符合语音特征.*预通知不会触发.*放在当前位置.*无关人声也可能触发暂停/)
  await input.onChange({ target: { checked: true } })
  await tick()
  assert.deepEqual(f.changes, [{ voiceDragBrake: true }])
  assert.equal(f.dragBrake().input.checked, true)
})

test('Windows drag brake retry is opt-in and requires the complete drag brake path', async t => {
  const f = await setup(t, { silent: true })
  f.advanced()
  const config = { nativeTakeover: true, voiceMicroTurn: true, voiceInputHold: true, voiceOnsetHold: true, voiceEarlyGuard: true, voiceDragBrake: true }
  for (const key of Object.keys(config)) {
    f.engine.updateConfig({ ...config, [key]: false })
    f.publish(f.engine.getSnapshot())
    assert.equal(f.dragBrakeRetry(), undefined, key)
  }
  f.engine.updateConfig(config)
  f.publish(f.engine.getSnapshot())
  const { input, title } = f.dragBrakeRetry()
  assert.equal(input.checked, false)
  assert.match(title, /仅限 Windows.*40 毫秒.*用原编号重发一次/)
  await input.onChange({ target: { checked: true } })
  await tick()
  assert.deepEqual(f.changes, [{ voiceDragBrakeRetry: true }])
  assert.equal(f.dragBrakeRetry().input.checked, true)
})

test('Windows drag confirmation setting requires a protected voice direction path and saves only its flag', async t => {
  const f = await setup(t, { silent: true })
  f.advanced()
  const config = { nativeTakeover: true, voiceMicroTurn: true, voiceInputHold: true, voiceOnsetHold: true, voiceFastDirection: true }
  for (const key of Object.keys(config)) {
    f.engine.updateConfig({ ...config, [key]: false })
    f.publish(f.engine.getSnapshot())
    assert.equal(f.dragConfirm(), undefined, key)
  }
  f.engine.updateConfig(config)
  f.publish(f.engine.getSnapshot())
  const { input, title } = f.dragConfirm()
  assert.equal(input.checked, false)
  assert.match(title, /仅限 Windows.*提前松开.*不猜测识别出的方向.*查看画面并手动选择.*途中放下/)
  await input.onChange({ target: { checked: true } })
  await tick()
  assert.deepEqual(f.changes, [{ voiceDragConfirm: true }])
  assert.equal(f.dragConfirm().input.checked, true)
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

for (const surface of ['pet', 'console']) {
  test(surface + ' requires a released drag and a fresh direction even after another takeover', async t => {
    const f = await setup(t, { silent: true })
    const paused = {
      ...f.engine.getSnapshot(), status: 'paused_takeover', preemptReason: 'voice_barge_in',
      voiceDragReview: true, voiceDirectionScope: '',
    }
    const review = () => {
      const [pet, consoleText] = f.displays()
      assert.doesNotMatch(pet, /id="sd-pet-(resume|input|type-toggle|send)"/)
      assert.match(pet, /id="sd-pet-stop"/)
      assert.doesNotMatch(consoleText, /从当前画面继续/)
      assert.match(consoleText, /终止任务/)
      return surface === 'pet' ? pet : consoleText
    }
    f.publish(paused)
    assert.match(review(), /方向选项尚未就绪/)
    assert.equal(f.direction(surface, '上'), undefined)
    assert.equal(f.retryRelease(surface), undefined)
    const ready = { ...paused, voiceDirectionScope: 'fresh-drag-review' }
    f.publish({ ...ready, inputReleaseWarning: true })
    assert.match(review(), /重试释放输入/)
    assert.equal(f.direction(surface, '上'), undefined)
    f.setResumeReply({ ok: false, error: 'input_release_failed' })
    await f.retryRelease(surface)()
    assert.match(review(), /重试释放输入/)
    assert.equal(f.direction(surface, '上'), undefined)
    f.setResumeReply({ ok: true, reviewRequired: true, snapshot: ready })
    await f.retryRelease(surface)()
    assert.deepEqual(f.resumeCalls, Array(2).fill({ method: 'POST', body: {} }))
    assert.match(review(), /选择实际要去的方向/)
    assert.equal(f.retryRelease(surface), undefined)
    assert.deepEqual(f.confirmations, [])
    for (const d of ['左', '右', '上', '下']) assert.equal(typeof f.direction(surface, d), 'function')
  })

  test(surface + ' asks for a fresh manual direction after a drag brake without preselecting', async t => {
    const f = await setup(t, { silent: true })
    const paused = {
      ...f.engine.getSnapshot(), status: 'paused_takeover', preemptReason: 'voice_input_failed',
      voiceDragReview: true, voiceDirectionScope: 'drag-review-scope',
    }
    f.publish(paused)
    const visible = f.displays().slice(0, 2)
    for (const value of visible) {
      assert.match(value, /拖拽物件可能已在途中放下/)
      assert.match(value, /选择实际要去的方向/)
      assert.match(value, /上边/)
    }
    const selectUp = f.direction(surface, '上')
    assert.equal(typeof selectUp, 'function')
    await selectUp()
    assert.deepEqual(f.confirmations, [{ method: 'POST', scope: 'drag-review-scope', direction: '上' }])
  })
}

for (const surface of ['pet', 'console']) {
  test(surface + ' confirms a direction only for an eligible voice pause', { timeout: 4000 }, async t => {
    const f = await setup(t, { split: true })
    for (const value of f.displays().slice(0, 2)) assert.doesNotMatch(value, /核对画面后，选方向并继续/)
    assert.equal(f.direction(surface, '上'), undefined)
    assert.equal((await f.post(f.onset)).body.held, true)
    f.flush(surface)()
    await f.recognizing
    f.tail.resolve('k left\ndone obsolete\n')
    f.speech.resolve('摆到左边。')
    const paused = await f.done
    assert.equal(paused.status, 'paused_takeover')
    assert.ok(paused.voiceDirectionScope)
    await tick()
    for (const value of f.displays().slice(0, 2)) {
      assert.match(value, /核对画面后，选方向并继续/)
    }
    const confirm = f.direction(surface, '上')
    assert.equal(typeof confirm, 'function')
    await confirm()
    assert.deepEqual(f.confirmations, [{ method: 'POST', scope: paused.voiceDirectionScope, direction: '上' }])
    const resumed = await f.engine._runPromise
    assert.equal(resumed.status, 'completed')
    assert.equal(resumed.voiceDirectionScope, '')
    await tick()
    for (const value of f.displays().slice(0, 2)) assert.doesNotMatch(value, /核对画面后，选方向并继续/)
    assert.equal(f.direction(surface, '上'), undefined)
  })
}
