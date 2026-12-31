/**
 * native-bridge.js —— 跨平台常驻原生桌面守护进程自动编译与 NDJSON RPC 桥
 *
 * 支持平台：
 *   - Windows (win32)：用系统自带 .NET 4.x csc.exe 编译 `native/SkydiveNative.cs` → `native/bin/SkydiveNative-<sha12>.exe`
 *   - macOS  (darwin)：用系统自带 Swift 工具链 swiftc 编译 `native/SkydiveNativeMac.swift` → `native/bin/SkydiveNativeMac-<sha12>`
 *
 * 特性：
 *   - 按源码 SHA-256 缓存编译产物，零重复编译
 *   - 单常驻进程通过 stdin/stdout NDJSON 通信，统一跨平台采屏 / 裁剪 / 控件树 / 键鼠注入 / 抢占事件契约
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
export const PKG_ROOT = join(MODULE_DIR, '..')
export const NATIVE_SRC_WIN = join(PKG_ROOT, 'native', 'SkydiveNative.cs')
export const NATIVE_SRC_MAC = join(PKG_ROOT, 'native', 'SkydiveNativeMac.swift')
export const NATIVE_SRC = process.platform === 'darwin' ? NATIVE_SRC_MAC : NATIVE_SRC_WIN
export const NATIVE_BIN_DIR = join(PKG_ROOT, 'native', 'bin')
export const NATIVE_EXE = join(NATIVE_BIN_DIR, process.platform === 'darwin' ? 'SkydiveNativeMac' : 'SkydiveNative.exe')
export const NATIVE_HASH_FILE = join(NATIVE_BIN_DIR, process.platform === 'darwin' ? 'SkydiveNativeMac.sha256' : 'SkydiveNative.sha256')

const FX_DIR = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319'
const CSC_PATH = join(FX_DIR, 'csc.exe')
// Leave time for an in-flight action, including Windows clipboard restore retries.
const SHUTDOWN_GRACE_MS = 6000
const KILL_WAIT_MS = 500

export function sourceSha256(srcPath = NATIVE_SRC) {
  const buf = readFileSync(srcPath)
  return createHash('sha256').update(buf).digest('hex')
}

export function resolveNativePlatformSpec(platform = process.platform, { srcPath = '', exePath = '' } = {}) {
  if (platform === 'win32') {
    const resolvedSrc = srcPath || NATIVE_SRC_WIN
    return {
      platform: 'win32',
      srcPath: resolvedSrc,
      compiler: CSC_PATH,
      prefix: 'SkydiveNative',
      ext: '.exe',
      supportsNativePet: true,
      exePath,
    }
  }
  if (platform === 'darwin') {
    const resolvedSrc = srcPath || NATIVE_SRC_MAC
    return {
      platform: 'darwin',
      srcPath: resolvedSrc,
      compiler: '/usr/bin/swiftc',
      prefix: 'SkydiveNativeMac',
      ext: '',
      supportsNativePet: false,
      exePath,
    }
  }
  throw new Error(`dsh-skydive 原生守护进程目前支持 Windows 与 macOS (当前平台: ${platform})`)
}

function findMacSwiftCompiler() {
  if (existsSync('/usr/bin/swiftc')) {
    const probe = spawnSync('/usr/bin/swiftc', ['--version'], { encoding: 'utf8' })
    if (probe.status === 0) return '/usr/bin/swiftc'
  }
  const which = spawnSync('which', ['swiftc'], { encoding: 'utf8' })
  if (which.status === 0) {
    const found = String(which.stdout || '').trim()
    if (found && existsSync(found)) {
      const probe = spawnSync(found, ['--version'], { encoding: 'utf8' })
      if (probe.status === 0) return found
    }
  }
  return ''
}

export function ensureNativeBinary({ force = false, srcPath = '', exePath = '', platform = process.platform } = {}) {
  const spec = resolveNativePlatformSpec(platform, { srcPath, exePath })
  if (!existsSync(spec.srcPath)) {
    throw new Error(`找不到原生源码: ${spec.srcPath}`)
  }

  const hash = sourceSha256(spec.srcPath)
  const targetExe = spec.exePath || join(NATIVE_BIN_DIR, `${spec.prefix}-${hash.slice(0, 12)}${spec.ext}`)
  const hashFile = spec.ext
    ? targetExe.replace(new RegExp(`${spec.ext.replace('.', '\\.')}$`, 'i'), '.sha256')
    : `${targetExe}.sha256`

  if (!force && existsSync(targetExe) && existsSync(hashFile)) {
    const prev = readFileSync(hashFile, 'utf8').trim()
    if (prev === hash) {
      return { exePath: targetExe, compiled: false, hash, platform: spec.platform }
    }
  }

  mkdirSync(dirname(targetExe), { recursive: true })
  const tmpExe = `${targetExe}.tmp.${process.pid}.${Date.now()}`

  if (spec.platform === 'win32') {
    if (!existsSync(CSC_PATH)) {
      throw new Error(`找不到系统 .NET 编译器: ${CSC_PATH}`)
    }
    const args = [
      '/nologo',
      '/optimize+',
      '/target:exe',
      `/out:${tmpExe}`,
      '/reference:System.Drawing.dll',
      '/reference:System.Windows.Forms.dll',
      '/reference:System.Web.Extensions.dll',
      `/reference:${join(FX_DIR, 'WPF', 'UIAutomationClient.dll')}`,
      `/reference:${join(FX_DIR, 'WPF', 'UIAutomationTypes.dll')}`,
      `/reference:${join(FX_DIR, 'WPF', 'WindowsBase.dll')}`,
      spec.srcPath,
    ]
    const res = spawnSync(CSC_PATH, args, { encoding: 'utf8', windowsHide: true })
    if (res.status !== 0) {
      try { unlinkSync(tmpExe) } catch { /* ignore */ }
      throw new Error(`编译 SkydiveNative.exe 失败 (exit=${res.status}):\n${res.stdout}\n${res.stderr}`)
    }
  } else {
    const swiftc = findMacSwiftCompiler()
    if (!swiftc) {
      throw new Error('找不到 macOS Swift 编译器 (swiftc)，请先在终端执行 `xcode-select --install` 安装 Xcode Command Line Tools。')
    }
    const args = [
      '-O',
      '-o', tmpExe,
      '-framework', 'AppKit',
      '-framework', 'CoreGraphics',
      '-framework', 'ApplicationServices',
      '-framework', 'ImageIO',
      '-framework', 'CoreText',
      '-framework', 'ScreenCaptureKit',
      spec.srcPath,
    ]
    const res = spawnSync(swiftc, args, { encoding: 'utf8' })
    if (res.status !== 0) {
      try { unlinkSync(tmpExe) } catch { /* ignore */ }
      throw new Error(`编译 SkydiveNativeMac 失败 (exit=${res.status}):\n${res.stdout}\n${res.stderr}`)
    }
    try { chmodSync(tmpExe, 0o755) } catch { /* ignore */ }
  }

  try {
    renameSync(tmpExe, targetExe)
  } catch (err) {
    try { unlinkSync(tmpExe) } catch { /* ignore */ }
    if (!existsSync(targetExe)) throw err
  }
  if (spec.platform === 'darwin') {
    try { chmodSync(targetExe, 0o755) } catch { /* ignore */ }
  }
  try { writeFileSync(hashFile, hash + '\n', 'utf8') } catch { /* parallel writer */ }

  // 顺手清理未被占用的旧版本编译产物（忽略正在运行的锁文件）
  try {
    const keepName = targetExe.split(/[\\/]/).pop()
    const keepHash = hashFile.split(/[\\/]/).pop()
    const cleanupRe = spec.platform === 'win32'
      ? /^SkydiveNative(-[a-f0-9]+)?\.(exe|sha256)$/i
      : /^SkydiveNativeMac(-[a-f0-9]+)?(\.sha256)?$/i
    for (const f of readdirSync(dirname(targetExe))) {
      if (f === keepName || f === keepHash) continue
      if (cleanupRe.test(f)) {
        try { unlinkSync(join(dirname(targetExe), f)) } catch { /* in use */ }
      }
    }
  } catch { /* ignore */ }

  return { exePath: targetExe, compiled: true, hash, platform: spec.platform }
}

