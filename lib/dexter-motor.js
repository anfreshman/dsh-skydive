/**
 * dexter-motor.js —— System 1 视觉-运动皮层客户端（100% 兼容 Steelman-Labs/dexter vla_protocol v106）
 *
 * 架构职责（System 1 / System 2 双脑解耦）：
 *   - System 2 大脑（DSH deepseek-flash）负责低频语义规划、键盘输入与复杂恢复，发出语义级 `p <目标>` 指令；
 *   - System 1 小脑（本地 CUDA 0.8B Dexter-1，ws://127.0.0.1:8765/ws）以 ~134ms / 5Hz 高频盯屏输出
 *     30Hz 连续鼠标轨迹与 `step_status: none | complete | impossible`；
 *   - 零外部 npm 依赖：直接使用 Node 22+ 原生 `WebSocket` + 自研 `msgpack-lite.js`；
 *   - 任意物理接管（signal.aborted）立即释放按键并发送 `session_end`。
 */

import { randomUUID } from 'node:crypto'
import { encodeMsgpack, decodeMsgpack } from './msgpack-lite.js'

export const DEXTER_PROTOCOL_VERSION = 106

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const onAbort = () => { clearTimeout(t); resolve() }
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve() }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function median(arr) {
  if (!arr.length) return 0
  const s = arr.slice().sort((a, b) => a - b)
  return +s[Math.floor(s.length / 2)].toFixed(1)
}

export class DexterMotorClient {
  constructor(opts = {}) {
    this.wsUrl = String(opts.wsUrl || 'ws://127.0.0.1:8765/ws').trim()
    this.apiKey = String(opts.apiKey || '').trim()
    this.log = opts.log || (() => {})
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket

    this.ws = null
    this.serverConfig = null
    this.captureRect = null
    this.connectedUrl = ''
    this.inbox = []
    this.waiters = []
    this._pointerSession = null
  }

  _pushMessage(msg) {
    if (msg?.session_id && (msg.session_id !== this._pointerSession?.id || this._pointerSession.ended)) return
    if (this.waiters.length > 0) {
      const w = this.waiters.shift()
      clearTimeout(w.timer)
      w.resolve(msg)
      return
    }
    this.inbox.push(msg)
  }

  _failAllWaiters(err) {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer)
      w.reject(err)
    }
  }

  _recv(timeoutMs = 5000, signal = null) {
    if (this.inbox.length > 0) return Promise.resolve(this.inbox.shift())
    if (signal?.aborted) return Promise.reject(new Error('dexter_aborted'))
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        const idx = this.waiters.indexOf(entry)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new Error('dexter_aborted'))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener?.('abort', onAbort)
        const idx = this.waiters.indexOf(entry)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new Error(`Dexter WebSocket 响应超时 (${timeoutMs}ms)`))
      }, timeoutMs)
      const entry = {
        resolve: (m) => { signal?.removeEventListener?.('abort', onAbort); resolve(m) },
        reject: (e) => { signal?.removeEventListener?.('abort', onAbort); reject(e) },
        timer,
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      this.waiters.push(entry)
    })
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error('Dexter WebSocket 未连接')
    }
    this.ws.send(encodeMsgpack(obj))
  }

  async ensureConnected(monitor = { left: 0, top: 0, width: 1920, height: 1080 }, signal = null) {
    if (this.ws && this.ws.readyState === 1 && this.serverConfig && this.connectedUrl === this.wsUrl) {
      return this.serverConfig
    }
    this.close()
    if (!this.WebSocketImpl) {
      throw new Error('当前 Node 运行时缺少 WebSocket 支持')
    }

    const url = this.apiKey && !this.wsUrl.includes('api_key=')
      ? `${this.wsUrl}${this.wsUrl.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(this.apiKey)}`
      : this.wsUrl

    const ws = new this.WebSocketImpl(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.connectedUrl = this.wsUrl
    this.inbox = []

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        reject(new Error(`连接 Dexter 服务超时: ${this.wsUrl}`))
      }, 3500)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`无法连接 Dexter 服务: ${this.wsUrl}`)) }, { once: true })
      ws.addEventListener('close', () => { clearTimeout(timer); reject(new Error('Dexter WebSocket 已关闭')) }, { once: true })
    })
    if (this.ws !== ws) throw new Error('dexter_aborted')

    ws.addEventListener('message', async (ev) => {
      if (this.ws !== ws) return
      try {
        let bytes
        if (ev.data instanceof ArrayBuffer) {
          bytes = new Uint8Array(ev.data)
        } else if (ev.data instanceof Uint8Array) {
          bytes = ev.data
        } else if (typeof ev.data?.arrayBuffer === 'function') {
          bytes = new Uint8Array(await ev.data.arrayBuffer())
          if (this.ws !== ws) return
        } else if (typeof ev.data === 'string') {
          this._pushMessage(JSON.parse(ev.data))
          return
        }
        if (bytes) {
          const decoded = decodeMsgpack(bytes)
          if (decoded?.type === 'keepalive' || decoded?.type === 'obs_ack') return
          this._pushMessage(decoded)
        }
      } catch (err) {
        this.log(`Dexter 消息解码失败: ${err?.message || err}`)
      }
    })

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return
      this.ws = null
      this.serverConfig = null
      this._failAllWaiters(new Error('Dexter WebSocket 已关闭'))
    })

    // 1. vla_protocol v106 config 握手
    this._send({
      type: 'config',
      protocol_version: DEXTER_PROTOCOL_VERSION,
      package_version: '0.1.0',
      platform: process.platform === 'darwin' ? 'macos' : 'windows',
      features: [],
    })
    const cfgMsg = await this._recv(3500, signal)
    if (this.ws !== ws) throw new Error('dexter_aborted')
    if (cfgMsg?.type !== 'server_config') {
      throw new Error(`Dexter 握手失败，期望 server_config，收到: ${cfgMsg?.type}`)
    }
    // 2. view 视口协商
    const rect = {
      x: Math.round(monitor?.left || 0),
      y: Math.round(monitor?.top || 0),
      w: Math.max(1, Math.round(monitor?.width || 1920)),
      h: Math.max(1, Math.round(monitor?.height || 1080)),
    }
    this._send({ type: 'view', display: rect, wanted: rect })
    const viewMsg = await this._recv(3500, signal)
    if (this.ws !== ws) throw new Error('dexter_aborted')
    if (viewMsg?.type === 'view_refused') {
      throw new Error(`Dexter 拒绝视口: ${viewMsg.reason}`)
    }
    if (viewMsg?.type !== 'view_set') {
      throw new Error(`Dexter 视口协商失败，收到: ${viewMsg?.type}`)
    }
    this.captureRect = viewMsg.capture
    this.serverConfig = cfgMsg
    return this.serverConfig
  }

  async healthCheck(monitor = { left: 0, top: 0, width: 1920, height: 1080 }) {
    const t0 = performance.now()
    try {
      const cfg = await this.ensureConnected(monitor)
      return {
        ok: true,
        wsUrl: this.wsUrl,
        protocolVersion: cfg.protocol_version,
        controlHz: cfg.control_hz,
        model: cfg.model || 'Dexter-1-0.8B',
        connectMs: +(performance.now() - t0).toFixed(1),
      }
    } catch (err) {
      return {
        ok: false,
        wsUrl: this.wsUrl,
        error: String(err?.message || err),
        connectMs: +(performance.now() - t0).toFixed(1),
      }
    }
  }

  /**
   * 将语义级鼠标子目标交给本地 Dexter-1 0.8B 高频闭环执行
   * 返回 { ok, status: 'complete'|'impossible'|'timeout'|'aborted'|'failed', ticks, medianInferenceMs, lastPos, totalMs }
   */
  async runPointer({
    instruction,
    native,
    monitor,
    signal,
    maxTicks = 40,
    maxWidth = 1024,
    jpegQuality = 65,
    showHud = true,
    isCurrent = () => true,
    beforePointerInput,
  }) {
    const t0 = performance.now()
    // Once ownership has been lost (including a failed check), no subsequent
    // cleanup or retry from this run may act on a replacement task.
    let owned = true
    const ownsTask = () => {
      try { owned = owned && isCurrent() === true } catch { owned = false }
      return owned
    }
    const aborted = { ok: false, status: 'aborted', ticks: 0 }
    if (signal?.aborted || !ownsTask()) return aborted

    // Only reuse the socket after the previous session acknowledged its end.
    // Overlapping runs must not share a receive queue, even for untagged replies.
    const sessionId = `skyd_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const previous = this._pointerSession
    const session = { id: sessionId, ended: false }
    this._pointerSession = session
    if (previous && !previous.ended) this.close()
    if (previous?.ended) this.inbox.length = 0
    const current = () => this._pointerSession === session && ownsTask()
    let cfg
    try { cfg = await this.ensureConnected(monitor, signal) } catch (err) {
      if (!current() || signal?.aborted) return aborted
      throw err
    }
    if (!current() || signal?.aborted) return aborted
    const ws = this.ws
    const stopped = () => signal?.aborted || !current() || this.ws !== ws
    const play = cfg.play || { button_threshold: 0.5, cursor_deadzone: 0.002, scroll_threshold: 0.5, scroll_gain: 3.0 }
    const controlHz = Math.max(10, Math.min(60, Number(cfg.control_hz) || 30))
    const rowDelayMs = Math.round(1000 / controlHz)

    let leftHeld = false
    let rightHeld = false
    let frameId = 1
    let lastX = 500
    let lastY = 500
    const inferenceSamples = []
    let ticks = 0
    let finalStatus = 'timeout'
    let failure = null

    const performInput = async (request) => {
      // On the next input of an active drag, release in finally instead
      // of waiting with a button down or moving toward a stale target.
      const dragging = leftHeld || rightHeld
      if (beforePointerInput && request.action !== 'mouse_up' && !signal?.aborted) {
        const pending = beforePointerInput()
        if (pending && dragging) {
          finalStatus = 'aborted'
          return false
        }
        if (pending) await pending
      }
      if (stopped()) {
        finalStatus = 'aborted'
        return false
      }
      let result
      try { result = await native.act(request) } catch (err) {
        if (!current()) {
          finalStatus = 'aborted'
          return false
        }
        failure = { error: 'input_unconfirmed' }
        throw err
      }
      if (!current()) {
        finalStatus = 'aborted'
        return false
      }
      if (result?.ok === true && result.released !== false) return true
      failure = { error: result?.error || 'input_unconfirmed', ...(typeof result?.released === 'boolean' && { released: result.released }) }
      return false
    }

    try {
      this._send({ type: 'session_begin', session_id: sessionId })
      const readyMsg = await this._recv(3500, signal)
      if (stopped()) return aborted
      if (readyMsg?.type !== 'session_ready') {
        throw new Error(`Dexter session_begin 失败: ${readyMsg?.type}`)
      }
      this._send({ type: 'instruction', session_id: sessionId, text: String(instruction || '').trim(), frame_id: frameId })

      const tStartSec = performance.now() / 1000
      playback: for (let tick = 0; tick < maxTicks; tick++) {
        if (stopped()) {
          finalStatus = 'aborted'
          break
        }
        ticks = tick + 1

        // 1. 极速纯画面采屏（不走 UIA，压低到 ~25-40ms）
        const cap = await native.capture({
          maxWidth,
          quality: jpegQuality,
          includeUia: false,
          includeZoom: false,
        })
        if (stopped()) { finalStatus = 'aborted'; break }
        if (!cap?.ok) throw new Error(cap?.error || 'Dexter 采屏失败')

        const jpegBytes = Buffer.from(cap.jpegBase64, 'base64')
        const cx = Math.max(0, Math.min(1000, Number(cap.cursor?.x ?? lastX)))
        const cy = Math.max(0, Math.min(1000, Number(cap.cursor?.y ?? lastY)))
        lastX = cx
        lastY = cy

        const stateVec = [cx / 1000, cy / 1000, leftHeld ? 1.0 : 0.0, rightHeld ? 1.0 : 0.0, 0.0]
        const nowSec = (performance.now() / 1000) - tStartSec

        this._send({
          type: 'obs',
          session_id: sessionId,
          frame: new Uint8Array(jpegBytes.buffer, jpegBytes.byteOffset, jpegBytes.byteLength),
          state: stateVec,
          frame_id: frameId,
          t: nowSec,
          request: true,
        })

        // 2. 接收 Dexter-1 预测的 30Hz 动作块与三态状态
        let actMsg
        do {
          actMsg = await this._recv(4000, signal)
          if (stopped()) { finalStatus = 'aborted'; break playback }
        } while (actMsg && actMsg.type !== 'actions' && actMsg.type !== 'session_ended')

        if (!actMsg || actMsg.type === 'session_ended') {
          finalStatus = 'aborted'
          break
        }
        if (typeof actMsg.inference_ms === 'number' && Number.isFinite(actMsg.inference_ms)) {
          inferenceSamples.push(actMsg.inference_ms)
        }

        // 3. 按 30Hz 节奏回放 rows ([x, y, left, right, scroll])
        const rows = Array.isArray(actMsg.rows) ? actMsg.rows : []
        for (let i = 0; i < rows.length; i++) {
          if (stopped()) { finalStatus = 'aborted'; break playback }
          const row = rows[i]
          if (!Array.isArray(row) || row.length < 5) continue

          const nx = Math.max(0, Math.min(1000, Math.round(Number(row[0]) * 1000)))
          const ny = Math.max(0, Math.min(1000, Math.round(Number(row[1]) * 1000)))
          const wantLeft = Number(row[2]) >= play.button_threshold
          const wantRight = Number(row[3]) >= play.button_threshold
          const scrollVal = Number(row[4])

          const moved = Math.abs(nx - lastX) > Math.round((play.cursor_deadzone || 0.002) * 1000) ||
            Math.abs(ny - lastY) > Math.round((play.cursor_deadzone || 0.002) * 1000)

          if (moved) {
            if (!await performInput({ action: 'move', x: nx, y: ny })) break playback
            lastX = nx
            lastY = ny
          }

          if (wantLeft !== leftHeld) {
            if (!await performInput({ action: wantLeft ? 'mouse_down' : 'mouse_up', button: 'left', x: nx, y: ny })) break playback
            leftHeld = wantLeft
            if (wantLeft && !stopped() && showHud && native.overlayDraw) {
              native.overlayDraw({
                layer: 'hud',
                replace: false,
                sync: false,
                shapes: [{ type: 'ripple', x: nx, y: ny, radius: 18, color: '#10b981', ttlMs: 480 }],
              }).catch(() => {})
            }
          }

          if (wantRight !== rightHeld) {
            if (!await performInput({ action: wantRight ? 'mouse_down' : 'mouse_up', button: 'right', x: nx, y: ny })) break playback
            rightHeld = wantRight
            if (wantRight && !stopped() && showHud && native.overlayDraw) {
              native.overlayDraw({
                layer: 'hud',
                replace: false,
                sync: false,
                shapes: [{ type: 'ripple', x: nx, y: ny, radius: 18, color: '#f59e0b', ttlMs: 480 }],
              }).catch(() => {})
            }
          }

          if (Math.abs(scrollVal) >= play.scroll_threshold) {
            const dy = Math.max(-10, Math.min(10, Math.round(scrollVal * (play.scroll_gain || 3.0))))
            if (dy !== 0 && !await performInput({ action: 'scroll', x: nx, y: ny, dy, dx: 0 })) break playback
          }

          frameId++
          if (i < rows.length - 1 && !stopped()) {
            await sleep(rowDelayMs, signal)
          }
        }

        if (stopped()) { finalStatus = 'aborted'; break }

        const st = String(actMsg.step_status || 'none').toLowerCase()
        if (st === 'complete') {
          finalStatus = 'complete'
          break
        }
        if (st === 'impossible') {
          finalStatus = 'impossible'
          break
        }
      }
    } catch (err) {
      if (current() && !signal?.aborted) throw err
      finalStatus = 'aborted'
    } finally {
      // Never reposition the cursor while releasing a drag after takeover.
      const held = [...(leftHeld ? ['left'] : []), ...(rightHeld ? ['right'] : [])]
      if (current() && (held.length || failure) && typeof native.releaseInputs === 'function') {
        let result
        try { result = await native.releaseInputs() } catch { /* unconfirmed */ }
        if (current() && (result?.ok !== true || result.released === false)) {
          failure = { error: failure?.error || result?.error || 'input_release_failed', released: false }
        }
      } else {
        for (const button of held) {
          if (!current()) break
          let result
          try { result = await native.act({ action: 'mouse_up', button }) } catch { /* unconfirmed */ }
          if (current() && (result?.ok !== true || result.released === false)) {
            failure = { error: failure?.error || result?.error || 'input_release_failed', released: false }
          }
        }
      }
      try {
        if (current() && this.ws === ws && ws?.readyState === 1) {
          this._send({ type: 'session_end', session_id: sessionId })
          const end = await this._recv(400)
          if (current() && this.ws === ws && end?.type === 'session_ended') session.ended = true
        }
      } catch { /* ignore */ }
    }

    if (!current()) return { ...aborted, ticks }
    if (signal?.aborted) finalStatus = 'aborted'
    return {
      ok: !failure && finalStatus === 'complete',
      status: failure ? 'failed' : finalStatus,
      ...failure,
      ticks,
      medianInferenceMs: median(inferenceSamples),
      lastPos: { x: lastX, y: lastY },
      totalMs: +(performance.now() - t0).toFixed(1),
    }
  }

  close() {
    this._failAllWaiters(new Error('Dexter 客户端已关闭'))
    if (this.ws) {
      try { this.ws.close() } catch { /* ignore */ }
      this.ws = null
    }
    this.serverConfig = null
    this.connectedUrl = ''
  }
}