export class NativeBridge extends EventEmitter {
  constructor(opts = {}) {
    super()
    this.platform = opts.platform || process.platform
    // The bundled Windows and macOS daemons both require atomic paste.
    this.supportsStreamingType = false
    this.supportsNativePet = typeof opts.supportsNativePet === 'boolean'
      ? opts.supportsNativePet
      : (this.platform === 'win32')
    this.exePath = opts.exePath || ''
    this.srcPath = opts.srcPath || (this.platform === 'darwin' ? NATIVE_SRC_MAC : NATIVE_SRC_WIN)
    this.log = opts.log || (() => {})
    this.proc = null
    this.readyPromise = null
    this.reqSeq = 1
    this._guardId = null
    this._guardProc = null
    this.pending = new Map()
    this.readyInfo = null
    this.disposed = false
    this._disposePromise = null
    this._cancelBoot = null
  }

  _spawnNative() {
    const { exePath } = ensureNativeBinary({ srcPath: this.srcPath, exePath: this.exePath, platform: this.platform })
    return spawn(exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  }

  _rejectPending(error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(error)
    }
    this.pending.clear()
  }

  async ensureStarted() {
    if (this.disposed) throw new Error('NativeBridge 已销毁')
    if (this.proc && this.readyPromise) {
      // A signal being sent does not mean the daemon has exited.
      if (this.proc.killed) throw new Error('SkydiveNative 正在退出')
      return this.readyPromise
    }

    const child = this._spawnNative()
    this.proc = child
    this.readyPromise = new Promise((resolve, reject) => {
      let buffer = ''
      const cancelBoot = (error) => {
        clearTimeout(bootTimer)
        reject(error)
      }
      const bootTimer = setTimeout(() => cancelBoot(new Error('SkydiveNative 启动超时 (6000ms)')), 6000)
      this._cancelBoot = cancelBoot

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        if (this.proc !== child || this.disposed) return
        buffer += chunk
        let idx
        while (this.proc === child && !this.disposed && (idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line) continue
          let msg
          try {
            msg = JSON.parse(line)
          } catch {
            this.log(`原生输出解析失败: ${line.slice(0, 120)}`)
            continue
          }

          if (msg.event === 'ready') {
            this.readyInfo = msg
            if (typeof msg.nativePet === 'boolean') {
              this.supportsNativePet = msg.nativePet
            }
            this._cancelBoot = null
            clearTimeout(bootTimer)
            resolve(msg)
            this.emit('ready', msg)
            continue
          }

          if (msg.event === 'preempt') {
            this.emit('preempt', msg)
            continue
          }

          if (msg.event === 'pet_action') {
            this.emit('pet_action', msg)
            continue
          }

          if (msg.event === 'overlay_annotated') {
            this.emit('overlay_annotated', msg)
            continue
          }

          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)
            this.pending.delete(msg.id)
            clearTimeout(p.timer)
            p.resolve(msg)
          }
        }
      })

      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (d) => {
        if (this.proc !== child || this.disposed) return
        const s = d.trim()
        if (s) this.log(`[native stderr] ${s.slice(0, 200)}`)
      })

      const onExit = (code, sig) => {
        if (this.proc !== child) return
        this.proc = null
        this._guardProc = null
        this.readyPromise = null
        this.readyInfo = null
        this._cancelBoot = null
        cancelBoot(new Error(`SkydiveNative 异常退出 (code=${code}, sig=${sig})`))
        this._rejectPending(new Error(`SkydiveNative 已退出 (code=${code}, sig=${sig})`))
        this.emit('exit', { code, sig })
      }
      child.once('exit', onExit)
      child.once('close', onExit) // spawn failures can close without an exit event
      child.on('error', cancelBoot)

      child.stdin.on('error', (err) => {
        // A broken pipe can race with shutdown. Only exit/close confirms termination.
        if (this.proc !== child || this.disposed) return
        cancelBoot(err)
        this._rejectPending(err)
      })
    })

    return this.readyPromise
  }

  async send(cmd, payload = {}, timeoutMs = 6000) {
    // Allocate at call time. This keeps the request ordering stable when a
    // caller is awaiting daemon startup while another caller cancels inputs.
    const id = this.reqSeq++
    // Cancellation is only meaningful on the already armed daemon.
    const cancel = cmd === 'cancel_inputs'
    const started = cancel ? null : this.ensureStarted()
    const child = this.proc
    if (cancel && (!child || child !== this._guardProc || this._guardId !== payload.guardId)) {
      throw new Error('NativeBridge cancel_inputs guard 已失效')
    }
    if (!cancel) await started
    if (this.disposed) throw new Error('NativeBridge disposed')
    if (!child || this.proc !== child || child.killed || !child.stdin.writable) {
      throw new Error('SkydiveNative stdin 不可写')
    }
    // A stale act can still be in the serial native queue after JS stops
    // waiting. Leave time for owned releases and, for typing, the clipboard.
    const typing = payload.action === 'type'
    const guardedInput = payload.guardId != null && payload.action !== 'wait'
    const reserve = Math.min(typing ? 1800 : 250, Math.floor(timeoutMs * 0.4))
    const deadline = this.platform === 'win32' && cmd === 'act' && (typing || guardedInput)
      ? { inputDeadlineMs: Date.now() + Math.max(0, timeoutMs - reserve) }
      : {}
    const line = JSON.stringify({ ...payload, ...deadline, id, cmd }) + '\n'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`SkydiveNative 命令超时: ${cmd} (${timeoutMs}ms)`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(line, 'utf8')
    })
  }

  ping() {
    return this.send('ping', {}, 2000)
  }

  async armGuard({ mouseThresholdPx = 150, graceMs = 600, nativeTakeover = false } = {}) {
    const optIn = this.platform === 'win32' && nativeTakeover === true
    const arming = this.send('arm_guard', {
      mouseThresholdPx, graceMs,
      ...(optIn ? { nativeTakeover: true } : {}),
    }, 2000)
    const child = this.proc
    const result = await arming
    // Keep the last binding across disarm and child restarts. A new process
    // must reject these actions until it has acknowledged its own guard.
    if (result?.ok === true) {
      this._guardProc = null
      if (!optIn) this._guardId = null
      else if (result.nativeTakeover === true && Number.isSafeInteger(result.guardId) && result.guardId > 0) {
        this._guardId = result.guardId
        this._guardProc = child
      }
    }
    return result
  }

  disarmGuard() {
    this._guardProc = null
    return this.send('disarm_guard', {}, 2000)
  }

  releaseInputs() {
    return this.send('release_inputs', {}, 2000)
  }

  async cancelInputs(guardId, timeoutMs = 2000) {
    if (!Number.isSafeInteger(guardId) || guardId <= 0 || this._guardId !== guardId) {
      throw new Error('NativeBridge cancel_inputs guard 已失效')
    }
    return this.send('cancel_inputs', { guardId }, timeoutMs)
  }

  capture({ maxWidth = 1280, quality = 68, includeUia = true, includeZoom = false, includeGrid = false, includeSom = true, uiaMaxNodes = 48, uiaBudgetMs = 55, includeCheckpointSignals = false, includeVoiceSignature = false } = {}) {
    return this.send('capture', {
      maxWidth, quality, includeUia, includeZoom, includeGrid, includeSom, uiaMaxNodes, uiaBudgetMs,
      ...(includeCheckpointSignals === true ? { includeCheckpointSignals } : {}),
      ...(includeVoiceSignature === true ? { includeVoiceSignature } : {}),
    }, 5000)
  }

  crop({ x = 500, y = 500, size = 512, quality = 84, resizeTo = 0 } = {}) {
    return this.send('crop', { x, y, size, quality, resizeTo }, 3000)
  }

  fastHash({ voiceWidth } = {}) {
    return this.send('hash', Number.isInteger(voiceWidth) ? { voiceWidth } : {}, 2500)
  }

  act(actionPayload, timeoutMs = 5000) {
    const payload = this._guardId == null ? actionPayload : { ...actionPayload, guardId: this._guardId }
    return this.send('act', payload, timeoutMs)
  }

  petUpdate(payload) {
    return this.send('pet_update', payload, 2500)
  }

  petHide() {
    return this.send('pet_hide', {}, 2000)
  }

  overlayDraw(payload = {}) {
    return this.send('overlay_draw', payload, 3000)
  }

  overlayAnnotate(payload = {}) {
    return this.send('overlay_annotate', payload, 2500)
  }

  overlayClear(layer = 'all') {
    return this.send('overlay_clear', { layer }, 2000)
  }

  overlayStatus() {
    return this.send('overlay_status', {}, 2500)
  }

  overlayProbe(payload = {}) {
    return this.send('overlay_probe', payload, 3000)
  }

  dispose() {
    if (this._disposePromise) return this._disposePromise
    const { promise, resolve } = Promise.withResolvers()
    this._disposePromise = promise
    this.disposed = true
    const error = new Error('NativeBridge disposed')
    this._cancelBoot?.(error)
    this._cancelBoot = null
    this.readyPromise = null
    this.readyInfo = null
    this._rejectPending(error)

    const child = this.proc
    if (!child) {
      resolve()
      return promise
    }

    // Windows acknowledges shutdown before ReleaseAllInputs and host cleanup.
    // Wait for actual termination, even if stdin closes or the ACK arrives early.
    const finish = () => {
      clearTimeout(timer)
      child.off('exit', finish)
      child.off('close', finish)
      if (this.proc === child) this.proc = null
      resolve()
    }
    let timer = setTimeout(() => {
      timer = setTimeout(finish, KILL_WAIT_MS)
      try { child.kill('SIGKILL') } catch { /* bounded wait even if kill failed */ }
    }, SHUTDOWN_GRACE_MS)
    child.once('exit', finish)
    child.once('close', finish)
    try {
      if (child.stdin.writable) {
        child.stdin.write(JSON.stringify({ id: this.reqSeq++, cmd: 'shutdown' }) + '\n')
      }
    } catch { /* EOF can still stop the command loop */ }
    try { child.stdin.end() } catch { /* already closed */ }
    return promise
  }
}
