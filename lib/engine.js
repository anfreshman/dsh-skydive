/**
 * engine.js —— dsh-skydive 极速桌面操控主循环引擎（Skydive 连续流工程范式）
 *
 * 核心链路：
 *   1. 原生守护进程采屏 + 并行 UIA 树（~45ms）+ 后台预采入库折叠本地等待
 *   2. 单轮无污染状态机 + 时间/物理状态头 + 320 字 VFS 笔记槽（notes）
 *   3. 强制彻底关闭思考（reasoningEffort: 'off' -> thinking: disabled）
 *   4. 逐行极简文本 DSL + Token 级 begin(预移光标) / delta(边吐边敲) 抢跑执行
 *   5. 过期帧时间戳校验（captureTs + maxStaleMs），防网络抖动点错新弹窗
 *   6. 人工抢控 NACK（物理动鼠标/点击 → 释放按键暂停接管，支持一键无缝续跑；Esc/热键 → 瞬时彻底急停）
 *   7. 取消总步数硬上限（maxSteps=0），改为连续无进展熔断（maxStuckSteps=6）
 */

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { NativeBridge } from './native-bridge.js'
import {
  checkpointChangeIsOutsideControls, checkpointControlsMatch, checkpointFingerprint, checkpointIsBusy, checkpointPixelsChanged,
  checkpointProbeChanged, checkpointStructureChanged, isCheckpointClick, isCheckpointProbe,
} from './checkpoints.js'
import {
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_DEXTER,
  getSystemPrompt,
  StreamingActionParser,
  formatUiaContext,
  formatOpenWindowsContext,
  extractEnvSnapshot,
  formatEnvDiff,
  formatActionShort,
} from './protocol.js'
import { assessActionRisk } from './safety.js'
import { streamViaDshLlm, streamViaExternalHttp, resolveDshRoute } from './llm-fast.js'
import { getVoiceStatus, isExactVoiceStop, exactVoiceDirection, interpretVoiceCommand, prepareLocalSenseVoice, buildScreenContextForVoice } from './voice.js'
import { isSelfEchoTranscript } from './voice-duplex.js'
import { buildLongHorizonPlan, updateLongHorizonPlan, formatPlanForPrompt } from './planner.js'
import { ComputerMemoryStore, sanitizeCaptureForMemory } from './memory-store.js'
import { verifyTaskCompletion, evaluateWatchCondition } from './reflector.js'
import { DexterMotorClient } from './dexter-motor.js'
import {
  CROP_ZOOM_SYSTEM_PROMPT,
  computeAdaptiveCropSizes,
  groundWithExternalModel,
  mapCropNormToScreenNorm,
  parseGroundingPoint,
} from './grounder.js'

const PET_ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'pet')
const PREWARM_MAX_TOKENS = 8
const VOICE_FRAME_TTL_MS = 400
const PREWARM_SYSTEM = 'Reply with OK.'

export const DEFAULT_CONFIG = {
  disableThinking: true,
  provider: '',
  model: '',
  maxWidth: 1280, // 经 OSWorld-G & ScreenSpot-Pro 实测：1280px 较 1024px 首击命中率提升 4× 且消除 16:9 纵向偏置（仅 +55ms）
  jpegQuality: 68,
  includeUia: true,
  includeGrid: false, // 实测青色网格在 deepseek-flash 上反向降精度，默认关闭（仅保留 0px 精准 UIA Set-of-Mark）
  includeSom: true,
  uiaMaxNodes: 48,
  uiaBudgetMs: 75,
  cropZoomSize: 0, // 0 = 按显示器分辨率自适应两级渐进裁切（mid 28% 屏宽 + tight 14% 2× 放大）；>0 则固定首级裁切边长
  progressiveCropZoom: true, // 开启纯 DS 两级渐进精定位（512/768px 中焦 -> 256px 2× 紧焦，防飘移限幅）
  grounderEnabled: false, // 可选外部定位端点（默认关闭，纯 DS 零本地模型开箱即用）
  grounderBaseUrl: '',
  grounderApiKey: '',
  grounderModel: '',
  grounderCoordMode: 'auto',
  maxSteps: 0, // 0 = 不限总步数
  maxStuckSteps: 6,
  maxWaitSteps: 14, // 慢页面/Steam 等重应用允许最多连续等待 14 拍（画变即归零），不计入卡死熔断
  maxActionsPerStep: 8,
  actionCheckpoints: false, // 实验：滚动、窗口切换等动作之后，用新画面再决定后续动作
  interruptibleWaits: false, // 实验：等待期间保留接管能力，显式等待后重新观察
  nativeTakeover: false, // Windows 实验：合成输入期间允许真人键鼠接管
  checkpointStopStream: false, // 切换动作成功后终止已被丢弃的回复尾部
  checkpointFastProbe: false, // 可选轻量探测；确认仍依赖完整采屏
  checkpointMaxWaitMs: 650, // 检查点观察窗口；不包含已经发出的原生采屏耗时
  prewarmOnLoad: true, // 插件加载后在后台发一条极小请求预热模型连接（不阻塞就绪；false 关闭）
  prewarmTimeoutMs: 10000, // 预热最长等待；超时静默放弃，不影响任务
  maxTokens: 260,
  temperature: 0,
  verifyBeforeDone: true, // 快慢双速：多步长程任务宣告 done 前执行至多 1 次 low-think 终态视觉核验，拦截漏填/漏行
  verifyCompletionEvidence: false, // 界面动作与完成确认分轮
  safetyBrake: true,
  mousePreemptPx: 150,
  maxStaleMs: 5000,
  postActionSettleMs: 55,
  maxSettleWaitMs: 200,
  visualHistoryFrames: 1,
  voiceProvider: 'auto', // 'auto' (优先 sensevoice-local，未就绪自动回退 deepseek-asr) | 'sensevoice-local' | 'custom-http'
  voiceLanguage: 'auto',
  voiceVadThreshold: 0.028,
  voiceTtsEnabled: true, // Layer-1 全双工语音播报（Web Speech TTS + 声学/字面双层回声抑制 + 真人插话瞬时切断）
  voiceFastStop: false, // 实验：完整的明确停止指令可跳过语义模型
  voiceMicroTurn: false, // 实验：首个动作前收到纠偏，重采画面并最多重启两次当前步骤
  voiceInputHold: false, // 收到完整 WAV 后暂停新动作，直至转写和意图判断结束
  voiceOnsetHold: false, // 实验：客户端确认开口后提前暂停新动作
  voiceEarlyGuard: false, // 实验：强语音候选短暂延后动作，未确认就自动放行
  voiceDragBrake: false, // Windows 实验：双强帧打断正在执行的原生拖拽
  voiceDragBrakeRetry: false, // Windows 实验：拖拽候选通知失败时，用相同编号重试一次
  voiceDragConfirm: false, // Windows 实验：拖拽被语音中断后，方向短句需手动选择
  voiceCandidatePreview: false, // 实验：弱音接强音时提前一帧等待后续候选
  voiceSplitOnset: false, // 实验：允许一次短暂停顿两侧的有声帧共同确认开口
  voiceFastDirection: false, // 仅在运行中的语音微回合使用，方向短句仍由主模型结合画面决定动作
  voiceTurnPrefetch: false, // 实验：语音转写期间并行预采首帧，完整指令获准后才允许复用
  voiceAsrUrl: '',
  voiceAsrModel: 'sensevoice-small',
  mode: 'dsh', // 'dsh' | 'external'
  externalBaseUrl: '',
  externalApiKey: '',
  externalModel: 'deepseek-chat',
  externalOmniAudio: false, // 外部 Omni 模型（如 DashScope Qwen3-Omni / vLLM-Omni）直传 16kHz WAV，省掉串行 ASR
  showOverlayHud: true, // AI 动作视觉反馈 HUD（开启 WDA_EXCLUDEFROMCAPTURE，绝不污染截屏）
  dexterEnabled: false, // 可选 System-1 本地 Dexter-1 0.8B 视觉-运动皮层（134ms / 5Hz 控鼠）
  dexterWsUrl: 'ws://127.0.0.1:8765/ws',
  dexterApiKey: '',
  dexterMaxTicks: 40,
}

const GENERIC_MILESTONE_NOTE_RE = /^(ok|done|next|completed?|finished|继续|完成|已完成|好了|已打开|已点击|已切换|已提交|已关闭|已保存)[。！!., ]*$/i
const INCOMPLETE_NEXT_NOTE_RE = /(待补|待填|待写|待改|待创建|待确认|需确认|需重命名|需修改|需补充|未完成|尚未|还没|未写入|未保存|未找到|路径不存在|找不到|并非|不是目标|选错|点错|是否已选|不确定|not yet|still need|missing|incomplete|unsure|need to verify|needs verification|wrong\s+(?:item|file|page|folder))/i

/**
 * 检验 `next <note>` 是否自相矛盾地承认当前里程碑仍未完成/有误（如「副标题待补」「但文件名不对，需重命名」）。
 */
export function isIncompleteNextNote(note) {
  const s = String(note || '').trim()
  return s.length > 0 && INCOMPLETE_NEXT_NOTE_RE.test(s)
}

/**
 * 从 `next <note>` 附带说明中提取值得跨页持久化的客观事实（数字/键值/名称等），避免模型忘了单独发 `n +...` 导致切页失忆。
 */
export function extractPersistableMilestoneFact(note) {
  const s = String(note || '').replace(/\s+/g, ' ').trim()
  if (s.length < 4) return ''
  if (GENERIC_MILESTONE_NOTE_RE.test(s)) return ''
  if (/\d|[=:：]/.test(s) || s.length >= 10) {
    return s.slice(0, 120)
  }
  return ''
}

function sleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

// Only for side-effect-free model requests. Some providers keep streaming
// after abort. Never race native input, capture or release against this signal.
async function untilCorrection(request, signal) {
  if (!signal) return request
  const cancelled = Promise.withResolvers()
  const stop = () => cancelled.resolve(null)
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try {
    return await Promise.race([request, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

const DRAG_INTERRUPTED = 'DRAG_INTERRUPTED: Releasing the mouse may have caused a drop anywhere along the path. Inspect the item and its destination in the fresh frame. Do not repeat the old drag blindly.'
const DRAG_REVIEW_HINT = '拖拽物件可能已在途中放下。语音方向尚未执行，请先核对物件位置。'

// The local VAD records onset before either HTTP request is sent. Use it
// within a run, with arrival order breaking ties and ordering legacy turns.
function earlierVoice(a, b) {
  if (!b) return false
  if (a.epoch === b.epoch && a.spokenAt != null && b.spokenAt != null && a.spokenAt !== b.spokenAt) {
    return a.spokenAt < b.spokenAt
  }
  return a.order < b.order
}

function checkNativeInput(result, correctionSignal) {
  if (correctionSignal?.aborted && result?.ok === false &&
      result.error === 'input_cancelled' && result.released === true) {
    return { ok: false, error: 'action_aborted' }
  }
  if (result?.error === 'input_ime_restore_unconfirmed' && result.released !== false) {
    throw new Error('未能确认输入法已恢复，请检查输入法和已输入的内容，避免重复输入')
  }
  if (result?.released === false || /^input_/.test(result?.error || '')) {
    const warning = result.released === false ? '，按键释放尚未确认' : ''
    throw new Error(`原生输入已停止（${result.error || 'input_release_failed'}）${warning}，请检查当前画面`)
  }
  return result
}

function canResumeAfterPreempt(reason) {
  return reason === 'physical_mouse_takeover' || reason === 'physical_keyboard_takeover' ||
    reason === 'voice_barge_in' || reason === 'voice_input_failed'
}

export class SkydiveEngine extends EventEmitter {
  constructor(ctx, opts = {}) {
    super()
    this.ctx = ctx
    this.log = opts.log || (() => {})
    this.config = { ...DEFAULT_CONFIG, ...(opts.config || {}), disableThinking: true }
    this.native = opts.native || new NativeBridge({ log: this.log })
    this.streamImpl = opts.streamImpl || null
    this.voiceInterpretImpl = opts.voiceInterpretImpl || null
    this.planLlmImpl = opts.planLlmImpl || null
    this.reflectLlmImpl = opts.reflectLlmImpl || null
    this.watchLlmImpl = opts.watchLlmImpl || null
    this.grounderImpl = opts.grounderImpl || null
    this.dexter = opts.dexter || null
    this.memory = opts.memory || new ComputerMemoryStore({ filePath: opts.memoryFilePath || '', maxEntries: 500 })
    this.memory.load().catch(() => {})
    this.platform = opts.platform || this.native?.platform || process.platform
    this._resolvedRoute = null // pinned DSH provider/model for the current run (reset on start)
    this._prewarmPromise = null
    this._prewarmController = null
    this._prewarmState = { status: 'idle', startedAt: 0, endedAt: 0, ms: 0, error: '', provider: '', model: '' }
    this._watchTimer = null
    this._watchState = { active: false, rule: '', lastHash: '', checks: 0, triggers: 0, lastMessage: '', startedAt: 0 }

    this.state = {
      status: 'idle', // idle | running | awaiting_approval | paused_takeover | completed | preempted | failed | stopped
      runId: null,
      goal: '',
      plan: [],
      planIdx: 0,
      step: 0,
      startedAt: 0,
      endedAt: 0,
      summary: '',
      preemptReason: '',
      pendingApproval: null,
      notes: '',
      taskNotes: [],
      lastPetReply: '',
      totalActions: 0,
      lastMetrics: null,
      route: null,
    }

    this.history = []
    this._abortController = null
    this._approvalResolver = null
    this._runPromise = null
    this._voiceTargetEpoch = 0
    this._voiceArrivalSeq = 0
    this._snapshotSeq = 0
    this._voiceApprovalEpoch = 0
    this._voiceModeEpoch = 0
    this._sessionCtx = null // 供 paused_takeover 无缝续跑保留 trajectory / notes / cfg
    this._prefetched = null // { cap, jpegBuffer, attachmentRef, ts, maxAgeMs? }
    this._pendingVoiceTurn = null
    this._voiceTail = null
    this._warmupController = null
    this._warmupFrame = null // 开口 140ms 期间预采屏+预传图缓存，停顿出字即 0ms 进推理
    this._warmupPromise = null
    this._lastCap = null // 最近一帧观测缓存，供语音入口做通用实时屏幕上下文音近纠错
    this._pendingClarification = null // 听不清/低置信度语音反问态 { rawText, suggestedGoal, question, ts }
    this._recentCompleted = null // 最近 45s 内完成的子句记忆，供后续分句无缝衔接上下文
    this._recentSpokenReplies = [] // Layer-B 自回声抑制滑动窗：最近 15s 内大肥鱼播报过的语音回复

    this._onPreempt = (ev) => this._handlePreempt(ev)
    this.native.on('preempt', this._onPreempt)

    this._petUi = {
      awake: false,
      listening: false,
      speaking: false,
      unconfirmedScope: '',
      transcribing: false,
      rms: 0,
      threshold: this.config.voiceVadThreshold || 0.022,
      lastText: '',
      lastReply: '',
      lastSttMs: 0,
      lastError: '',
    }
    this._nativePetShown = false
    this._petHoldUntil = 0
    this._petHoldTimer = null
    this._petLastKey = ''
    this._onPetAction = (ev) => this._handleNativePetAction(ev)
    this.native.on?.('pet_action', this._onPetAction)
    this._userAnnotations = []
    this._annotateInteractive = false
    this._onOverlayAnnotated = (ev) => {
      this._userAnnotations = Array.isArray(ev?.annotations) ? ev.annotations : []
      this._annotateInteractive = Boolean(ev?.interactive)
      this._pushLog({ kind: 'overlay_annotated', count: this._userAnnotations.length, annotations: this._userAnnotations })
      this._emitEvent('overlay_annotated', { count: this._userAnnotations.length, annotations: this._userAnnotations, interactive: this._annotateInteractive })
      this._syncDesktopPet()
    }
    this.native.on?.('overlay_annotated', this._onOverlayAnnotated)
  }

  hasNativePet() {
    if (this.native?.readyInfo && typeof this.native.readyInfo.nativePet === 'boolean') {
      return this.native.readyInfo.nativePet
    }
    if (typeof this.native?.supportsNativePet === 'boolean') {
      return this.native.supportsNativePet
    }
    return typeof this.native?.petUpdate === 'function'
  }

  updatePetUi(patch = {}) {
    if (!patch || typeof patch !== 'object') return { ok: true, nativePet: this.hasNativePet() }
    const allowed = ['awake', 'listening', 'speaking', 'unconfirmedScope', 'transcribing', 'rms', 'threshold', 'lastText', 'lastReply', 'lastSttMs', 'lastError']
    for (const k of allowed) {
      if (k in patch) this._petUi[k] = patch[k]
    }
    if (this._petUi.listening) this._petUi.awake = true
    if (patch.awake === false && !this._petUi.listening) {
      this._petHoldUntil = 0
    }
    this._syncDesktopPet()
    return { ok: true, nativePet: this.hasNativePet(), visible: this._nativePetShown }
  }

  hideDesktopPet() {
    this._petUi.awake = false
    this._petUi.listening = false
    this._petUi.speaking = false
    this._petUi.unconfirmedScope = ''
    this._petHoldUntil = 0
    clearTimeout(this._petHoldTimer)
    if (this._nativePetShown && typeof this.native?.petHide === 'function') {
      this._nativePetShown = false
      this._petLastKey = ''
      this.native.petHide().catch(() => {})
    }
    return { ok: true }
  }

  _buildDesktopPetPayload() {
    const st = this.state.status || 'idle'
    const activeSnap = st === 'running' || st === 'awaiting_approval' || st === 'paused_takeover'
    const inHold = Date.now() < this._petHoldUntil
    const visible = this._petUi.awake || activeSnap || this._petUi.listening || inHold
    if (!visible) return { visible: false }

    const v = this._petUi
    const apr = this.state.pendingApproval
    const m = this.state.lastMetrics
    const voiceInfo = getVoiceStatus(this.ctx, this.config)
    const rmsPct = Math.min(100, Math.round((Number(v.rms || 0) / Math.max(0.01, Number(v.threshold || 0.022) * 3)) * 100))

    let spriteFile = 'pet-happy.png'
    let tone = 'listen'
    let badge = v.listening ? 'MIC' : '⚡'
    let title = '⚡ Skydive 语音小鲸'
    let body = ''
    let detail = ''
    let sub = ''
    let showRms = Boolean(v.listening)
    let forceExpand = false
    let buttons = []

    if (apr) {
      spriteFile = 'pet-ask.png'
      tone = 'warn'
      badge = '待确认'
      title = `⚠️ 主人确认一下 · ${apr.label || '高危操作'}`
      body = apr.reason || '请确认是否执行该操作'
      detail = apr.actionText || ''
      sub = v.listening
        ? '🎤 可直接自然语音回复（如“发吧”或“别发，改一下内容”）'
        : '点下方按钮确认，或点「🎤 开麦」直接语音沟通'
      forceExpand = true
      buttons = [
        { id: 'approve', label: '✓ 批准', style: 'green' },
        { id: 'skip', label: '跳过', style: 'default' },
        { id: 'abort', label: '终止', style: 'red' },
      ]
      if (!v.listening) buttons.unshift({ id: 'toggle_mic', label: '🎤 开麦', style: 'primary' })
    } else if (st === 'paused_takeover') {
      spriteFile = 'pet-ask.png'
      tone = this.state.preemptReason === 'uipi_elevated_window' ? 'warn' : (v.speaking ? 'speak' : 'listen')
      badge = this.state.preemptReason === 'uipi_elevated_window' ? '需手动' : (v.speaking ? '听你说' : '已暂停')
      title = this.state.preemptReason === 'uipi_elevated_window'
        ? '🛡️ 管理员权限窗口需要你操作哦'
        : (this.state.preemptReason === 'voice_barge_in' ? '🎤 已暂停新动作' : '🖐️ 已暂停')
      body = v.speaking
        ? '🔴 正在听你完整说完...'
        : (v.transcribing
            ? '⏳ 正在理解你的完整指令...'
            : (this.state.preemptReason === 'uipi_elevated_window'
                ? (this.state.summary || '当前窗口为管理员权限，受 Windows 安全隔离保护，请手动操作后点继续～')
                : (this.state.lastPetReply || v.lastReply || '直接自然告诉我接下来怎么做、改什么内容，或让我停下～')))
      sub = v.lastText
        ? `刚才听到：「${v.lastText}」(${v.lastSttMs || 0}ms)`
        : (this.state.preemptReason === 'uipi_elevated_window'
            ? '手动点完或切走该窗口后，点「▶ 继续」或开口告诉我（如需自动操控管理员软件，请以管理员身份启动 DSH）'
            : `当前目标：${this.state.goal || ''}`)
      if (this.state.preemptReason === 'voice_input_failed' || this.state.inputReleaseWarning) {
        tone = 'warn'
        title = this.state.inputReleaseWarning ? '已暂停 · 请检查输入状态' : '已暂停 · 语音未确认'
        body = this.state.summary
        sub = this.state.inputReleaseWarning || '核对画面后再继续'
      } else if (this.state.summary && !v.speaking && !v.transcribing) {
        body = this.state.summary
      }
      forceExpand = true
      buttons = [
        { id: 'toggle_mic', label: v.listening ? (v.speaking ? '🔴 聆听中' : '🎤 关麦') : '🎤 开麦', style: v.speaking ? 'red' : 'primary' },
        ...(v.speaking ? [{ id: 'flush_voice', label: '⚡ 说完了', style: 'amber' }] : []),
        { id: 'resume', label: '▶ 继续', style: 'green' },
        { id: 'stop', label: '终止', style: 'red' },
      ]
      if (this._sessionCtx?.dragReview) {
        const scope = !v.speaking && !v.transcribing && this.voiceDirectionScope()
        tone = 'warn'
        title = '拖拽已暂停 · 请核对落点'
        body = DRAG_REVIEW_HINT
        sub = this.state.inputReleaseWarning || (scope ? '选择实际方向并继续，或终止任务' :
          v.speaking || v.transcribing ? '语音处理结束后，请手动选择方向' : '等待确认输入已释放')
        buttons = [
          ...(scope ? ['左', '右', '上', '下'].map(label => ({ id: 'direction:' + label + ':' + scope, label, style: 'default' })) : []),
          ...(this.state.inputReleaseWarning ? [{ id: 'retry_release', label: '重试释放', style: 'amber' }] : []),
          { id: 'stop', label: '终止', style: 'red' },
        ]
      }
    } else if (st === 'running') {
      spriteFile = 'pet-inspect.png'
      tone = v.speaking ? 'speak' : 'run'
      const hasPlan = Array.isArray(this.state.plan) && this.state.plan.length >= 2
      const pIdx = Math.min(this.state.planIdx || 0, Math.max(0, (this.state.plan?.length || 1) - 1))
      badge = v.speaking ? '听你说' : (hasPlan ? `${pIdx + 1}/${this.state.plan.length}` : `S${this.state.step}`)
      title = hasPlan
        ? `⚡ [${pIdx + 1}/${this.state.plan.length}] Step ${this.state.step} · 极速操控中`
        : `⚡ Step ${this.state.step} · 极速操控中`
      body = hasPlan ? `🎯 ${this.state.plan[pIdx]}` : `🎯 ${this.state.goal || ''}`
      const perf = m ? `采屏 ${m.captureMs}ms · 首字 ${m.ttftMs}ms` : '正在采屏与首拍推理...'
      sub = (this.state.lastPetReply || v.lastReply)
        ? `🐳 ${this.state.lastPetReply || v.lastReply} · ${perf}`
        : `${perf} · ${v.listening ? '可用语音纠偏' : '动鼠标 / Esc 急停'}`
      const feedback = this._correctionFeedback()
      if (feedback && !v.speaking) sub = feedback
      const progress = this._voiceProgress()
      if (progress || v.speaking) {
        title = progress?.title || '正在听你说'
        badge = progress?.badge || '听你说'
        tone = progress ? 'listen' : 'warn'
        sub = progress?.detail || (this.voiceOnsetScope() ? '等待暂停确认，动作可能仍在执行' : '任务仍在运行，需要立即停止请点急停')
        if (!progress && v.unconfirmedScope && v.unconfirmedScope === this.voiceOnsetScope()) {
          title = '暂停未确认'
          badge = '未确认'
          sub = '动作可能仍在执行，需要立即停止请按 Esc'
        }
        forceExpand = true
      }
      buttons = [
        { id: 'toggle_mic', label: v.listening ? (v.speaking ? '🔴 聆听中' : '🎤 监听中') : '🎤 开麦', style: v.speaking ? 'red' : (v.listening ? 'primary' : 'default') },
        ...(v.speaking ? [{ id: 'flush_voice', label: '⚡ 说完了', style: 'amber' }] : []),
        { id: 'stop', label: '🛑 急停', style: 'red' },
      ]
    } else {
      if (v.speaking) {
        spriteFile = 'pet-inspect.png'
        tone = 'speak'
        badge = '听你说'
      } else if (st === 'failed' || st === 'preempted' || st === 'stopped') {
        spriteFile = 'pet-dizzy.png'
        tone = 'listen'
        badge = v.listening ? 'MIC' : '已停'
      } else {
        spriteFile = 'pet-happy.png'
        tone = 'listen'
        badge = v.listening ? 'MIC' : '⚡'
      }
      const petLine = v.lastReply || this.state.lastPetReply || ''
      body = v.speaking
        ? '🔴 正在听你完整说完...'
        : v.transcribing
          ? '⏳ 正在转写并理解你的指令...'
          : st === 'completed' && this.state.summary
            ? `✓ 完成啦：${this.state.summary}`
            : (st === 'failed' || st === 'preempted' || st === 'stopped') && this.state.summary
              ? `💫 ${this.state.summary}`
              : petLine
                ? `🐳 ${petLine}`
                : '🐳 不用记任何关键字，直接完整说出你想做的事吧！'
      sub = v.lastError
        ? `⚠️ ${v.lastError}`
        : v.lastText
          ? `刚才听到：「${v.lastText}」(${v.lastSttMs || 0}ms)`
          : '可拖到桌面任意位置 · 右键收起气泡 · 途中随时开口沟通'
      forceExpand = Boolean(v.speaking || v.transcribing)
      buttons = [
        { id: 'toggle_mic', label: v.listening ? (v.speaking ? '🔴 听你说话中' : '🎤 语音监听中') : '🎤 点击开麦说话', style: v.speaking ? 'red' : (v.listening ? 'primary' : 'green') },
        ...(v.speaking ? [{ id: 'flush_voice', label: '⚡ 说完了', style: 'amber' }] : []),
        ...(this.native?.overlayAnnotate ? [{ id: this._userAnnotations.length ? 'clear_annotations' : 'toggle_annotate', label: this._userAnnotations.length ? `🧹 清标注(${this._userAnnotations.length})` : '✏️ 屏幕画圈', style: 'default' }] : []),
      ]
      if (voiceInfo.dshSpeechMounted && !voiceInfo.senseVoiceReady) {
        buttons.push({ id: 'prepare_voice', label: '⬇ 本地语音', style: 'default' })
      }
    }

    return {
      visible: true,
      spritePath: join(PET_ASSET_DIR, spriteFile),
      tone,
      badge,
      title,
      body,
      detail,
      sub,
      showRms,
      rmsPct,
      forceExpand,
      buttons,
    }
  }

  _syncDesktopPet() {
    if (!this.hasNativePet()) return
    const payload = this._buildDesktopPetPayload()
    if (!payload.visible) {
      if (this._nativePetShown) {
        this._nativePetShown = false
        this._petLastKey = ''
        this.native.petHide().catch(() => {})
      }
      return
    }
    const key = JSON.stringify(payload)
    if (key === this._petLastKey && this._nativePetShown) return
    this._petLastKey = key
    this._nativePetShown = true
    this.native.petUpdate(payload).catch(() => {})
  }

  async _handleNativePetAction(ev) {
    const action = String(ev?.action || '')
    if (!action) return
    if (action === 'approve' || action === 'skip' || action === 'abort') {
      this.resolveApproval(action)
      return
    }
    if (action === 'stop') {
      await this.stop('desktop_pet_stop')
      return
    }
    if (action.startsWith('direction:')) {
      const scope = this.voiceDirectionScope()
      const choice = /^direction:([左右上下]):(.+)$/u.exec(action)
      if (scope && choice?.[2] === scope && this._sessionCtx.dragReview &&
          !this._petUi.speaking && !this._petUi.transcribing) {
        await this.resume('改到' + choice[1] + '边', { directionScope: scope })
      }
      return
    }
    if (action === 'retry_release' && (!this.state.inputReleaseWarning || !this._sessionCtx?.dragReview)) return
    if (action === 'resume' || action === 'retry_release') {
      try { await this.resume('') } catch { /* ignore */ }
      return
    }
    if (action === 'prepare_voice') {
      prepareLocalSenseVoice(this.ctx)
      this._syncDesktopPet()
      return
    }
    if (action === 'toggle_annotate') {
      this._annotateInteractive = !this._annotateInteractive
      this.setAnnotateMode({ active: this._annotateInteractive }).catch(() => {})
      this._syncDesktopPet()
      return
    }
    if (action === 'clear_annotations') {
      this.clearOverlay('annotation').catch(() => {})
      return
    }
    if (action === 'dismiss') {
      this.hideDesktopPet()
      this._emitEvent('pet_command', { action: 'dismiss' })
      return
    }
    this._emitEvent('pet_command', { action })
  }

  getConfig() {
    return {
      ...this.config,
      voiceTurnPrefetch: this.voiceTurnPrefetchEnabled(),
      externalApiKey: this.config.externalApiKey ? '***' : '',
      hasExternalApiKey: Boolean(this.config.externalApiKey),
      dexterApiKey: this.config.dexterApiKey ? '***' : '',
      hasDexterApiKey: Boolean(this.config.dexterApiKey),
    }
  }

  getPrewarmStatus() {
    return { ...this._prewarmState }
  }

  /**
   * 插件加载后在后台发一条极小的 thinking-off 请求，预热 provider 连接、鉴权与模型路由。
   * 不阻塞就绪、不重试、不改任务状态；成功/失败/超时都只记录在 _prewarmState。
   * 单次加载只执行一次；显式重复调用复用同一个 Promise。
   */
  prewarmModel() {
    if (this._prewarmPromise) return this._prewarmPromise
    const cfg = this.config
    const startedAt = Date.now()
    const controller = new AbortController()
    this._prewarmController = controller
    const timeoutMs = Math.max(1, Number(cfg.prewarmTimeoutMs) || 10000)
    const timer = setTimeout(() => {
      try { controller.abort() } catch { /* ignore */ }
    }, timeoutMs)
    this._prewarmState = { status: 'running', startedAt, endedAt: 0, ms: 0, error: '', provider: '', model: '' }

    const finish = (patch, error = '') => {
      const endedAt = Date.now()
      this._prewarmState = { ...this._prewarmState, ...patch, endedAt, ms: endedAt - startedAt, error }
      return { ok: this._prewarmState.status === 'ready', ...this._prewarmState }
    }

    const run = async () => {
      try {
        let res
        if (cfg.mode === 'external') {
          if (!cfg.externalBaseUrl) return finish({ status: 'skipped' })
          res = await streamViaExternalHttp({
            baseUrl: cfg.externalBaseUrl,
            apiKey: cfg.externalApiKey,
            model: cfg.externalModel,
            system: PREWARM_SYSTEM,
            turns: [{ role: 'user', text: 'OK' }],
            maxTokens: PREWARM_MAX_TOKENS,
            temperature: 0,
            reasoningEffort: 'off',
            signal: controller.signal,
          })
        } else {
          const routedCfg = this._routeConfig(cfg)
          res = await streamViaDshLlm({
            ctx: this.ctx,
            provider: routedCfg.provider,
            model: routedCfg.model,
            system: PREWARM_SYSTEM,
            turns: [{ role: 'user', text: 'OK' }],
            maxTokens: PREWARM_MAX_TOKENS,
            temperature: 0,
            reasoningEffort: 'off',
            signal: controller.signal,
          })
        }
        if (controller.signal.aborted) return finish({ status: 'timeout' }, `prewarm timeout after ${timeoutMs}ms`)
        return finish({ status: 'ready', provider: res?.provider || '', model: res?.model || '' })
      } catch (err) {
        if (controller.signal.aborted) return finish({ status: 'timeout' }, `prewarm timeout after ${timeoutMs}ms`)
        return finish({ status: 'failed' }, String(err?.message || err || 'prewarm failed').slice(0, 240))
      } finally {
        clearTimeout(timer)
        if (this._prewarmController === controller) this._prewarmController = null
      }
    }

    this._prewarmPromise = run()
    return this._prewarmPromise
  }

  _routeConfig(cfg) {
    const route = this._resolvedRoute || {}
    return {
      ...cfg,
      provider: cfg.provider || route.provider || '',
      model: cfg.model || route.model || '',
    }
  }

  updateConfig(patch = {}) {
    const next = { ...this.config }
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_CONFIG)) continue
      if ((k === 'externalApiKey' || k === 'dexterApiKey') && v === '***') continue
      next[k] = v
    }
    next.maxWidth = Math.max(480, Math.min(1600, Number(next.maxWidth) || 1024))
    next.jpegQuality = Math.max(35, Math.min(90, Number(next.jpegQuality) || 65))
    next.maxSteps = Math.max(0, Math.min(500, Number(next.maxSteps) || 0))
    next.maxStuckSteps = Math.max(2, Math.min(30, Number(next.maxStuckSteps) || 6))
    next.maxWaitSteps = Math.max(4, Math.min(40, Number(next.maxWaitSteps) || 14))
    next.maxActionsPerStep = Math.max(1, Math.min(8, Number(next.maxActionsPerStep) || 8))
    next.actionCheckpoints = next.actionCheckpoints === true
    next.interruptibleWaits = next.interruptibleWaits === true
    next.nativeTakeover = next.nativeTakeover === true
    next.checkpointStopStream = next.checkpointStopStream === true
    next.checkpointFastProbe = next.checkpointFastProbe === true
    next.checkpointMaxWaitMs = Math.max(120, Math.min(2500, Number(next.checkpointMaxWaitMs) || 650))
    next.verifyCompletionEvidence = next.verifyCompletionEvidence === true
    next.prewarmOnLoad = next.prewarmOnLoad !== false
    next.prewarmTimeoutMs = Math.max(500, Math.min(30000, Number(next.prewarmTimeoutMs) || 10000))
    next.maxTokens = Math.max(80, Math.min(800, Number(next.maxTokens) || 260))
    next.mousePreemptPx = Math.max(40, Math.min(400, Number(next.mousePreemptPx) || 150))
    next.maxStaleMs = Math.max(800, Math.min(10000, Number(next.maxStaleMs) || 2200))
    next.voiceVadThreshold = Math.max(0.005, Math.min(0.2, Number(next.voiceVadThreshold) || 0.022))
    next.voiceTtsEnabled = next.voiceTtsEnabled !== false
    next.voiceFastStop = next.voiceFastStop === true
    next.voiceMicroTurn = next.voiceMicroTurn === true
    next.voiceInputHold = next.voiceInputHold === true
    next.voiceOnsetHold = next.voiceOnsetHold === true
    next.voiceEarlyGuard = next.voiceEarlyGuard === true
    next.voiceDragBrake = next.voiceDragBrake === true
    next.voiceDragBrakeRetry = next.voiceDragBrakeRetry === true
    next.voiceDragConfirm = next.voiceDragConfirm === true
    next.voiceCandidatePreview = next.voiceCandidatePreview === true
    next.voiceSplitOnset = next.voiceSplitOnset === true
    next.voiceFastDirection = next.voiceFastDirection === true
    next.voiceTurnPrefetch = next.voiceTurnPrefetch === true
    next.dexterMaxTicks = Math.max(5, Math.min(120, Number(next.dexterMaxTicks) || 40))
    next.visualHistoryFrames = 1
    next.disableThinking = true
    next.safetyBrake = Boolean(next.safetyBrake)
    next.includeUia = Boolean(next.includeUia)
    next.showOverlayHud = next.showOverlayHud !== false
    next.dexterEnabled = Boolean(next.dexterEnabled)
    if (Object.keys(next).some(key => next[key] !== this.config[key])) {
      this._voiceModeEpoch++
      this._sessionCtx?.voiceCandidate?.release()
      this._clearVoiceFrames()
    }
    if (next.provider !== this.config.provider || next.model !== this.config.model) this._resolvedRoute = null
    this.config = next
    this._emitEvent('config', this.getConfig())
    return this.getConfig()
  }

  _ensureDexter(cfg = this.config) {
    const wsUrl = String(cfg.dexterWsUrl || 'ws://127.0.0.1:8765/ws').trim()
    const apiKey = String(cfg.dexterApiKey || '').trim()
    if (!this.dexter) {
      this.dexter = new DexterMotorClient({ wsUrl, apiKey, log: this.log })
    } else if (this.dexter.wsUrl !== wsUrl || this.dexter.apiKey !== apiKey) {
      this.dexter.close?.()
      this.dexter = new DexterMotorClient({ wsUrl, apiKey, log: this.log })
    }
    return this.dexter
  }

  async getDexterStatus() {
    const cfg = this.config
    if (!cfg.dexterWsUrl) return { ok: false, enabled: false, error: '未配置 dexterWsUrl' }
    const client = this._ensureDexter(cfg)
    const st = await client.healthCheck()
    return { ...st, enabled: Boolean(cfg.dexterEnabled) }
  }

  _correctionFeedback() {
    const c = this.state.voiceCorrection
    if (!c || this.state.status !== 'running') return ''
    if (c.frameMs == null) return '已收到改口，等待新画面'
    if (c.actionMs == null) return '已更新画面，正在按新指令处理'
    return c.step === this.state.step ? `改口后首个动作已返回 · ${c.actionMs} ms` : ''
  }

  _voiceProgress() {
    const session = this._sessionCtx
    if (!session || this.state.status !== 'running' || this.state.pendingApproval) return null
    if (session.nativeCancel || (session.voiceHold && session.nativeDisarming)) {
      return { phase: 'pausing', badge: '暂停中', title: '正在暂停操作', detail: '正在撤销排队的操作并确认按键和鼠标按钮已释放' }
    }
    if (session.voiceHold) {
      return session.voiceHold.recordings
        ? { phase: 'recording', badge: '听你说', title: '已暂停新动作', detail: '等待完整语音，已发出的操作可能仍在执行' }
        : { phase: 'recognizing', badge: '识别中', title: '已暂停新动作', detail: '正在识别语音并确认指令' }
    }
    if (session.voiceCandidate?.dragBrake) {
      return { phase: 'drag', badge: '已松手', title: '已中断拖拽', detail: '物件可能已放下，正在等待语音指令' }
    }
    if (session.voiceGeneration !== session.observedVoiceGeneration) {
      return { phase: 'refreshing', badge: '看画面', title: '等待新画面', detail: '重新查看屏幕后再决定下一步' }
    }
    return null
  }

  getSnapshot() {
    const elapsedMs = this.state.startedAt
      ? (this.state.endedAt || Date.now()) - this.state.startedAt
      : 0
    // /status, action responses and both event streams can arrive out of order.
    this._snapshotSeq = Math.max(this._snapshotSeq + 1, Date.now() * 1000)
    const voiceOnsetScope = this.voiceOnsetScope()
    const voiceDirectionScope = this.voiceDirectionScope()
    return {
      ...this.state,
      snapshotSeq: this._snapshotSeq,
      voiceProgress: this._voiceProgress(),
      voiceInputPending: this.state.status === 'running' && !!(this._sessionCtx?.voiceHold ||
        this._sessionCtx?.nativeCancel || this._sessionCtx?.voiceCandidate?.dragBrake),
      voiceOnsetScope,
      voicePressEnabled: !!voiceOnsetScope,
      voicePressTurn: voiceOnsetScope && !this._sessionCtx?.nativeCancel && !this._sessionCtx?.nativeDisarming
        ? (this._sessionCtx?.voiceHold?.pressTurns?.values().next().value || '') : '',
      voiceDirectionScope,
      voiceDragReview: this.state.status === 'paused_takeover' && this._sessionCtx?.dragReview === true,
      voiceCandidateVersion: 2,
      voiceCandidatePreviewEnabled: this.voiceCandidatePreviewEnabled(),
      voiceSplitOnsetEnabled: this.voiceSplitOnsetEnabled(),
      correctionFeedback: this._correctionFeedback(),
      elapsedMs,
      config: this.getConfig(),
      history: this.history.slice(-80),
    }
  }

  _emitEvent(type, data) {
    const ev = { type, ts: Date.now(), data }
    this.emit('event', ev)
    if (type === 'state') {
      const st = this.state.status
      if (st === 'completed' || st === 'failed' || st === 'stopped' || st === 'preempted') {
        if (this._nativePetShown) {
          this._petHoldUntil = Date.now() + 6500
          clearTimeout(this._petHoldTimer)
          this._petHoldTimer = setTimeout(() => this._syncDesktopPet(), 6600)
          this._petHoldTimer.unref?.()
        }
      }
      this._syncDesktopPet()
    }
  }

  _pushLog(entry) {
    const item = { ts: Date.now(), ...entry }
    this.history.push(item)
    if (this.history.length > 120) this.history.splice(0, this.history.length - 120)
    this._emitEvent('log', item)
  }

  _handlePreempt(ev) {
    // The daemon can flush a takeover before its arm response reaches us.
    // Match those messages only after we know which guard was installed.
    if (ev?.guardId != null && this._armingEvents) {
      this._armingEvents.push(ev)
      return
    }
    if (ev?.guardId != null && ev.guardId !== this._activeGuardId) return
    // The first modifier in a stop chord can already have paused the task.
    // A late escalation must never stop a newer task or a resumed run.
    if (ev?.upgrade === true) {
      if (ev.guardId !== this._activeGuardId || ev.reason !== 'hotkey_abort' || this.state.status !== 'paused_takeover' ||
          this.state.preemptReason !== 'physical_keyboard_takeover') return
    } else if (this.state.status !== 'running' && this.state.status !== 'awaiting_approval') return
    // The Mac bridge reports two pointer event names for the same takeover.
    const rawReason = ev?.reason || 'user_preempt'
    const reason = rawReason === 'mouse_click' || rawReason === 'mouse_move'
      ? 'physical_mouse_takeover'
      : rawReason
    this.state.preemptReason = reason
    if (reason === 'voice_barge_in' || reason === 'voice_input_failed') this._cancelNativeInputs(this._sessionCtx)
    this._prefetched = null

    if (this._approvalResolver) {
      const r = this._approvalResolver
      this._approvalResolver = null
      this.state.pendingApproval = null
      r('abort')
    }

    const isTakeover = canResumeAfterPreempt(reason)
    if (isTakeover) {
      // Aborting the controller clears the recording and candidate. Keep
      // the drop warning until an explicit resume or a new instruction.
      const dragBrake = this._sessionCtx?.voiceHold?.dragBrake ?? this._sessionCtx?.voiceCandidate?.dragBrake
      if (dragBrake) this._sessionCtx.pausedDragBrake = dragBrake
      this.state.status = 'paused_takeover'
      this.state.summary = reason === 'voice_barge_in'
        ? dragBrake
          ? '🎤 已暂停。拖拽物件可能已在途中放下，请明确下达下一步指令或核对画面。'
          : '🎤 检测到开口插话，已暂停后续操作，正在听取新指令...'
        : reason === 'voice_input_failed'
        ? dragBrake
          ? '未能确认语音指令，已暂停。拖拽物件可能已在途中放下，请核对位置后再继续。'
          : '未能确认语音指令，已暂停。请核对画面后重新下达指令或点击「继续」。'
        : '检测到人工接管，已暂停后续操作（调整好画面后可点击「继续」或「终止」）'
      // Candidate expiry, failed uploads and physical takeover can all
      // bypass the recognition callback. Bind review to the brake itself.
      if (dragBrake?.review) {
        const session = this._sessionCtx
        session.dragReview = true
        session.unclearDirection = dragBrake.target
        session.directionReady = false
        session.liveVoiceQueue = []
        session.correctionStarted = null
        this.state.voiceCorrection = null
        this.state.summary = DRAG_REVIEW_HINT
      }
    } else {
      this.state.status = 'preempted'
      this.state.summary = `已由人工急停 (${reason})`
      this.state.endedAt = Date.now()
      this._sessionCtx = null
    }

    try { this._abortController?.abort(new Error(`preempt:${reason}`)) } catch { /* ignore */ }
    this._pushLog({ kind: isTakeover ? 'takeover_pause' : 'preempt', reason })
    this._emitEvent('state', this.getSnapshot())
  }

  _clearVoiceFrames() {
    this._voiceTail?.discard()
    this._pendingVoiceTurn?.discard()
    this._warmupController?.abort()
    this._warmupController = null
    this._warmupPromise = null
    this._warmupFrame = null
    if (this._prefetched?.warmup) this._prefetched = null
  }

  async _releaseNative(operation = 'disarmGuard') {
    const session = this._sessionCtx
    if (operation === 'disarmGuard' && session?.nativeArmed) {
      // Keep the guard id for a late physical hotkey escalation. The bridge
      // no longer accepts cancellation once disarm has been sent.
      session.nativeArmed = false
      session.nativeDisarming = true
    }
    try {
      const result = await this.native[operation]()
      // Some legacy adapters return void on success.
      if (result === undefined || result === true || (result?.ok === true &&
          result.released !== false && !(operation === 'disarmGuard' && result.armed === true))) {
        if (operation === 'disarmGuard' && session?.nativeDisarming) {
          session.nativeDisarming = false
          if (session === this._sessionCtx && session.voiceHold) this._emitEvent('state', this.getSnapshot())
        }
        return true
      }
    } catch { /* A transport failure leaves release unconfirmed. */ }
    return false
  }

  _warnRelease(operation) {
    const warning = operation === 'input_ime_restore_unconfirmed'
      ? '输入法恢复尚未确认，请检查输入法和已输入内容后再手动继续'
      : operation === 'input_clipboard_restore'
      ? '剪贴板恢复尚未确认，请检查剪贴板和已输入内容后再手动继续'
      : '无法确认按键和鼠标按钮已释放，请检查输入状态'
    this.state.inputReleaseWarning = warning
    if (!this.state.summary?.includes(warning)) {
      this.state.summary = [this.state.summary, warning].filter(Boolean).join('。')
    }
    this._pushLog({ kind: 'input_release_failed', operation })
  }

  async stop(reason = 'manual_stop') {
    this._voiceTargetEpoch++
    this._clearVoiceFrames()
    if (
      this.state.status !== 'running' &&
      this.state.status !== 'awaiting_approval' &&
      this.state.status !== 'paused_takeover'
    ) {
      return { ok: true, status: this.state.status }
    }
    this.state.status = 'stopped'
    this.state.summary = `已手动停止 (${reason})`
    this.state.endedAt = Date.now()
    const cancelled = this._cancelNativeInputs(this._sessionCtx)
    this._sessionCtx = null
    this._prefetched = null
    if (this._approvalResolver) {
      const r = this._approvalResolver
      this._approvalResolver = null
      this.state.pendingApproval = null
      r('abort')
    }
    try { this._abortController?.abort(new Error(reason)) } catch { /* ignore */ }
    const controller = this._abortController
    const released = await this._releaseNative() && (!cancelled || await cancelled)
    if (controller === this._abortController) {
      if (!released) this._warnRelease('stop')
      this._pushLog({ kind: 'stop', reason })
      this._emitEvent('state', this.getSnapshot())
    }
    return { ok: released, status: 'stopped', ...(!released && { error: 'input_release_failed' }) }
  }

  resolveApproval(decision) {
    if (!this._approvalResolver) {
      return { ok: false, error: '当前没有待审批的高危动作' }
    }
    const d = ['approve', 'skip', 'abort'].includes(decision) ? decision : 'abort'
    const resolver = this._approvalResolver
    this._approvalResolver = null
    this.state.pendingApproval = null
    resolver(d)
    return { ok: true, decision: d }
  }

  async observe() {
    return this.native.capture({
      maxWidth: this.config.maxWidth,
      quality: this.config.jpegQuality,
      includeUia: this.config.includeUia,
      includeGrid: Boolean(this.config.includeGrid),
      includeSom: this.config.includeSom !== false,
      uiaMaxNodes: this.config.uiaMaxNodes,
      uiaBudgetMs: this.config.uiaBudgetMs,
    })
  }

  async benchmark(frames = 5) {
    const results = []
    for (let i = 0; i < frames; i++) {
      const t0 = performance.now()
      const cap = await this.observe()
      const roundtripMs = +(performance.now() - t0).toFixed(1)
      results.push({
        frame: i + 1,
        roundtripMs,
        captureEncodeMs: cap?.timingMs?.captureEncode ?? 0,
        uiaMs: cap?.timingMs?.uia ?? 0,
        bytes: cap?.bytes ?? 0,
        elements: cap?.elements?.length ?? 0,
        resolution: `${cap?.width ?? 0}x${cap?.height ?? 0}`,
      })
    }
    const steady = results.slice(1)
    const avgMs = steady.length
      ? +(steady.reduce((s, r) => s + r.roundtripMs, 0) / steady.length).toFixed(1)
      : results[0]?.roundtripMs ?? 0
    return { ok: true, frames: results, steadyAvgMs: avgMs }
  }

  async start(goal, overrides = {}, privateOptions = {}) {
    const { voicePrefetch = null } = privateOptions
    this._resolvedRoute = null
    const trimmed = String(goal || '').trim()
    if (!trimmed) throw new Error('请提供桌面操作目标指令')
    if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
      throw new Error('已有 Skydive 任务正在运行，请先停止或等待完成')
    }

    const runCfg = { ...this.config, ...overrides, disableThinking: true }
    const runId = `sd-${randomUUID().slice(0, 8)}`
    this._activeGuardId = null
    this._armingEvents = null
    this._abortController = new AbortController()
    this._pendingClarification = null
    // 复用开口说话期间 Speculative Warmup 预采并预上传好的首帧（1.5s 内有效，首步采屏+传图 0ms！）
    this._voiceTargetEpoch++
    const takeVoiceFrame = voicePrefetch?.accept() || null
    this._voiceTail?.discard()
    this._pendingVoiceTurn?.discard()
    if (!voicePrefetch && this._warmupFrame && (Date.now() - this._warmupFrame.ts) < 1500 && !this._warmupFrame.cap?.hasZoom) {
      this._prefetched = { ...this._warmupFrame, maxAgeMs: 1500, warmup: true }
    } else {
      this._prefetched = null
    }
    this._warmupFrame = null

    const recentContext = (this._recentCompleted && (Date.now() - this._recentCompleted.endedAt) <= 45000)
      ? { ...this._recentCompleted }
      : null

    this.state = {
      status: 'running',
      runId,
      goal: trimmed,
      plan: [],
      planIdx: 0,
      step: 0,
      startedAt: Date.now(),
      endedAt: 0,
      summary: '',
      preemptReason: '',
      pendingApproval: null,
      notes: '',
      taskNotes: [],
      lastPetReply: this.state.lastPetReply || '',
      totalActions: 0,
      lastMetrics: null,
      route: null,
    }
    this.history = []

    this._sessionCtx = {
      runId,
      goal: trimmed,
      plan: [],
      planIdx: 0,
      planInitialized: false,
      planPromise: null,
      liveVoiceQueue: [],
      latestAcceptedSteer: null,
      voiceGeneration: 0,
      observedVoiceGeneration: 0,
      voiceHold: null,
      voiceCandidate: null,
      lastCandidateAt: 0,
      lastCandidateScope: '',
      // Aborts async target refinement when a voice correction arrives. Native
      // input that has already entered native.act is intentionally drained.
      voiceCorrectionController: null,
      recentContext,
      goalSource: overrides._goalSource || '',
      rawVoiceText: overrides._rawVoiceText || '',
      pendingWavBase64: overrides._initialWavBase64 || '',
      cursorTrail: [],
      cfg: runCfg,
      trajectory: [],
      nextStep: 1,
      checkpointObservation: '',
      lastActionSummary: 'none (initial frame)',
      lastActionDoneTs: 0,
      nackNotice: '',
    }

    this._pushLog({ kind: 'start', goal: trimmed, disableThinking: true })
    this._emitEvent('state', this.getSnapshot())

    this._runPromise = this._executeLoop(this._sessionCtx, this._abortController.signal, takeVoiceFrame)
    return { ok: true, runId, promise: this._runPromise }
  }

  async voiceBargeIn() {
    if (this.state.status !== 'running') {
      return { ok: true, bargedIn: false, status: this.state.status }
    }
    const controller = this._abortController
    this._handlePreempt({ reason: 'voice_barge_in', ts: Date.now() })
    const session = this._sessionCtx
    const cancelled = session?.nativeCancel
    const release = this._releaseNative('releaseInputs')
    if (session) session.voiceRelease = release
    const released = await release && (!cancelled || await cancelled) && !this.state.inputReleaseWarning
    if (!released && controller === this._abortController && !this.state.inputReleaseWarning) {
      this._warnRelease('voice_barge_in')
      this._emitEvent('state', this.getSnapshot())
    }
    return { ok: released, bargedIn: true, status: this.state.status, ...(!released && { error: 'input_release_failed' }) }
  }

  /**
   * 开口 140ms 触发的后台预采屏 + 预上传图片（Speculative Frame Warmup）：
   * 用户说完短停顿（280ms）+ 本地 STT（~50ms）出字瞬间，首帧已经预热完毕，0ms 直奔推理。
   */
  async warmupSpeculativeFrame() {
    if (this.voiceTurnPrefetchEnabled()) {
      return { ok: true, warmed: false, reason: 'voice_turn_prefetch' }
    }
    if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
      return { ok: true, warmed: false, reason: 'busy' }
    }
    if (this._warmupFrame && (Date.now() - this._warmupFrame.ts) < 600) {
      return { ok: true, warmed: true, reused: true }
    }
    if (this._warmupPromise) {
      return { ok: true, warmed: true, inflight: true }
    }
    const t0 = performance.now()
    const ac = new AbortController()
    this._warmupController = ac
    const p = this._prefetchFrame(this.config, ac.signal, { includeZoom: false })
      .then((res) => {
        if (ac.signal.aborted || this._warmupController !== ac) return null
        if (res && this.state.status !== 'running') {
          this._warmupFrame = res
        } else if (res && this.state.status === 'running' && !this._prefetched) {
          this._prefetched = { ...res, maxAgeMs: 1500, warmup: true }
        }
        return res
      })
      .catch(() => null)
      .finally(() => {
        if (this._warmupPromise === p) {
          this._warmupPromise = null
          this._warmupController = null
        }
      })
    this._warmupPromise = p
    const res = await p
    return { ok: true, warmed: Boolean(res), ms: +(performance.now() - t0).toFixed(1) }
  }

  /**
   * 外部 Omni 模型原生音频直传入口（Qwen3-Omni / vLLM-Omni 零 ASR 往返）：
   * 直接将 16kHz WAV Base64 注入下一帧视觉请求（modalities=['text']）
   */
  async handleOmniAudioWav(wavBytes) {
    const wavBase64 = Buffer.from(wavBytes).toString('base64')
    if (this.state.status === 'running') {
      const interrupted = await this.voiceBargeIn()
      if (!interrupted.ok) return interrupted
    }
    if (this._runPromise) {
      await Promise.race([this._runPromise.catch(() => {}), new Promise((r) => setTimeout(r, 300))])
    }
    if (this.state.status === 'paused_takeover' && this._sessionCtx) {
      const out = await this.resume('User audio attached: listen to the spoken instruction directly and follow it immediately.', { voice: true, wavBase64 })
      if (!out.ok) return out
      return { ok: true, intent: 'omni_audio_steer', runId: out.runId, snapshot: this.getSnapshot() }
    }
    const out = await this.start('(语音指令已附带在原生音频中，请直接聆听并执行)', { _initialWavBase64: wavBase64 })
    return { ok: true, intent: 'omni_audio_start', runId: out.runId, snapshot: this.getSnapshot() }
  }

  recordSpokenReply(text, { updateLastPetReply = true, ts = Date.now() } = {}) {
    const clean = String(text || '').trim()
    if (!clean) return
    if (updateLastPetReply) this.state.lastPetReply = clean
    const cutoff = ts - 15000
    this._recentSpokenReplies = this._recentSpokenReplies
      .filter((r) => r && r.ts >= cutoff)
      .slice(-11)
    this._recentSpokenReplies.push({ text: clean, ts })
  }

  captureVoiceTarget(spokenAt) {
    // Short-lived HTTP turn records must never retain a session or a controller.
    return { order: ++this._voiceArrivalSeq, spokenAt: spokenAt ?? (this.voiceOnsetScope() ? Date.now() : null),
      epoch: this._voiceTargetEpoch, mode: this._voiceModeEpoch, status: this.state.status,
      approval: this._voiceApprovalEpoch, pending: this.state.pendingApproval?.id }
  }

  matchesVoiceTarget(target) {
    return this.matchesVoiceSession(target) && target.mode === this._voiceModeEpoch
  }

  _cancelNativeInputs(session) {
    const guardId = this._activeGuardId
    if (!session || session !== this._sessionCtx || this.platform !== 'win32' ||
        session.cfg.nativeTakeover !== true || !Number.isSafeInteger(guardId) || guardId <= 0 ||
        typeof this.native.cancelInputs !== 'function') return
    if (session.nativeCancel) return session.nativeCancel
    if (!session.nativeArmed) return
    // The onset and its transcript share a closed action queue. Only reuse
    // the ack while that same hold is active. A later drag can reuse this guard.
    // A drag brake and the recording that takes over its queue share one
    // cancellation, including when the acknowledgement races the onset.
    const hold = session.voiceHold?.dragBrake ?? session.voiceHold ?? session.voiceCandidate?.dragBrake
    if (hold?.cancelledGuardId === guardId) return Promise.resolve(true)
    // Keep this separate from concurrent recognition counts. A WAV can
    // finish before the daemon has retired the old action and released keys.
    const controller = this._abortController
    const { promise, resolve } = Promise.withResolvers()
    session.nativeCancel = promise
    const finish = result => {
      if (session.nativeCancel !== promise) return
      clearTimeout(timer)
      const released = result?.ok === true && result.released === true
      if (released && hold) hold.cancelledGuardId = guardId
      const current = session === this._sessionCtx && controller === this._abortController &&
        guardId === this._activeGuardId
      if (current && !released) {
        if (!controller.signal.aborted) this._handlePreempt({ reason: 'voice_input_failed' })
        this._warnRelease('cancel_inputs')
      }
      session.nativeCancel = null
      resolve(released)
      if (current) this._emitEvent('state', this.getSnapshot())
    }
    const timer = setTimeout(finish, 2500)
    try {
      Promise.resolve(this.native.cancelInputs(guardId)).then(finish, () => finish())
    } catch {
      queueMicrotask(finish)
    }
    return promise
  }

  _invalidateVoiceTurn(session, keepCandidate = false) {
    session.voiceGeneration++
    this._cancelNativeInputs(session)
    if (!keepCandidate) session.voiceCandidate?.release(undefined, true)
    session.forceFreshCapture = true
    session.voiceCorrectionController?.abort()
    session.requestVoiceMicroTurn?.()
  }

  voiceOnsetScope() {
    const cfg = this._sessionCtx?.cfg
    if (this.state.status !== 'running' || this.state.pendingApproval || this._abortController?.signal.aborted ||
        ![cfg, this.config].every(c => c?.voiceOnsetHold === true && c.voiceInputHold === true && c.voiceMicroTurn === true) ||
        (this.config.mode === 'external' && this.config.externalOmniAudio && this.config.externalBaseUrl)) return ''
    // Resume keeps the run id. Delayed onset/WAV pairs must also match the
    // current run epoch, approval boundary and configuration.
    return [this.state.runId, this._voiceTargetEpoch, this._voiceApprovalEpoch, this._voiceModeEpoch].join('_')
  }

  voiceSplitOnsetEnabled() {
    return [this._sessionCtx?.cfg, this.config].every(c =>
      c?.voiceEarlyGuard === true && c.voiceSplitOnset === true) && !!this.voiceOnsetScope()
  }

  // A direction is a new instruction from a person, never inferred from
  // the failed transcript. Only offer it after the old guard is released.
  voiceDirectionScope() {
    const session = this._sessionCtx
    const target = session?.unclearDirection
    if (!target || !session.directionReady || session.nativeCancel || this.state.status !== 'paused_takeover' ||
        this.state.inputReleaseWarning || this.state.pendingApproval ||
        (session.cfg.maxSteps && session.nextStep > session.cfg.maxSteps)) return ''
    const pausedTarget = { ...target, status: 'paused_takeover' }
    if (session.dragReview) {
      // Once locked, manual drag review remains available across voice settings changes.
      if (!this.matchesVoiceSession(pausedTarget)) return ''
    } else if (this.state.preemptReason !== 'voice_input_failed' || !this.matchesVoiceTarget(pausedTarget) ||
        !session.cfg.voiceFastDirection || !this.config.voiceFastDirection) return ''
    return [session.runId, target.epoch, target.approval, target.mode, target.order].join('_')
  }

  _reviewDragEnabled(session) {
    return [session.cfg, this.config].every(c => c.voiceDragConfirm === true && c.voiceFastDirection === true &&
      c.voiceOnsetHold === true && c.nativeTakeover === true)
  }

  voiceCandidatePreviewEnabled() {
    // Do not interrupt a Dexter drag on weaker evidence.
    return [this._sessionCtx?.cfg, this.config].every(c =>
      c?.voiceCandidatePreview === true && c.voiceEarlyGuard === true && !c.dexterEnabled) &&
      !!this.voiceOnsetScope()
  }

  // Usually candidates delay only unsent actions. A separately opted-in
  // Windows drag can be interrupted, but must never be silently replayed.
  deferVoiceCandidate(scope, issuedAt, id = '', profile = '', brakeEligible = false) {
    const session = this._sessionCtx
    const signal = this._abortController?.signal
    const now = Date.now()
    // Only correlated candidates may opt into the longer window. The
    // client never supplies a duration. All deadlines start at issuance.
    const tonal = profile === 'tonal' && !!id
    const preview = profile === 'preview'
    const pending = session?.voiceCandidate
    const timeout = preview ? 100 : tonal ? 420 : 200
    if (!scope || scope !== this.voiceOnsetScope() || !signal || signal.aborted ||
        this.config.voiceEarlyGuard !== true || session?.cfg.voiceEarlyGuard !== true ||
        session.voiceHold || !Number.isSafeInteger(issuedAt) ||
        issuedAt > now || now - issuedAt >= timeout || !/^[a-zA-Z0-9-]{0,64}$/.test(id) ||
        (scope === session.lastCandidateScope && issuedAt - session.lastCandidateAt < 300)) return false
    // Multiple frames may share a callback timestamp. Older requests must
    // never shorten an active preview or consume its successor's cooldown.
    if (pending && (!pending.preview || preview || issuedAt < pending.issuedAt)) return false
    if (preview && (!id || !this.voiceCandidatePreviewEnabled() ||
        (scope === session.lastPreviewScope && issuedAt - session.lastPreviewAt < 300))) return false
    const dragBrake = brakeEligible === true && id && (!profile || tonal) &&
      session.nativeDrag && issuedAt >= session.nativeDrag.started &&
      this.platform === 'win32' && session.nativeArmed && this._activeGuardId > 0 &&
      typeof this.native.cancelInputs === 'function' && !session.nativeCancel &&
      [session.cfg, this.config].every(c => c.nativeTakeover === true && c.voiceDragBrake === true)
      ? { target: this.captureVoiceTarget(issuedAt), review: this._reviewDragEnabled(session) } : null
    const { promise, resolve } = Promise.withResolvers()
    const release = (successor, confirmed = false) => {
      if (session.voiceCandidate?.promise !== promise) return
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (dragBrake && !confirmed && !signal.aborted && session === this._sessionCtx) {
        this._handlePreempt({ reason: 'voice_input_failed' })
      }
      session.voiceCandidate = null
      resolve(successor)
    }
    const onAbort = () => release()
    let timer = setTimeout(release, timeout - (now - issuedAt))
    let extended = false
    const adjust = event => {
      const age = Date.now() - issuedAt
      if (preview || extended || age < 0 || age >= timeout) return false
      if (event === 'end' && age >= (tonal ? 260 : 180)) {
        release()
      } else if (event === 'resume') {
        // Keep existing waiters on the same promise. Duplicates cannot
        // renew the timer and the deadline is based on the original signal.
        extended = true
        clearTimeout(timer)
        // Keep the action held until 460 ms after the original candidate.
        // This never increases the client recording buffer.
        timer = setTimeout(release, (tonal ? 460 : 340) - age)
      } else return false
      return true
    }
    if (preview) {
      session.lastPreviewAt = issuedAt
      session.lastPreviewScope = scope
    } else {
      // A current candidate outranks a preview, even when it comes
      // from another microphone. Chain waiters without an input gap.
      pending?.release(promise)
      session.lastCandidateAt = issuedAt
      session.lastCandidateScope = scope
    }
    session.voiceCandidate = { promise, release, scope, issuedAt, id, adjust, preview, dragBrake }
    signal.addEventListener('abort', onAbort, { once: true })
    if (dragBrake) {
      session.recoveryNotice = DRAG_INTERRUPTED
      this._invalidateVoiceTurn(session, true)
      this._pushLog({ kind: 'voice_drag_brake', step: this.state.step })
      this._emitEvent('state', this.getSnapshot())
    }
    return true
  }

  adjustVoiceCandidate(scope, issuedAt, event, id) {
    const session = this._sessionCtx
    const pending = session?.voiceCandidate
    // Clients without correlation IDs keep the fixed timeout.
    if (!pending || !id || pending.id !== id || session.voiceHold || pending.scope !== scope || pending.issuedAt !== issuedAt ||
        scope !== this.voiceOnsetScope()) return false
    return pending.adjust(event)
  }

  beginVoiceInputHold(target, timeoutMs = 8000, awaitingUpload = false, pressTurn = '') {
    const session = this._sessionCtx
    const signal = this._abortController?.signal
    if (!signal || signal.aborted || this.state.status !== 'running' || this.state.pendingApproval ||
        !this.matchesVoiceTarget(target) || session?.cfg.voiceMicroTurn !== true || session.cfg.voiceInputHold !== true ||
        this.config.voiceMicroTurn !== true || this.config.voiceInputHold !== true) return null

    // Upload order is not intent order. All outstanding recognitions share
    // one barrier, but only a confirmed steer advances latestAcceptedSteer.
    // Capture in-flight drag ownership now. The native acknowledgement can
    // precede transcription by seconds, at which point nativeDrag is gone.
    const dragBrake = session.voiceCandidate?.dragBrake ?? (session.nativeDrag && this.platform === 'win32' &&
      session.nativeArmed && this._activeGuardId > 0 && typeof this.native.cancelInputs === 'function' &&
      this._reviewDragEnabled(session) ? { target, review: true } : null)
    const hold = session.voiceHold ??= {
      dragBrake,
      ...Promise.withResolvers(), count: 0, recordings: 0, retarget: null, unclearJoin: null, changed: Promise.withResolvers(),
      notify() {
        this.changed.resolve()
        this.changed = Promise.withResolvers()
      },
    }
    if (hold.dragBrake?.review) session.recoveryNotice = DRAG_INTERRUPTED
    hold.count++
    if (awaitingUpload) hold.recordings++
    if (pressTurn && awaitingUpload) (hold.pressTurns ??= new Set()).add(pressTurn)
    // A failed press cannot cancel a concurrent stop. Retire only its own
    // recognition and keep the shared barrier closed until all turns settle.
    const pressController = pressTurn ? new AbortController() : null
    const requestSignal = pressController ? AbortSignal.any([signal, pressController.signal]) : signal
    let finished = false
    // Let every outstanding stop finish. An unclear joined recording must
    // not cancel a parallel recognition or override a newer correction.
    const markUnclearJoin = text => {
      if (finished || signal.aborted || this._sessionCtx !== session || (!pressTurn && !this.voiceSplitOnsetEnabled())) return
      if (earlierVoice(target, hold.unclearJoin)) return
      // Always pause on an unclear join, including silence. Only the latest
      // recording may offer manual controls. Never infer a choice from it.
      hold.unclearJoin = target
      hold.offerDirection = /^(?:再?改到|摆到|改造|换到|移到|向|往)?[上下左右]边[。.!！]?$/u.test(String(text || '').trim())
    }
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      hold.notify()
      if (awaitingUpload) {
        hold.recordings--
        hold.pressTurns?.delete(pressTurn)
      }
      if (--hold.count === 0) {
        // An ignored transcript or echo is not permission to continue after
        // a possible drop. Allow a newer accepted correction to take over.
        const unclear = hold.unclearJoin && !earlierVoice(hold.unclearJoin, session.latestAcceptedSteer)
        if ((unclear || (hold.dragBrake && !hold.dragBrake.corrected)) &&
            !signal.aborted && this._sessionCtx === session && this._abortController?.signal === signal) {
          // Resuming confirms the displayed goal, not a superseded hint
          // that was queued while the joined utterance was still in flight.
          session.liveVoiceQueue = []
          session.correctionStarted = null
          this.state.voiceCorrection = null
          session.unclearDirection = unclear && hold.offerDirection ? hold.unclearJoin : null
          session.directionReady = false
          this._handlePreempt({ reason: 'voice_input_failed' })
        }
        if (session.voiceHold === hold) session.voiceHold = null
        hold.resolve()
        if (!signal.aborted) this._emitEvent('state', this.getSnapshot())
      } else if (awaitingUpload && (!hold.recordings || pressTurn) && !signal.aborted) {
        this._emitEvent('state', this.getSnapshot())
      }
    }
    const fail = () => {
      if (!finished && this._sessionCtx === session && this._abortController?.signal === signal) {
        if (pressController) {
          markUnclearJoin('')
          pressController.abort()
        } else this._handlePreempt({ reason: 'voice_input_failed' })
      }
      finish()
    }
    let timer = setTimeout(fail, timeoutMs)
    const beginRecognition = () => {
      if (finished || !awaitingUpload) return false
      awaitingUpload = false
      clearTimeout(timer)
      timer = setTimeout(fail, 8000)
      hold.pressTurns?.delete(pressTurn)
      if (--hold.recordings === 0 || pressTurn) this._emitEvent('state', this.getSnapshot())
      return true
    }
    signal.addEventListener('abort', finish, { once: true })
    this._invalidateVoiceTurn(session)
    this._emitEvent('state', this.getSnapshot())
    return { signal: requestSignal, finish, fail, beginRecognition, markUnclearJoin,
      wait: request => untilCorrection(request, requestSignal) }
  }

  matchesVoiceSession(target) {
    return target.epoch === this._voiceTargetEpoch && target.status === this.state.status &&
      target.approval === this._voiceApprovalEpoch &&
      target.pending === this.state.pendingApproval?.id
  }

  matchesVoiceStopTarget(target) {
    // An exact stop applies to the task across approval prompts. Keep physical
    // takeover, resume, and replacement boundaries intact.
    if (target.status === 'paused_takeover') return this.matchesVoiceSession(target)
    const active = ['running', 'awaiting_approval']
    return target.epoch === this._voiceTargetEpoch &&
      active.includes(target.status) && active.includes(this.state.status)
  }

  voiceTurnPrefetchEnabled() {
    return this.config.voiceTurnPrefetch === true &&
      this.platform === 'win32' &&
      !(this.config.mode === 'external' && this.config.externalOmniAudio && this.config.externalBaseUrl)
  }

  canPrefetchVoiceTurn() {
    return this.voiceTurnPrefetchEnabled() &&
      !['running', 'awaiting_approval', 'paused_takeover'].includes(this.state.status)
  }

  cancelVoiceTail(id) {
    if (this._voiceTail?.id === id) this._voiceTail.discard()
  }

  beginVoiceTurnPrefetch(id = '', tailOnly = false) {
    if (!this.canPrefetchVoiceTurn()) return null
    // A pause is not an utterance. Only a validated upload may supersede ASR.
    if (!tailOnly) this._pendingVoiceTurn?.discard()
    if (id && this._voiceTail?.id === id) {
      const tail = this._voiceTail
      if (!tailOnly) {
        this._voiceTail = null
        this._pendingVoiceTurn = tail
      }
      return tail
    }
    if (tailOnly) this._voiceTail?.discard()
    const config = this.config
    const startedAt = Date.now()
    let ready = null
    let accepted = false
    // An idle utterance owns one local frame. A late capture must never populate a shared cache.
    const turn = {
      id,
      current: () => this._pendingVoiceTurn === turn || this._voiceTail === turn,
      discard: () => {
        if (this._voiceTail === turn) this._voiceTail = null
        if (this._pendingVoiceTurn === turn) this._pendingVoiceTurn = null
        clearTimeout(expiry)
        ready = null
      },
      accept: () => {
        if (this._pendingVoiceTurn !== turn) return null
        this._pendingVoiceTurn = null
        accepted = true
        // The native bridge may queue guard setup behind the capture. Consume
        // once after setup, without adding a separate wait to the run.
        return () => {
          accepted = false
          const frame = ready
          turn.discard()
          return frame
        }
      },
    }
    if (tailOnly) this._voiceTail = turn
    else this._pendingVoiceTurn = turn
    const expiry = setTimeout(() => {
      ready = null
      if (this._voiceTail === turn) turn.discard()
    }, VOICE_FRAME_TTL_MS)
    expiry.unref?.()
    Promise.resolve().then(() => (turn.current() || accepted) && this._captureNextFrame(config, false, false, true))
      .then(cap => {
        if ((!turn.current() && !accepted) || !cap?.ok || !cap.jpegBase64 || cap.hasZoom) return
        const ts = Math.min(startedAt, Number(cap.captureTs) || startedAt)
        if (Date.now() - ts < VOICE_FRAME_TTL_MS) ready = { cap, ts, config }
      })
      .catch(() => {}) // A failed speculative capture never blocks ordinary capture.
    return turn
  }

  async _prepareVoiceFrame(frame, session, signal) {
    const { cap, ts, config } = frame
    let ended = false
    const fresh = () => !ended && !signal.aborted && this._sessionCtx === session && this.config === config &&
      Date.now() >= ts && Date.now() - ts < VOICE_FRAME_TTL_MS
    if (!fresh() || !cap.foreground?.handle || String(cap.foreground.handle) === '0' ||
        !cap.voiceSignature || !cap.width || cap.frameGen == null ||
        cap.foreground.isSecureDesktop || cap.foreground.isElevated) return null
    if (typeof this.native.fastHash !== 'function') return null
    const prepare = async () => {
      const hint = await this.native.fastHash({ voiceWidth: cap.width })
      if (!fresh() || !hint?.ok || !cap.hash || hint.hash !== cap.hash || hint.frameGen !== cap.frameGen) return null
      if (String(hint.foregroundHandle) !== String(cap.foreground.handle) ||
          cap.voiceSignature !== hint.voiceSignature) return null
      const saved = await this._finalizePrefetch(session.cfg, cap)
      return fresh() ? { ...saved, ts, maxAgeMs: VOICE_FRAME_TTL_MS } : null
    }
    let finish
    const expired = new Promise(resolve => { finish = () => resolve(null) })
    const timer = setTimeout(finish, Math.max(0, ts + VOICE_FRAME_TTL_MS - Date.now()))
    signal.addEventListener('abort', finish, { once: true })
    try {
      return await Promise.race([prepare(), expired])
    } catch {
      return null
    } finally {
      ended = true
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
    }
  }

  /**
   * 完整自然语言语音指挥统一入口（零关键字触发）：
   *   - 空闲态：直接以完整自然语音起飞执行；
   *   - 运行/暂停/高危确认态：由关闭思考的 deepseek-flash 语义理解器判断真实意图
   *     （支持自然语言批准并追加后续目标 / 拒发并修改内容 / 自然切换新任务 / 中途纠偏 / 自然叫停）
   */
  async handleVoiceText(rawText, meta = {}) {
    let target = meta.target ?? this.captureVoiceTarget()
    // HTTP captures this before reading the body or awaiting transcription.
    if (target.order == null) target = { ...target, order: ++this._voiceArrivalSeq }
    const targetSession = this._sessionCtx
    const staleVoice = () => ({ ok: true, intent: 'stale_voice', snapshot: this.getSnapshot() })
    const staleTurn = () => !this.matchesVoiceTarget(target) || (meta.voicePrefetch && !meta.voicePrefetch.current())
    if (target.epoch !== this._voiceTargetEpoch) return staleVoice()
    // Layer-B 服务端自回声抑制：仅针对麦克风/ASR 来源，过滤扬声器 TTS 回流（0 LLM 开销，不打断运行/审批）
    const provider = String(meta?.provider || 'text')
    const isMicAudioOrigin = provider !== 'text' && provider !== 'browser-text'
    // A pause inside the first syllable can yield one extra 改. Only a
    // protected, client-marked split upload may use the repaired reading.
    const fastDirection = !meta.skipFastDirection && this.state.status === 'running' && !this.state.pendingApproval &&
      targetSession?.cfg.voiceMicroTurn === true && targetSession.cfg.voiceFastDirection === true &&
      this.config.voiceFastDirection === true && this.config.voiceMicroTurn === true
    const joinedDirection = fastDirection && isMicAudioOrigin && meta.joined === true &&
      meta.voiceHold && targetSession.voiceHold && this.voiceSplitOnsetEnabled() &&
      typeof rawText === 'string' && rawText.trim().startsWith('改改') && exactVoiceDirection(rawText.trim().slice(1))
    if (isMicAudioOrigin && this._recentSpokenReplies.length > 0) {
      const now = Date.now()
      let echo = isSelfEchoTranscript(rawText, this._recentSpokenReplies, now, 10000)
      if (!echo.isEcho && joinedDirection) {
        echo = isSelfEchoTranscript(joinedDirection, this._recentSpokenReplies, now, 10000)
      }
      if (echo.isEcho) {
        const cleanedEcho = String(rawText || '').trim()
        this._pushLog({
          kind: 'voice_self_echo',
          text: cleanedEcho,
          score: echo.score,
          matchedText: echo.matchedText,
          sttMs: meta.sttMs ?? 0,
          provider,
        })
        this._emitEvent('voice', {
          intent: 'self_echo',
          routeMode: 'self_echo_suppressed',
          text: cleanedEcho,
          reply: '',
          echoScore: echo.score,
          sttMs: meta.sttMs ?? 0,
          provider,
        })
        return {
          ok: true,
          intent: 'self_echo',
          routeMode: 'self_echo_suppressed',
          text: cleanedEcho,
          reply: '',
          echoScore: echo.score,
          snapshot: this.getSnapshot(),
        }
      }
    }

    if (this.config.voiceFastStop === true && isExactVoiceStop(rawText)) {
      if (this.matchesVoiceStopTarget(target)) {
        // Stop immediately after final transcription and self-echo filtering.
        // Do not log the raw transcript or synthesize an acknowledgement that
        // could come back through the microphone as another stop.
        const stopped = await this.stop('voice_fast_stop')
        return { ok: stopped.ok, intent: 'stop', routeMode: 'exact_voice_stop', snapshot: this.getSnapshot() }
      }
      return { ok: true, intent: 'ignore', routeMode: 'exact_voice_stop', snapshot: this.getSnapshot() }
    }

    if (staleTurn()) return staleVoice()

    // 防御性自愈：若已无挂起的审批回调，绝不允许引擎停留在僵尸 awaiting_approval 状态
    if (this.state.status === 'awaiting_approval' && !this._approvalResolver) {
      this.state.status = 'stopped'
      this.state.pendingApproval = null
      this._sessionCtx = null
      this._emitEvent('state', this.getSnapshot())
      return staleVoice()
    }

    // 若空闲态预采帧仍在路上，最多等 120ms 拿到当前桌面标签/应用上下文供音近纠错
    if (this.state.status !== 'running' && !this._warmupFrame && this._warmupPromise) {
      await Promise.race([this._warmupPromise.catch(() => {}), new Promise((r) => setTimeout(r, 120))])
    }
    if (staleTurn()) return staleVoice()
    const screenContext = buildScreenContextForVoice(this._warmupFrame?.cap || this._prefetched?.cap || this._lastCap)
    const recentContext = (this._recentCompleted && (Date.now() - this._recentCompleted.endedAt) <= 45000)
      ? `Previous goal "${this._recentCompleted.goal}" finished (${this._recentCompleted.summary})`
      : ''
    const activeClarification = (this._pendingClarification && (Date.now() - this._pendingClarification.ts) <= 60000)
      ? this._pendingClarification
      : null
    if (!activeClarification) this._pendingClarification = null

    // Complete exact corrections synchronously after echo and target checks.
    // Never allow this route to start/resume a task or decide an approval.
    const direction = fastDirection && (joinedDirection || exactVoiceDirection(rawText))
    const interpretation = direction ? {
      intent: 'steer', text: direction, steer: direction, newGoal: '', reply: '',
      routeMode: joinedDirection ? 'joined_voice_direction' : 'exact_voice_direction', interpretMs: 0,
    } : interpretVoiceCommand({
      ctx: this.ctx,
      text: rawText,
      engineStatus: this.state.status,
      currentGoal: this._sessionCtx?.goal || this.state.goal || '',
      notes: this.state.notes || '',
      pendingApproval: this.state.pendingApproval,
      pendingClarification: activeClarification,
      screenContext,
      recentContext,
      config: this.config,
      signal: meta.voiceHold?.signal,
      llmCallImpl: this.voiceInterpretImpl,
    })
    const classified = direction ? interpretation : await (meta.voiceHold?.wait(interpretation) ?? interpretation)

    if (!classified || staleTurn()) return staleVoice()
    const brake = targetSession?.voiceHold?.dragBrake ?? targetSession?.voiceCandidate?.dragBrake ??
      targetSession?.pausedDragBrake
    if (brake && (classified.intent === 'steer' || classified.intent === 'retarget') &&
        earlierVoice(target, brake.target)) return staleVoice()
    if ((meta.voiceHold || brake) && classified.routeMode === 'passthrough_steer') {
      // With input protection a failed classifier cannot authorize continued actions.
      return { ok: false, intent: 'unresolved', error: '语音意图未确认，已暂停' }
    }

    // Neither an exact transcript nor a classifier result can choose the
    // next action after a possible drop. Keep listening for a parallel stop.
    if (brake?.review && !['stop', 'ignore', 'empty', 'unresolved', 'abort_approval'].includes(classified.intent)) {
      return { ok: true, intent: 'confirm_direction', reply: '', snapshot: this.getSnapshot() }
    }

    // A newer retarget waiting for recognitions already supersedes old
    // corrections. Stops and noise bypass the correction ordering check.
    if (classified.intent === 'steer' && (earlierVoice(target, targetSession?.voiceHold?.retarget) ||
        earlierVoice(target, targetSession?.voiceHold?.unclearJoin))) return staleVoice()
    if (classified.intent === 'retarget' && targetSession?.voiceHold) {
      // Retarget pauses and then resumes with a new controller. Never abort
      // an outstanding stop by switching controllers before ASR settles.
      const hold = targetSession.voiceHold
      if (earlierVoice(target, hold.retarget)) return staleVoice()
      hold.retarget = target
      hold.notify()
      while (hold.count > (meta.voiceHold ? 1 : 0)) {
        await hold.changed.promise
        if (staleTurn() || meta.voiceHold?.signal.aborted || hold.retarget !== target) return staleVoice()
      }
      if (earlierVoice(target, hold.unclearJoin)) return staleVoice()
    }
    if ((classified.intent === 'steer' || classified.intent === 'retarget') && targetSession?.cfg.voiceMicroTurn === true &&
        earlierVoice(target, targetSession.latestAcceptedSteer)) return staleVoice()

    if (classified.reply) {
      this.recordSpokenReply(classified.reply)
    }

    this._pushLog({
      kind: 'voice',
      text: classified.text,
      intent: classified.intent,
      routeMode: classified.routeMode || '',
      reply: classified.reply || '',
      sttMs: meta.sttMs ?? 0,
      interpretMs: classified.interpretMs ?? 0,
      provider: meta.provider || 'text',
    })
    this._emitEvent('voice', { ...classified, sttMs: meta.sttMs ?? 0, provider: meta.provider || 'text' })

    if (classified.intent === 'empty' || classified.intent === 'ignore') {
      if (classified.intent === 'ignore' && this._pendingClarification && this.state.status !== 'running') {
        this._pendingClarification = null
      }
      // Ignored audio never adds an instruction. An opt-in input hold still requires a fresh frame.
      if (this.state.status === 'running') {
        return {
          ok: true,
          intent: classified.intent === 'ignore' ? 'soft_ignored' : 'empty',
          text: classified.text,
          reply: '',
          routeMode: classified.routeMode || '',
          snapshot: this.getSnapshot(),
        }
      }
      // 若是被手动/API 触发的 voice_barge_in 暂停且转写为空或杂音，自动静默续跑
      if (this.state.status === 'paused_takeover' && this.state.preemptReason === 'voice_barge_in' &&
          this._sessionCtx && !this._sessionCtx.pausedDragBrake) {
        if (this._runPromise) {
          await Promise.race([this._runPromise.catch(() => {}), new Promise((r) => setTimeout(r, 250))])
        }
        if (staleTurn()) return staleVoice()
        const resumed = await this.resume('', { silent: true })
        if (!resumed.ok) return resumed
        return {
          ok: true,
          intent: classified.intent === 'ignore' ? 'ignore_resumed' : 'empty_resumed',
          text: classified.text,
          reply: classified.reply || '',
          routeMode: classified.routeMode || '',
          snapshot: this.getSnapshot(),
        }
      }
      return {
        ok: true,
        intent: classified.intent,
        text: classified.text,
        reply: classified.reply || '',
        routeMode: classified.routeMode || '',
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'clarify') {
      this._pendingClarification = {
        rawText: classified.text,
        suggestedGoal: classified.newGoal || '',
        question: classified.reply || '刚刚没太听清，能再说一下想做什么吗？',
        ts: Date.now(),
      }
      this.recordSpokenReply(this._pendingClarification.question)
      this._pushLog({
        kind: 'voice_clarify',
        rawText: classified.text,
        suggestedGoal: this._pendingClarification.suggestedGoal,
        question: this._pendingClarification.question,
      })
      this._emitEvent('state', this.getSnapshot())
      this._syncDesktopPet()
      return {
        ok: true,
        intent: 'clarify',
        text: classified.text,
        suggestedGoal: this._pendingClarification.suggestedGoal,
        reply: this._pendingClarification.question,
        routeMode: classified.routeMode || '',
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'unresolved') {
      this._emitEvent('state', this.getSnapshot())
      return {
        ok: false,
        intent: 'unresolved',
        text: classified.text,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'stop') {
      const stopped = await this.stop(`voice_stop:${classified.text}`)
      return {
        ok: stopped.ok,
        intent: 'stop',
        text: classified.text,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'approve') {
      if (this._sessionCtx) {
        if (classified.newGoal) {
          this._voiceTargetEpoch++
          this._sessionCtx.goal = classified.newGoal
          this.state.goal = classified.newGoal
        }
        if (classified.steer) {
          this._sessionCtx.nackNotice = `USER_VOICE_FOLLOWUP: After executing the approved action, user also asked by voice: "${classified.steer}".`
        }
      }
      const r = this.resolveApproval('approve')
      return {
        ok: r.ok,
        intent: 'approve',
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'skip') {
      if (this._sessionCtx) {
        if (classified.newGoal) {
          this._voiceTargetEpoch++
          this._sessionCtx.goal = classified.newGoal
          this.state.goal = classified.newGoal
        }
        const guide = classified.steer || classified.text
        this._sessionCtx.nackNotice = `HUMAN_TAKEOVER_NACK: User rejected the previous pending action via voice and instructed: "${guide}". Do NOT execute the rejected action; follow the user's updated instruction on the current screen.`
      }
      const r = this.resolveApproval('skip')
      return {
        ok: r.ok,
        intent: 'skip',
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'abort_approval') {
      const controller = this._abortController
      const epoch = this._voiceTargetEpoch
      const r = this._approvalResolver ? this.resolveApproval('abort') : { ok: false }
      if (this._runPromise) {
        await Promise.race([this._runPromise.catch(() => {}), new Promise((r2) => setTimeout(r2, 350))])
      }
      if (this._abortController === controller && this._voiceTargetEpoch === epoch &&
          !this._approvalResolver && (this.state.status === 'awaiting_approval' || this.state.status === 'running')) {
        await this.stop(`voice_abort_approval:${classified.text}`)
      }
      return {
        ok: true,
        resolved: r.ok,
        intent: 'abort_approval',
        text: classified.text,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    // 竞态/审批中直接换任务保护：若语音理解返回 retarget/steer 时引擎正处于 awaiting_approval，
    // 绝不放行未批准的高危动作，而是直接跳过它并把新目标写入同一会话立即续跑
    if (this.state.status === 'awaiting_approval' && this._approvalResolver) {
      if (this._sessionCtx) {
        const nextGoal = classified.intent === 'retarget' ? (classified.newGoal || classified.text) : ''
        if (nextGoal) {
          this._voiceTargetEpoch++
          this._sessionCtx.goal = nextGoal
          this.state.goal = nextGoal
          this._sessionCtx.plan = []
          this._sessionCtx.planIdx = 0
          this._sessionCtx.planInitialized = false
          this.state.plan = []
          this.state.planIdx = 0
        }
        const guide = classified.steer || nextGoal || classified.text
        this._sessionCtx.nackNotice = `HUMAN_TAKEOVER_NACK: User bypassed the pending risky action by giving a new voice instruction: "${guide}". Do NOT execute the skipped action; follow the user's updated goal immediately.`
      }
      this.resolveApproval('skip')
      return {
        ok: true,
        intent: classified.intent,
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    // 默认下一拍吸收，实验模式可在本轮尚无动作时提前重启推理。
    if (this.state.status === 'running' && classified.intent === 'steer' && this._sessionCtx) {
      if (this._sessionCtx !== targetSession || staleTurn()) return staleVoice()
      targetSession.latestAcceptedSteer = target
      if (brake) brake.corrected = true
      if (targetSession.cfg.voiceMicroTurn === true) {
        targetSession.correctionStarted = performance.now()
        this.state.voiceCorrection = { frameMs: null, actionMs: null }
      }
      const steerMsg = classified.steer || classified.text
      if (!Array.isArray(this._sessionCtx.liveVoiceQueue)) this._sessionCtx.liveVoiceQueue = []
      this._sessionCtx.liveVoiceQueue.push(steerMsg)
      if (targetSession.cfg.voiceMicroTurn === true) this._invalidateVoiceTurn(targetSession)
      this._pushLog({ kind: 'voice_hot_inject', text: classified.text, steer: steerMsg })
      this._emitEvent('state', this.getSnapshot())
      return {
        ok: true,
        intent: 'steer',
        hotInjected: true,
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        runId: this._sessionCtx.runId,
        snapshot: this.getSnapshot(),
      }
    }

    // 若当前仍在 running（用户发出彻底换方向 retarget 且没提前 barge-in），安全打断当前流并快速接管
    if (this.state.status === 'running') {
      const interruption = this.voiceBargeIn()
      // voiceBargeIn pauses synchronously before releasing native inputs.
      // Bind to that pause before yielding so it cannot follow another task.
      if (this.state.status !== 'paused_takeover' || this.state.preemptReason !== 'voice_barge_in' ||
          this._sessionCtx !== targetSession) return staleVoice()
      target = { ...target, status: 'paused_takeover' }
      const interrupted = await interruption
      if (!interrupted.ok) return staleTurn() ? staleVoice() : interrupted
    }
    if (this._runPromise) {
      await Promise.race([
        this._runPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 300)),
      ])
    }

    if (this.state.status === 'paused_takeover' && this._sessionCtx) {
      if (staleTurn()) return staleVoice()
      if (!await this._voiceReleaseConfirmed(targetSession)) return staleTurn() ? staleVoice() : { ok: false, error: 'input_release_failed' }
      if (staleTurn()) return staleVoice()
      if (classified.intent === 'retarget') {
        const nextGoal = classified.newGoal || classified.text
        const prevGoal = this._sessionCtx.goal
        // 同步外科手术式更新长程 Checklist（保留 [DONE] 进度，精准插改或追加新页）
        const updatedPlan = await updateLongHorizonPlan({
          ctx: this.ctx,
          currentPlan: this._sessionCtx.plan,
          activeIndex: this._sessionCtx.planIdx,
          currentGoal: prevGoal,
          userSpoke: classified.text,
          newGoal: nextGoal,
          config: this._routeConfig(this.config),
          llmCallImpl: this.planLlmImpl,
        })
        if (staleTurn()) return staleVoice()
        this._voiceTargetEpoch++
        this._sessionCtx.goal = nextGoal
        this.state.goal = nextGoal
        // A cancelled turn may have restored guidance for the previous goal.
        // Never inject that guidance into the new goal's first observation.
        this._sessionCtx.liveVoiceQueue = []
        this._sessionCtx.correctionStarted = null
        this.state.voiceCorrection = null
        if (updatedPlan) {
          this._sessionCtx.plan = updatedPlan.plan
          this._sessionCtx.planIdx = updatedPlan.activeIndex
          this._sessionCtx.planInitialized = true
          this.state.plan = updatedPlan.plan.slice()
          this.state.planIdx = updatedPlan.activeIndex
          this._pushLog({ kind: 'plan_updated', plan: updatedPlan.plan, activeIndex: updatedPlan.activeIndex, ms: updatedPlan.ms })
        }
        const steerText = classified.steer || `用户通过完整语音更新了任务目标为「${nextGoal}」，请严格按最新 PLAN 的 [CURRENT] 继续，绝不重做 [DONE] 项`
        const out = await this.resume(steerText, { voice: true })
        if (!out.ok) return out
        return {
          ok: true,
          intent: 'retarget',
          text: classified.text,
          goal: nextGoal,
          plan: this.state.plan,
          planIdx: this.state.planIdx,
          reply: classified.reply,
          routeMode: classified.routeMode,
          runId: out.runId,
          snapshot: this.getSnapshot(),
        }
      }
      const out = await this.resume(classified.steer || classified.text, { voice: true })
      if (!out.ok) return out
      return {
        ok: true,
        intent: 'steer',
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        runId: out.runId,
        snapshot: this.getSnapshot(),
      }
    }

    // 空闲/已完成状态：通用音近纠错后的完整目标直接起飞（并标记 GOAL_SOURCE=voice_asr）
    if (staleTurn()) return staleVoice()
    const nextGoal = classified.newGoal || classified.text
    this._pendingClarification = null
    if (classified.reply) this.recordSpokenReply(classified.reply)
    const out = await this.start(nextGoal,
      { _goalSource: 'voice_asr', _rawVoiceText: classified.text },
      { voicePrefetch: meta.voicePrefetch || null },
    )
    return {
      ok: true,
      intent: 'start',
      text: classified.text,
      goal: nextGoal,
      reply: classified.reply,
      routeMode: classified.routeMode,
      runId: out.runId,
      snapshot: this.getSnapshot(),
    }
  }

  async _voiceReleaseConfirmed(session) {
    await this._runPromise?.catch(() => {})
    if (!session || this._sessionCtx !== session) return false
    if (session.nativeCancel && !await session.nativeCancel) return false
    if (session.voiceRelease && !await session.voiceRelease) return false
    return this._sessionCtx === session && this.state.status === 'paused_takeover' && !this.state.inputReleaseWarning
  }

  async resume(steerText = '', { silent = false, directionScope, voice = false, wavBase64 } = {}) {
    const session = this._sessionCtx
    const previousController = this._abortController
    if (this.state.status !== 'paused_takeover' || !session) {
      throw new Error('当前没有处于人工接管暂停状态的任务')
    }
    // A pause is visible immediately. Re-arm only after the previous action
    // queue and guard teardown have settled, and honor a stop while waiting.
    const retryRelease = !voice && !silent && directionScope === undefined && !!this.state.inputReleaseWarning
    const confirmed = await this._voiceReleaseConfirmed(session)
    if (directionScope !== undefined && (!directionScope || directionScope !== this.voiceDirectionScope())) {
      return { ok: false, error: '本次暂停已变化，请核对当前任务' }
    }
    if (!confirmed && this.state.status === 'paused_takeover' && this._sessionCtx === session &&
        this._abortController === previousController) {
      // Only a manual retry made after the warning can request a new release.
      if (!retryRelease || !await this._releaseNative()) return { ok: false, error: 'input_release_failed' }
    }
    if (this.state.status !== 'paused_takeover' || this._sessionCtx !== session ||
        this._abortController !== previousController) {
      throw new Error('当前没有处于人工接管暂停状态的任务')
    }
    const steer = String(steerText || '').trim()
    if (session.dragReview && !directionScope) {
      if (!retryRelease) return { ok: false, error: 'drag_confirmation_required' }
      session.voiceRelease = null
      session.directionReady = true
      this.state.inputReleaseWarning = ''
      this.state.summary = DRAG_REVIEW_HINT
      this._emitEvent('state', this.getSnapshot())
      return { ok: true, reviewRequired: true, runId: session.runId }
    }
    if (session.dragReview && (silent || voice || wavBase64 || !/^改到[左右上下]边$/u.test(steer))) {
      return { ok: false, error: 'drag_confirmation_required' }
    }
    if (silent && session.pausedDragBrake) return { ok: false, error: 'drag_confirmation_required' }
    session.pausedDragBrake = null
    session.dragReview = false
    session.voiceRelease = null
    if (wavBase64) session.pendingWavBase64 = wavBase64
    session.unclearDirection = null
    session.directionReady = false
    this._voiceTargetEpoch++
    this._activeGuardId = null
    this._armingEvents = null
    this._abortController = new AbortController()
    const { signal } = this._abortController
    this._prefetched = null
    this.state.status = 'running'
    this.state.preemptReason = ''
    this.state.inputReleaseWarning = ''
    this.state.summary = ''

    if (!silent) {
      session.nackNotice = steer
        ? `HUMAN_TAKEOVER_NACK: User intervened manually and says: "${steer}". Do NOT repeat earlier applied actions; inspect the fresh screen and continue.`
        : 'HUMAN_TAKEOVER_NACK: User intervened manually and adjusted the screen. Do NOT repeat earlier applied actions; inspect the fresh screen and continue.'
    }

    const promise = Promise.resolve().then(() => signal.aborted ? this.getSnapshot() : this._executeLoop(session, signal))
    this._runPromise = promise
    this._pushLog({ kind: 'resume', steer: silent ? '(杂音误触自动续跑)' : (steer || '(直接从当前画面继续)') })
    this._emitEvent('state', this.getSnapshot())

    return { ok: true, runId: session.runId, promise }
  }

  async runToCompletion(goal, overrides = {}) {
    const { promise } = await this.start(goal, overrides)
    return promise
  }

  _captureNextFrame(cfg, includeZoom, includeCheckpointSignals = false, includeVoiceSignature = false) {
    return this.native.capture({
      maxWidth: cfg.maxWidth,
      quality: cfg.jpegQuality,
      includeUia: cfg.includeUia,
      includeGrid: Boolean(cfg.includeGrid),
      includeSom: cfg.includeSom !== false,
      includeZoom,
      ...(includeCheckpointSignals ? { includeCheckpointSignals } : {}),
      ...(includeVoiceSignature ? { includeVoiceSignature } : {}),
      uiaMaxNodes: cfg.uiaMaxNodes,
      uiaBudgetMs: cfg.uiaBudgetMs,
    })
  }

  async _finalizePrefetch(cfg, cap) {
    const jpegBuffer = Buffer.from(cap.jpegBase64, 'base64')
    let attachmentRef = null
    const attachments = this.ctx?.get?.('attachments') ?? this.ctx?.attachments
    if (cfg.mode !== 'external' && !this.streamImpl && attachments?.saveImage) {
      attachmentRef = await attachments.saveImage({
        data: new Uint8Array(jpegBuffer),
        mediaType: 'image/jpeg',
        name: `skydive-pre-${Date.now()}.jpg`,
      })
    }
    return { cap, jpegBuffer, attachmentRef, ts: Date.now() }
  }

  async _prefetchFrame(cfg, signal, { includeZoom = false } = {}) {
    if (signal?.aborted) return null
    try {
      const cap = await this._captureNextFrame(cfg, includeZoom)
      if (!cap?.ok || signal?.aborted) return null
      return await this._finalizePrefetch(cfg, cap)
    } catch {
      return null
    }
  }

  /**
   * Fuse post-action settle with next-frame prefetch:
   * old = sleep + fastHash polling until change + full capture;
   * new = sleep then full capture directly; if already changed, reuse it as the next prefetched frame
   * (saves one fastHash round-trip). If not changed yet, fall back to fastHash polling; if it never
   * changes before the deadline, reuse the first full capture instead of capturing again.
   */
  async _settleAndPrefetchFrame(cfg, signal, { prevHash = '', includeZoom = false } = {}) {
    if (signal?.aborted) return null
    const baseWait = Math.max(20, Number(cfg.postActionSettleMs) || 55)
    const deadline = performance.now() + Math.max(baseWait, Number(cfg.maxSettleWaitMs) || 200)
    await sleep(baseWait, signal)
    if (signal?.aborted) return null
    const isChanged = (cap) => Boolean(cap?.ok && (
      (cap.hash && cap.hash !== prevHash && (Number(cap.hammingDiff) || 0) >= 2) ||
      Number(cap.changedPixels) >= 6
    ))
    try {
      const first = await this._captureNextFrame(cfg, includeZoom)
      if (!first?.ok || signal?.aborted) return null
      if (isChanged(first)) return await this._finalizePrefetch(cfg, first)

      while (!signal.aborted && performance.now() < deadline) {
        await sleep(35, signal)
        if (signal.aborted) return null
        try {
          const h = await this.native.fastHash()
          if (h?.ok && isChanged(h)) {
            const cap = await this._captureNextFrame(cfg, includeZoom)
            return (cap?.ok && !signal.aborted) ? await this._finalizePrefetch(cfg, cap) : null
          }
        } catch {
          break
        }
      }
      return signal.aborted ? null : await this._finalizePrefetch(cfg, first)
    } catch {
      return null
    }
  }

  // A native wait occupies the same serial queue as releaseInputs and, on
  // Windows, keeps physical input detection suppressed. Only read-only probes
  // may be abandoned here. Input acknowledgements must always be drained.
  async _waitForUi(ms, smart, signal) {
    const aborted = { ok: false, error: 'action_aborted' }
    if (signal?.aborted) return aborted
    const start = performance.now()
    const deadline = start + ms
    const timer = new AbortController()
    const stop = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal
    const timeout = sleep(ms, stop).then(() => null)
    let probes = 0
    let outcome = 'elapsed'
    try {
      this._emitEvent('wait_started', { ms, smart })
      // Never put an uncancellable probe ahead of release_inputs on the
      // built-in serial bridge. Only independent readers can opt into polling.
      if (smart && ms >= 300 && this.native.independentWaitProbe === true && typeof this.native.fastHash === 'function') {
        let previous = null
        let baseline = null
        while (!stop.aborted && performance.now() < deadline) {
          let sample
          probes++
          try { sample = await Promise.race([this.native.fastHash(), timeout]) } catch { break }
          if (stop.aborted || !sample?.ok || !isCheckpointProbe(sample.hash)) break
          baseline ??= sample
          const changedFrom = prior => checkpointProbeChanged(prior.hash, sample.hash) ||
            (Number.isFinite(prior.frameGen) && Number.isFinite(sample.frameGen) && prior.frameGen !== sample.frameGen)
          // A flicker back to the initial screen or a continuing animation
          // cannot wake a wait. This hint never substitutes for the next frame.
          if (previous && changedFrom(baseline) && !changedFrom(previous)) {
            outcome = 'changed'
            break
          }
          previous = sample
          if (performance.now() + 90 >= deadline) break
          await sleep(90, stop)
        }
      }
      if (outcome === 'elapsed') await timeout
      if (stop.aborted) return aborted
      const elapsedMs = +(performance.now() - start).toFixed(1)
      this._pushLog({ kind: 'ui_wait', ms, elapsedMs, outcome, probes })
      return { ok: true, ms: elapsedMs, outcome }
    } finally {
      timer.abort()
    }
  }

  async _observeCheckpointFrame(cfg, signal, { before, includeZoom, hadEarlierActions, target }) {
    const start = performance.now()
    const windowMs = Math.max(120, Math.min(2500, Number(cfg.checkpointMaxWaitMs) || 650))
    const deadline = start + windowMs
    let last = before
    const originalStructure = checkpointFingerprint(before)
    let lastStructure = originalStructure
    let structureChanged = false
    let sawPixels = false
    let latest = null
    let samples = 0
    let probes = 0
    let probeFailures = 0
    let probeHash = ''
    let slowestProbeMs = 0
    let canProbe = cfg.checkpointFastProbe === true && typeof this.native.fastHash === 'function' &&
      (this.native.checkpointFastProbe === true || (this.native.checkpointFastProbe !== false && this.platform === 'win32'))
    let lastFullStarted = start
    let confirming = false
    let outcome = 'timed_out'
    let nextSample = start + Math.max(20, Number(cfg.postActionSettleMs) || 55)
    const fullConfirmationReserve = Math.min(120, windowMs / 3)
    const forcedFullAt = () => Math.min(lastFullStarted + 185,
      lastFullStarted < deadline - fullConfirmationReserve ? deadline - fullConfirmationReserve : deadline)
    while (!signal.aborted && performance.now() < deadline) {
      await sleep(Math.max(0, Math.min(nextSample, deadline) - performance.now()), signal)
      if (signal.aborted) return null
      const forceFullAt = forcedFullAt()
      // Only compare adjacent lightweight observations. The native hammingDiff
      // refers to a different baseline and cannot certify a quiet frame.
      if (latest && !confirming && canProbe && nextSample < forceFullAt && performance.now() < forceFullAt) {
        if (performance.now() + slowestProbeMs + 5 >= forceFullAt) {
          nextSample = forceFullAt
          continue
        }
        let hint = null
        probes++
        const probeStart = performance.now()
        // A read-only hash may be abandoned at the next required full sample.
        // Full captures advance frameGen, so always drain those sequentially.
        const probeTimer = new AbortController()
        try {
          const stop = AbortSignal.any([signal, probeTimer.signal])
          hint = await Promise.race([
            this.native.fastHash(),
            sleep(forceFullAt - probeStart, stop),
          ])
        } catch {
          // An unavailable probe falls back to full captures for this observation.
        } finally {
          probeTimer.abort()
        }
        slowestProbeMs = Math.max(slowestProbeMs, performance.now() - probeStart)
        if (signal.aborted) return null
        if (!hint?.ok || !isCheckpointProbe(hint.hash)) {
          probeFailures++
          canProbe = false
        } else {
          const frameChanged = Number.isFinite(hint.frameGen) && Number.isFinite(latest.frameGen) &&
            hint.frameGen !== latest.frameGen
          const changed = frameChanged || checkpointProbeChanged(probeHash, hint.hash)
          probeHash = hint.hash
          if (!changed && performance.now() < forceFullAt) {
            nextSample = Math.min(forceFullAt, performance.now() + 45)
            continue
          }
        }
      }
      lastFullStarted = performance.now()
      probeHash = ''
      let cap
      try {
        cap = await this._captureNextFrame(cfg, includeZoom, true)
      } catch {
        return null
      }
      // A failed confirmation invalidates the earlier sample. The next
      // iteration will capture again before presenting anything to the model.
      if (signal.aborted || !cap?.ok) return null
      latest = cap
      samples++
      if (cap.foreground?.isSecureDesktop || cap.foreground?.isElevated) {
        outcome = 'protected'
        break
      }
      const structure = checkpointFingerprint(cap)
      const semanticChange = checkpointStructureChanged(lastStructure, structure)
      const controlsMatch = checkpointControlsMatch(lastStructure, structure)
      const visualChange = checkpointPixelsChanged(last, cap)
      structureChanged = checkpointStructureChanged(originalStructure, structure)
      const sameBaselineHash = Boolean(before.hash && cap.hash === before.hash)
      if (sameBaselineHash) sawPixels = false
      else if (visualChange && (samples > 1 || !hadEarlierActions)) sawPixels = true
      const busy = checkpointIsBusy(cap)
      const contextUnchanged = structure.context === originalStructure.context && structure.dialogs === originalStructure.dialogs
      const unrelatedChange = visualChange && structureChanged && contextUnchanged && controlsMatch &&
        checkpointChangeIsOutsideControls(before, cap, target)
      // Confirm the changed layout on a separate full frame. An observed
      // pixel-only change needs additional dwell and must remain visible.
      const visualGraceElapsed = performance.now() - start >= Math.min(320, windowMs * 0.75)
      if (!busy && !checkpointIsBusy(last) && (structureChanged || (sawPixels && visualGraceElapsed)) &&
          samples >= 2 && !semanticChange && controlsMatch && (!visualChange || unrelatedChange)) {
        outcome = 'stable'
        break
      }
      // Probe hints can request a full capture. They never replace one when
      // confirming a candidate or when the forced full-sample interval elapses.
      confirming = !busy && (structureChanged || (sawPixels && visualGraceElapsed))
      nextSample = confirming
        ? performance.now() + 65
        : canProbe
          ? Math.min(forcedFullAt(), performance.now() + 45)
          : performance.now() + 120
      last = cap
      lastStructure = structure
    }
    if (!latest || signal.aborted) return null
    try {
      return {
        ...await this._finalizePrefetch(cfg, latest),
        checkpointSettle: { outcome, samples, probes, probeFailures, ms: +(performance.now() - start).toFixed(1), visualChanged: sawPixels, structureChanged },
      }
    } catch {
      return null
    }
  }

  async _armGuard(cfg, graceMs, signal) {
    if (signal?.aborted || this._abortController?.signal !== signal) return
    const nativeTakeover = this.platform === 'win32' && cfg.nativeTakeover === true
    const pending = this._armingEvents = []
    try {
      const result = await this.native.armGuard({
        mouseThresholdPx: cfg.mousePreemptPx, graceMs,
        ...(nativeTakeover ? { nativeTakeover: true } : {}),
      })
      if (this._armingEvents !== pending || this._abortController?.signal !== signal) return
      if (result?.ok === false || (nativeTakeover && (result?.ok !== true ||
          result.nativeTakeover !== true || !Number.isSafeInteger(result.guardId) || result.guardId <= 0))) {
        throw new Error('未能启用原生接管保护，已停止任务')
      }
      this._activeGuardId = result?.guardId
      if (this._sessionCtx) {
        this._sessionCtx.nativeArmed = nativeTakeover
        this._sessionCtx.nativeDisarming = false
      }
    } finally {
      if (this._armingEvents === pending) this._armingEvents = null
    }
    for (const event of pending) this._handlePreempt(event)
  }

  async _executeLoop(session, signal, takeVoiceFrame = null) {
    const { cfg, trajectory } = session
    const currentRun = () => !signal.aborted && this._sessionCtx === session && this._abortController?.signal === signal
    let prevUiaSig = null
    let prevUiaFullSig = ''
    let repeatActionCount = 0
    const failedClicks = [] // [{ x, y, count }]
    const failedActionLabels = new Set()
    // 抗动态轮播/视频干扰：改为最近 6 步滑动窗口追踪（覆盖点击、打字与快捷键，既拦 Steam 轮播死循环也拦无限新建桌面/标签页）
    let currentWindowSig = ''
    const recentWindowSteps = [] // [{ clicks: [{k,x,y}], types: ["text"], keys: ["ctrl+d+win"] }], max 6
    let macroRepeatSteps = 0
    let prevEnvSnap = null
    let consecutiveStandaloneConfirms = 0
    const recentTypedTexts = [] // 跨步文本输入滑窗（独立于 UIA 悬停抖动），防表格/单元格死循环重复敲入同一串字符
    const justSucceededCreateKeys = new Set() // 上一步刚成功触发画面/桌面变化的一次性创建热键，防紧接下一拍盲目重发
    const justSucceededCloseKeys = new Set() // 上一步刚成功关闭/切换窗口的关闭热键，防紧接下一拍误杀下层无辜前台窗口
    // Completion is provisional until native input release is acknowledged in finally.
    let pendingCompletion = null

    const ONE_SHOT_CREATE_KEYS = new Set(['ctrl+d+win', 'ctrl+m', 'ctrl+n', 'ctrl+t', 'e+win', 'n+win', 't+win'])
    const WINDOW_CLOSE_KEYS = new Set(['alt+f4', 'ctrl+f4', 'ctrl+w', 'q+win', 'w+win'])
    const CLIPBOARD_WRITE_KEYS = new Set(['ctrl+c', 'ctrl+x', 'c+win', 'x+win'])
    const DIALOG_OPEN_KEYS = new Set(['ctrl+f', 'ctrl+g', 'ctrl+h', 'ctrl+n', 'ctrl+n+shift', 'ctrl+o', 'ctrl+p', 'ctrl+s+shift', 'f2', 'f12', 'f+win', 'g+shift+win', 'n+win', 'o+win', 'r+win', 's+shift+win'])
    const FOCUS_SHIFT_KEYS = new Set(['alt+d', 'ctrl+l', 'l+win'])
    const normalizeKeyCombo = (combo) => String(combo || '')
      .toLowerCase()
      .split('+')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((t) => (t === 'control' ? 'ctrl' : (t === 'meta' || t === 'cmd' || t === 'command' || t === 'lwin' ? 'win' : (t === 'return' ? 'enter' : t))))
      .sort()
      .join('+')

    const transitionKeys = new Set([
      'enter', 'ctrl+enter', 'enter+win', 'esc', 'escape', 'apps', 'f10+shift',
      'win', 'space+win', 'alt+tab', 'tab+win', 'alt+left', 'alt+right',
      'ctrl+tab', 'ctrl+shift+tab', 'ctrl+shift+t', 'shift+t+win',
      'ctrl+left+win', 'ctrl+right+win', 'ctrl+f4+win',
      'ctrl+r', 'r+win', 'f5',
    ])
    const needsActionCheckpoint = (act, elements, numberedControl) => {
      if (['switch_window', 'scroll', 'right_click', 'select_option', 'zoom_click', 'ground_click', 'pointer'].includes(act.a)) return true
      if (act.a === 'click' || act.a === 'double_click') {
        return isCheckpointClick(act, elements, numberedControl)
      }
      if (act.a === 'type') return act.enter
      if (act.a !== 'key') return false
      const key = normalizeKeyCombo(act.k)
      // Ctrl+Left/Right switches desktops on macOS and navigates text on Windows.
      if (key === 'ctrl+left' || key === 'ctrl+right') return this.platform === 'darwin'
      return transitionKeys.has(key) || ONE_SHOT_CREATE_KEYS.has(key) || WINDOW_CLOSE_KEYS.has(key) || DIALOG_OPEN_KEYS.has(key)
    }
    const clickBucketKey = (x, y) => `${Math.round(x / 24)},${Math.round(y / 24)}`

    const countRecentClicks = (bucket) => {
      let c = 0
      for (const stEntry of recentWindowSteps) {
        if (stEntry.clicks.some((item) => item.k === bucket)) c++
      }
      return c
    }

    const countRecentTypes = (txt) => {
      let c = 0
      for (const stEntry of recentWindowSteps) {
        if (stEntry.types.includes(txt)) c++
      }
      return c
    }

    const countRecentKeys = (normK) => {
      let c = 0
      for (const stEntry of recentWindowSteps) {
        if (stEntry.keys.includes(normK)) c++
      }
      return c
    }

    const isBlockedAction = (act) => {
      if (!act) return false
      if (act.a === 'click' || act.a === 'double_click') {
        if (failedClicks.some((fc) => fc.count >= 2 && Math.abs(fc.x - act.x) <= 22 && Math.abs(fc.y - act.y) <= 22)) {
          return true
        }
        if (countRecentClicks(clickBucketKey(act.x, act.y)) >= 3) return true
        return false
      }
      if (act.a === 'zoom_click') {
        const hit = failedClicks.find((fc) => Math.abs(fc.x - act.x) <= 24 && Math.abs(fc.y - act.y) <= 24)
        if (hit && hit.zoomTried && hit.count >= 2) return true
        if (countRecentClicks(clickBucketKey(act.x, act.y)) >= 4) return true
        return false
      }
      if (act.a === 'key' && act.k) {
        const nk = normalizeKeyCombo(act.k)
        if (ONE_SHOT_CREATE_KEYS.has(nk) && countRecentKeys(nk) >= 2) return true
      }
      if (act.a === 'type') return false
      return failedActionLabels.has(formatActionShort(act))
    }

    const recordWindowActionFreq = (acts) => {
      const clicks = []
      const types = []
      const keys = []
      for (const act of acts) {
        if (act.a === 'click' || act.a === 'double_click' || act.a === 'zoom_click') {
          clicks.push({ k: clickBucketKey(act.x, act.y), x: act.x, y: act.y })
        } else if (act.a === 'type' && act.t) {
          types.push(act.t)
        } else if (act.a === 'key' && act.k) {
          keys.push(normalizeKeyCombo(act.k))
        }
      }
      recentWindowSteps.push({ clicks, types, keys })
      if (recentWindowSteps.length > 6) recentWindowSteps.shift()
      let sawRepeated = false
      for (const item of clicks) {
        if (countRecentClicks(item.k) >= 3) sawRepeated = true
      }
      for (const t of types) {
        if (countRecentTypes(t) >= 3) sawRepeated = true
      }
      for (const nk of keys) {
        if (ONE_SHOT_CREATE_KEYS.has(nk) && countRecentKeys(nk) >= 2) sawRepeated = true
        else if (countRecentKeys(nk) >= 4) sawRepeated = true
      }
      return sawRepeated
    }

    const getRecentForbiddenClicks = () => {
      const counts = new Map()
      for (const stEntry of recentWindowSteps) {
        for (const item of stEntry.clicks) {
          const cur = counts.get(item.k) || { x: item.x, y: item.y, count: 0, zoomBlocked: false }
          cur.count++
          if (cur.count >= 4) cur.zoomBlocked = true
          counts.set(item.k, cur)
        }
      }
      const clickOnly = []
      const bothBlocked = []
      for (const cur of counts.values()) {
        if (cur.zoomBlocked) bothBlocked.push(`c/z ${cur.x} ${cur.y}`)
        else if (cur.count >= 3) clickOnly.push(`c ${cur.x} ${cur.y}`)
      }
      return { clickOnly, bothBlocked }
    }

    const recordUnchangedAction = (act) => {
      if (!act) return
      if (act.a === 'click' || act.a === 'double_click' || act.a === 'zoom_click') {
        const coords = [{ x: act.x, y: act.y }]
        if (act.a === 'zoom_click' && typeof act._refinedX === 'number' && typeof act._refinedY === 'number') {
          if (Math.abs(act._refinedX - act.x) > 24 || Math.abs(act._refinedY - act.y) > 24) {
            coords.push({ x: act._refinedX, y: act._refinedY })
          }
        }
        for (const pt of coords) {
          const hit = failedClicks.find((fc) => Math.abs(fc.x - pt.x) <= 24 && Math.abs(fc.y - pt.y) <= 24)
          if (hit) {
            hit.count++
            if (act.a === 'zoom_click') hit.zoomTried = true
          } else {
            failedClicks.push({ x: pt.x, y: pt.y, count: 1, zoomTried: act.a === 'zoom_click' })
          }
        }
      } else if (act.a !== 'type' && repeatActionCount >= 2) {
        failedActionLabels.add(formatActionShort(act))
      }
    }

    try {
      if (cfg.mode !== 'external' && !this.streamImpl) {
        const route = await resolveDshRoute(this.ctx, { provider: cfg.provider, model: cfg.model })
        if (this._abortController?.signal !== signal) return this.getSnapshot()
        if (signal.aborted) throw signal.reason
        if (route) {
          // Reuse this discovery inside _callFastLlm (upstream re-resolved it on step 1).
          this._resolvedRoute = { provider: route.provider, model: route.model }
          this.state.route = { provider: route.provider, model: route.model, thinking: 'disabled' }
        }
      }

      // 长程多步任务改为后台异步并行拆解（不阻塞 Step 1 零等待起飞！Step 1 立即动手，计划就绪后无缝挂载到 Step 2+）
      if (!session.planInitialized && !signal.aborted) {
        session.planInitialized = true
        const planJob = buildLongHorizonPlan({
          ctx: this.ctx,
          goal: session.goal,
          config: this._routeConfig(cfg),
          signal,
          llmCallImpl: this.planLlmImpl,
        })
          .then((built) => {
            if (currentRun() && built && built.items.length >= 2 && session.plan.length === 0) {
              session.plan = built.items
              session.planIdx = 0
              this.state.plan = built.items.slice()
              this.state.planIdx = 0
              this._pushLog({ kind: 'plan_built', plan: built.items, ms: built.ms })
              this._emitEvent('state', this.getSnapshot())
            }
          })
          .catch(() => {})
        session.planPromise = planJob
      }

      await this._armGuard(cfg, 650, signal)

      let prevStepActions = []
      let prevAdvancedMilestone = false
      let stuckSteps = 0
      let consecutiveWaitSteps = 0

      let microTurnStep = 0
      let microTurnCount = 0
      let restartCount = 0
      let obsoleteCaptures = 0
      for (let step = session.nextStep; !cfg.maxSteps || step <= cfg.maxSteps; step++) {
        while (!signal.aborted && (session.nativeCancel || session.voiceHold)) await (session.nativeCancel || session.voiceHold.promise)
        if (signal.aborted) break
        const restarted = step === microTurnStep
        if (!restarted) {
          restartCount = 0
          microTurnCount = 0
        }
        session.nextStep = step + 1
        this.state.step = step
        this._emitEvent('state', this.getSnapshot())

        const stepT0 = performance.now()
        const capT0 = performance.now()
        const observingCheckpoint = session.checkpointObservation
        let cap
        let jpegBuffer
        let prefetchedRef = null
        let checkpointSettle = null

        // 仅在刚输入文本需要核对文字、或连续无变化卡顿时叠加 1:1 放大镜，避免普通点击帧被右上角 360x110 放大镜遮挡按钮并干扰全局坐标感知
        const wantZoom = step > 1 && (
          stuckSteps > 0 ||
          prevStepActions.some((a) => a.a === 'type')
        )
        // 若 Step 1 启动时开口预采仍在进行中，最多等 120ms 直接承接，避免重复采屏
        if (step === 1 && !this._prefetched && !takeVoiceFrame && this._warmupPromise) {
          await Promise.race([this._warmupPromise.catch(() => {}), sleep(120, signal)])
        }
        if (step === 1 && takeVoiceFrame) {
          const firstFrame = takeVoiceFrame()
          takeVoiceFrame = null
          const prepared = firstFrame && await this._prepareVoiceFrame(firstFrame, session, signal)
          if (signal.aborted || this._sessionCtx !== session) break
          this._prefetched = prepared
        }
        while (!signal.aborted && (session.nativeCancel || session.voiceHold)) await (session.nativeCancel || session.voiceHold.promise)
        if (signal.aborted || this._sessionCtx !== session) break
        // 若后台预采帧新鲜且缩放需求匹配，零等待直接复用
        const prefetchMaxAge = this._prefetched?.maxAgeMs || 400
        const captureTimestamp = this._prefetched?.checkpointSettle ? Number(this._prefetched.cap?.captureTs) : 0
        const prefetchTime = captureTimestamp > 0 ? Math.min(captureTimestamp, this._prefetched.ts) : this._prefetched?.ts
        if (!session.forceFreshCapture && this._prefetched && (Date.now() - prefetchTime) < prefetchMaxAge && Boolean(this._prefetched.cap?.hasZoom) === wantZoom) {
          cap = this._prefetched.cap
          jpegBuffer = this._prefetched.jpegBuffer
          prefetchedRef = this._prefetched.attachmentRef
          checkpointSettle = this._prefetched.checkpointSettle || null
          this._prefetched = null
        } else {
          this._prefetched = null
          const captureGeneration = session.voiceGeneration
          cap = await this.native.capture({
            maxWidth: cfg.maxWidth,
            quality: cfg.jpegQuality,
            includeUia: cfg.includeUia,
            includeGrid: Boolean(cfg.includeGrid),
            includeSom: cfg.includeSom !== false,
            includeZoom: wantZoom,
            uiaMaxNodes: cfg.uiaMaxNodes,
            uiaBudgetMs: cfg.uiaBudgetMs,
          })
          if (!currentRun()) break
          // Capture can freeze the pixels before it finishes collecting UIA.
          // Never join that older frame with a correction accepted mid-read.
          if (cfg.voiceMicroTurn && captureGeneration !== session.voiceGeneration) {
            session.nextStep = step
            this._pushLog({ kind: 'voice_frame_discarded', step, attempt: ++obsoleteCaptures })
            if (obsoleteCaptures > 2) {
              this.state.status = 'paused_takeover'
              this.state.preemptReason = 'voice_capture_unstable'
              this.state.summary = '采屏期间指令连续变化，已暂停。请在说完后继续，系统将重新采屏。'
              this._emitEvent('state', this.getSnapshot())
              break
            }
            step--
            continue
          }
          if (!cap?.ok) throw new Error(cap?.message || cap?.error || '采屏失败')
          session.forceFreshCapture = false
          jpegBuffer = Buffer.from(cap.jpegBase64, 'base64')
        }
        const captureMs = +(performance.now() - capT0).toFixed(1)
        obsoleteCaptures = 0
        if (signal.aborted || this._sessionCtx !== session) break
        this._lastCap = cap
        if (checkpointSettle) this._pushLog({ kind: 'checkpoint_observation', step, ...checkpointSettle })

        // Windows 安全桌面检测（锁屏 / UAC 管理员确认弹窗）：OpenInputDesktop 不可达时截屏全黑且内核静默丢弃全部 SendInput，
        // 立刻优雅暂停并 0 LLM 消耗提示用户解锁/确认，避免白烧 6~20 步额度
        if (cap?.foreground?.isSecureDesktop) {
          this.state.status = 'paused_takeover'
          this.state.preemptReason = 'windows_secure_desktop'
          this.state.summary = '当前处于 Windows 锁屏或 UAC 管理员确认界面（安全桌面），系统内核禁止自动键鼠操作；请手动解锁或确认 UAC 后再点「▶ 继续」'
          this._pushLog({ kind: 'secure_desktop_pause', step })
          this._emitEvent('state', this.getSnapshot())
          break
        }

        // Windows UIPI 安全隔离检测：前台窗口为管理员高权限而当前引擎为普通权限时，SendInput 会被内核静默丢弃
        // 立刻优雅暂停并由桌宠清晰告知用户手动处理，绝不傻傻空耗 6 步
        if (cap?.foreground?.isElevated) {
          const fgLabel = cap.foreground.title || cap.foreground.process || '管理员窗口'
          this.state.status = 'paused_takeover'
          this.state.preemptReason = 'uipi_elevated_window'
          this.state.summary = `当前窗口「${fgLabel}」为管理员权限，受 Windows UIPI 隔离限制无法直接点击/按键；请手动操作或关闭后再点「▶ 继续」`
          this._pushLog({
            kind: 'uipi_elevated_pause',
            step,
            process: cap.foreground.process || '',
            title: cap.foreground.title || '',
          })
          this._emitEvent('state', this.getSnapshot())
          break
        }

        // 真实像素差分 + 焦点控件文本客观验证（彻底告别 9x8 dHash 盲区与虚假成功）
        const hadNack = Boolean(session.nackNotice)
        const hasPixelMetric = typeof cap.changedPixels === 'number'
        const changedPx = hasPixelMetric ? cap.changedPixels : ((cap.hammingDiff ?? 0) >= 3 ? 100 : 0)
        const diffBoxStr = Array.isArray(cap.diffBox) ? `[${cap.diffBox.join(',')}]` : ''
        const focusText = String(cap?.foreground?.focusText || '')

        const prevTypeActs = prevStepActions.filter((a) => a.a === 'type' && a.t)
        let typeVerifyLine = ''
        let typeVerified = false
        if (step > 1 && prevTypeActs.length > 0) {
          const lastTyped = prevTypeActs[prevTypeActs.length - 1].t
          if (focusText && focusText.includes(lastTyped.slice(0, 12))) {
            typeVerified = true
            typeVerifyLine = `TYPE_VERIFY: CONFIRMED_IN_FOCUS_TEXT("${lastTyped.slice(0, 30)}")`
          } else if (changedPx >= 12) {
            typeVerified = true
            typeVerifyLine = `TYPE_VERIFY: VISUAL_CHANGE_DETECTED(changedPixels=${changedPx}${diffBoxStr ? ` at ${diffBoxStr}` : ''} — READ the screenshot / yellow 1:1 ZOOM inset to verify "${lastTyped.slice(0, 30)}" actually appeared; selection boxes alone do NOT mean text was entered!)`
          } else {
            typeVerified = false
            typeVerifyLine = `TYPE_VERIFY: FAILED_NO_VISUAL_OR_FOCUS_CHANGE! Your last type("${lastTyped.slice(0, 30)}") caused 0 visible change (changedPixels=${changedPx}, focusText="${focusText}"). The input box was likely NOT focused — click the true input area first!`
          }
        }

        // 通用 OS 环境前后对比 Diff（<0.1ms：覆盖虚拟桌面、前台进程/标题、打开/关闭应用、焦点切换，零额外图片 Token）
        const curEnvSnap = extractEnvSnapshot(cap)
        const envDiff = formatEnvDiff(prevEnvSnap, curEnvSnap)
        const curVd = curEnvSnap.desktop
        let desktopChangedLine = ''
        const desktopJustCreated = envDiff.desktopCreated
        if (envDiff.desktopSwitched && prevEnvSnap?.desktop && curVd) {
          desktopChangedLine = `DESKTOP_CHANGED: Virtual desktop changed ${prevEnvSnap.desktop.index}/${prevEnvSnap.desktop.count} -> ${curVd.index}/${curVd.count}` +
            (desktopJustCreated
              ? ' (NEW VIRTUAL DESKTOP CREATED! A new desktop naturally shows an empty wallpaper — DO NOT press ctrl+win+d or click "新建桌面" again; emit "done" immediately if your goal was to create a new desktop!)'
              : ' (Virtual desktop switched.)')
        }
        prevEnvSnap = curEnvSnap

        // 检测窗口切换（仅真正切换应用/标题页时清空抗动画频次表）
        const winSig = `${cap?.foreground?.process || ''}|${cap?.foreground?.title || ''}`
        const sameWindowAsPrev = (winSig === currentWindowSig)
        if (!sameWindowAsPrev) {
          currentWindowSig = winSig
          recentWindowSteps.length = 0
          recentTypedTexts.length = 0
          macroRepeatSteps = 0
        }
        if (!restarted && step > 1 && prevTypeActs.length > 0 && sameWindowAsPrev) {
          const typedBatch = prevTypeActs.map((a) => String(a.t || '').trim()).filter(Boolean)
          if (typedBatch.length) {
            recentTypedTexts.push(typedBatch)
            if (recentTypedTexts.length > 5) recentTypedTexts.shift()
          }
        }
        let repeatedTypeWarning = ''
        if (recentTypedTexts.length >= 2) {
          const freq = new Map()
          for (const batch of recentTypedTexts) {
            for (const s of new Set(batch)) freq.set(s, (freq.get(s) || 0) + 1)
          }
          let worstTxt = ''
          let worstCnt = 0
          for (const [s, c] of freq.entries()) {
            if (c >= 2 && c > worstCnt) { worstTxt = s; worstCnt = c }
          }
          if (worstCnt >= 2) {
            repeatedTypeWarning = `REPEATED_TYPE_WARNING: You typed "${worstTxt.slice(0, 32)}" in ${worstCnt} of the last ${recentTypedTexts.length} steps inside this same window — it is NOT sticking in that field! STOP repeating the same click + ctrl+a + type pattern: try double-clicking ("dc x y") to enter edit mode, omit "k ctrl+a" inside an empty cell, click further inside the editable text area (away from checkboxes/borders), or use an equivalent input path (Tab from an already-focused input, URL/address bar, or shortcut)!`
          }
        }
        const prevTypedInWindow = sameWindowAsPrev && prevStepActions.some((a) => a.a === 'type')

        // 记录刚刚成功触发桌面/窗口切换的一次性创建或关闭热键，防止模型紧接下一拍盲目重发（尤其防误关下层无辜前台窗口）
        if (!restarted) {
          justSucceededCreateKeys.clear()
          justSucceededCloseKeys.clear()
        }
        let actionSucceededLine = ''
        if (step > 1 && !hadNack) {
          const succeededCreates = []
          for (const pa of prevStepActions) {
            if (pa.a === 'key' && pa.k) {
              const nk = normalizeKeyCombo(pa.k)
              if (ONE_SHOT_CREATE_KEYS.has(nk) && (desktopJustCreated || !sameWindowAsPrev || changedPx >= 120 || (cap.hammingDiff ?? 0) >= 4)) {
                justSucceededCreateKeys.add(nk)
                succeededCreates.push(`key(${pa.k})`)
              }
              if (WINDOW_CLOSE_KEYS.has(nk) && (!sameWindowAsPrev || envDiff.windowChanged || (envDiff.closedApps && envDiff.closedApps.length > 0))) {
                justSucceededCloseKeys.add(nk)
                succeededCreates.push(`close(${pa.k})`)
              }
            }
          }
          if (desktopJustCreated) justSucceededCreateKeys.add('ctrl+d+win')
          if (succeededCreates.length > 0) {
            actionSucceededLine = `ACTION_ALREADY_SUCCEEDED: ${succeededCreates.join(', ')} ALREADY succeeded on the previous step and changed desktop/window state — DO NOT repeat it! If the goal is complete, emit "done" now.`
          }
        }

        const curUiaFullSig = Array.isArray(cap.elements)
          ? cap.elements.slice(0, 60).map((e) => `${e.r || ''}:${e.n || ''}:${e.val || ''}:${e.checked || ''}:${e.sel ? 1 : 0}:${e.expanded ? 1 : 0}`).join('|')
          : ''
        const uiaSemanticChanged = step > 1 && Boolean(curUiaFullSig && prevUiaFullSig && curUiaFullSig !== prevUiaFullSig)
        prevUiaFullSig = curUiaFullSig

        const prevWasPureWait = prevStepActions.length > 0 && prevStepActions.every((a) => a.a === 'wait')
        const prevWasSmallClick = prevStepActions.length > 0 && prevStepActions.some((a) => a.a === 'click' || a.a === 'double_click')
        const localizedSmallDiff = prevWasSmallClick && changedPx >= 6 && Array.isArray(cap.diffBox) &&
          (cap.diffBox[2] - cap.diffBox[0]) <= 120 && (cap.diffBox[3] - cap.diffBox[1]) <= 120
        const checkpointProgress = checkpointSettle?.outcome === 'stable' &&
          (checkpointSettle.visualChanged || checkpointSettle.structureChanged)
        const screenChanged = step === 1 || hadNack || prevAdvancedMilestone || typeVerified || envDiff.changed || uiaSemanticChanged || checkpointProgress || localizedSmallDiff || changedPx >= 18 || (cap.hammingDiff ?? 0) >= 3
        prevAdvancedMilestone = false
        // A second observation of this step is not a second execution.
        if (!restarted && step > 1 && !hadNack) {
          // 语义级 UIA 结构/状态变化或跨窗口/弹窗切换说明前序点击产生了真实推进（如多卡片重复点 Save Card、计算器连续按数字/运算符、多步向导点 Next），
          // 仅在“无语义变化（如纯轮播动画/无效死点）”时才把点击计入抗动画频次表，避免误杀合法重复按钮！
          const isSemanticProgress = envDiff.changed || uiaSemanticChanged
          const prevWasBlockedOrHeld = prevStepActions.length === 0 && /^(BLOCKED_REPEAT|BATCH_HELD|UNKNOWN_WIN)\(/.test(session.lastActionSummary)
          const prevWasMacroRepeat = prevWasBlockedOrHeld || (!prevWasPureWait && !isSemanticProgress && prevStepActions.length > 0 && recordWindowActionFreq(prevStepActions))
          if (prevWasMacroRepeat) {
            macroRepeatSteps++
            if (cfg.maxStuckSteps > 0 && macroRepeatSteps >= cfg.maxStuckSteps) {
              this.state.status = 'failed'
              this.state.summary = `在窗口「${cap?.foreground?.title || cap?.foreground?.process || '?'}」内连续 ${macroRepeatSteps} 步重复相同动作无实质推进（抗动态页面循环熔断），最近动作：${session.lastActionSummary}`
              this._pushLog({ kind: 'macro_loop_abort', step, macroRepeatSteps, lastActionSummary: session.lastActionSummary })
              break
            }
          } else if (!prevWasPureWait && prevStepActions.length > 0) {
            macroRepeatSteps = 0
          }

          if (screenChanged) {
            stuckSteps = 0
            consecutiveWaitSteps = 0
            const prevDismissedWithEsc = prevStepActions.some((a) => a.a === 'key' && a.k && normalizeKeyCombo(a.k) === 'esc')
            if (
              changedPx >= 120 ||
              (cap.hammingDiff ?? 0) >= 5 ||
              ((uiaSemanticChanged || envDiff.changed) && changedPx >= 12) ||
              (prevDismissedWithEsc && (uiaSemanticChanged || changedPx >= 6))
            ) {
              failedClicks.length = 0
              failedActionLabels.clear()
              if (prevDismissedWithEsc) {
                recentWindowSteps.length = 0
              }
              repeatActionCount = 0
            }
          } else if (prevWasPureWait) {
            // 显式等待加载（如 Steam 启动 / 大网页渲染）：走独立的宽松加载预算，不计入误点卡死
            consecutiveWaitSteps++
            if (cfg.maxWaitSteps > 0 && consecutiveWaitSteps >= cfg.maxWaitSteps) {
              this.state.status = 'failed'
              this.state.summary = `连续等待加载 ${consecutiveWaitSteps} 拍后画面仍无变化，已自动停止`
              this._pushLog({ kind: 'wait_timeout', step, consecutiveWaitSteps })
              break
            }
          } else {
            consecutiveWaitSteps = 0
            stuckSteps++
            for (const pa of prevStepActions) recordUnchangedAction(pa)
            if (cfg.maxStuckSteps > 0 && stuckSteps >= cfg.maxStuckSteps) {
              this.state.status = 'failed'
              this.state.summary = `连续 ${stuckSteps} 步画面无进展/重复停滞，已自动熔断（最近动作：${session.lastActionSummary}）`
              this._pushLog({ kind: 'stuck_abort', step, stuckSteps, lastActionSummary: session.lastActionSummary })
              break
            }
          }
        } else if (hadNack) {
          stuckSteps = 0
          consecutiveWaitSteps = 0
          macroRepeatSteps = 0
          failedClicks.length = 0
          failedActionLabels.clear()
          recentWindowSteps.length = 0
          repeatActionCount = 0
        }

        const uiaInfo = formatUiaContext(cap, prevUiaSig)
        prevUiaSig = uiaInfo.sigSet

        const sinceLastActionMs = session.lastActionDoneTs ? Math.max(0, Date.now() - session.lastActionDoneTs) : 0
        const screenDiffTag = step === 1
          ? 'INITIAL'
          : (hadNack
              ? 'HUMAN_ADJUSTED'
              : (screenChanged
                  ? `CHANGED(px=${changedPx}${diffBoxStr ? `,box=${diffBoxStr}` : ''})`
                  : `NO_CHANGE(px=${changedPx})`))

        const openApps = Array.isArray(cap.openApps) && cap.openApps.length ? cap.openApps.join(', ') : ''
        const openWindowsLine = formatOpenWindowsContext(cap.openWindows)
        const trayApps = Array.isArray(cap.trayApps) && cap.trayApps.length ? cap.trayApps.join(', ') : ''
        const recentForbidden = getRecentForbiddenClicks()
        const forbiddenClickOnly = new Set([
          ...failedClicks.filter((fc) => fc.count >= 2 && !fc.zoomTried).map((fc) => `c ${fc.x} ${fc.y}`),
          ...recentForbidden.clickOnly,
          ...failedActionLabels,
        ])
        const forbiddenBothBlocked = new Set([
          ...failedClicks.filter((fc) => fc.count >= 2 && fc.zoomTried).map((fc) => `c/z ${fc.x} ${fc.y}`),
          ...recentForbidden.bothBlocked,
        ])
        const forbiddenList = [...forbiddenBothBlocked, ...forbiddenClickOnly]
        const forbiddenLines = []
        if (forbiddenBothBlocked.size) {
          forbiddenLines.push(`FORBIDDEN_BOTH_CLICK_AND_ZOOM_BLOCKED (DO NOT emit "c" OR "z" near these spots): ${[...forbiddenBothBlocked].join(', ')}. Pick a COMPLETELY DIFFERENT control/coordinate, use double-click ("dc"), keyboard shortcut ("k esc"/"k tab"/"k enter"), scroll, or "replan"!`)
        }
        if (forbiddenClickOnly.size) {
          forbiddenLines.push(`FORBIDDEN_ALREADY_FAILED (DO NOT REPEAT): ${[...forbiddenClickOnly].join(', ')}. Use "z x y <target>" once for 1:1 precision zoom-click, pick a DIFFERENT target, press "k esc"/"k tab"/"k space"/"k enter", or type directly!`)
        }
        const trajText = trajectory.length
          ? `HISTORY:\n${trajectory.slice(-8).join('\n')}`
          : 'HISTORY: (none)'

        const waitStallNotice = (consecutiveWaitSteps >= 2 && changedPx === 0)
          ? (this.platform === 'darwin'
              ? `WAIT_STALL_WARNING: Screen has been 100% static (0 pixels changed) across ${consecutiveWaitSteps} consecutive waits! Nothing is loading. STOP waiting immediately — take concrete action now (e.g. click the target app in the Dock, or open Spotlight with "k cmd+space").`
              : `WAIT_STALL_WARNING: Screen has been 100% static (0 pixels changed) across ${consecutiveWaitSteps} consecutive waits! Nothing is loading. STOP waiting immediately — take concrete action now (e.g. click the target app on the taskbar/tray, open Start Menu with "k win", or press "k win+e" for File Explorer).`)
          : ''

        const nowMs = Date.now()
        if (!Array.isArray(session.cursorTrail)) session.cursorTrail = []
        if (cap?.cursor && typeof cap.cursor.x === 'number' && typeof cap.cursor.y === 'number') {
          session.cursorTrail.push({ x: cap.cursor.x, y: cap.cursor.y, ts: nowMs })
          session.cursorTrail = session.cursorTrail.filter((p) => (nowMs - p.ts) <= 6000).slice(-5)
        }
        const cursorTrailStr = session.cursorTrail.length >= 2
          ? session.cursorTrail.map((p) => `(${p.x},${p.y})`).join('->')
          : ''

        const observedPlan = session.plan
        const observedPlanIdx = session.planIdx
        const observedGoal = session.goal
        const planBlock = formatPlanForPrompt(observedPlan, observedPlanIdx)
        const nowClock = new Date().toTimeString().slice(0, 8)
        const pendingWav = session.pendingWavBase64 || ''
        session.pendingWavBase64 = ''
        const annSummary = this._userAnnotations.length
          ? `USER_SCREEN_DRAWING: User drew ${this._userAnnotations.length} visible mark(s) on screen (` +
            this._userAnnotations.slice(-4).map((a, idx) => `#${idx + 1} center=@(${a.cx},${a.cy}) box=[${a.x1},${a.y1},${a.x2},${a.y2}]`).join('; ') +
            ') — prioritize the circled/marked region!'
          : ''
        const taskNotesLine = Array.isArray(this.state.taskNotes) && this.state.taskNotes.length
          ? `TASK_NOTES: ${this.state.taskNotes.map((t, i) => `${i + 1}. ${t}`).join(' | ')}`
          : ''
        const stepLabel = cfg.maxSteps ? `${step}/${cfg.maxSteps}` : `${step}`
        const turnVoiceGeneration = session.voiceGeneration
        // Persist across pause/resume. A run with no steps left never observes
        // a correction merely by entering the execution loop again.
        const refreshedVoice = session.observedVoiceGeneration !== turnVoiceGeneration
        session.observedVoiceGeneration = turnVoiceGeneration
        session.voiceCorrectionController = cfg.voiceMicroTurn === true ? new AbortController() : null
        const correctionSignal = session.voiceCorrectionController
          ? AbortSignal.any([signal, session.voiceCorrectionController.signal]) : signal
        const liveVoices = Array.isArray(session.liveVoiceQueue) && session.liveVoiceQueue.length
          ? session.liveVoiceQueue.splice(0, session.liveVoiceQueue.length)
          : []
        if (liveVoices.length && this.state.voiceCorrection) {
          const frameMs = +(performance.now() - session.correctionStarted).toFixed(1)
          this.state.voiceCorrection = { frameMs, actionMs: null }
          this._emitEvent('state', this.getSnapshot())
        } else if (refreshedVoice) {
          // Ignored speech and retargeting can refresh without a live correction.
          this._emitEvent('state', this.getSnapshot())
        }
        const liveVoiceLine = liveVoices.length
          ? `LIVE_USER_VOICE (HOT-INJECTED WHILE RUNNING — FOLLOW IMMEDIATELY): ${liveVoices.map((v) => `"${v}"`).join(' -> ')}`
          : ''
        const recentCtxLine = (step <= 2 && session.recentContext)
          ? `RECENT_CONTEXT: Just finished "${session.recentContext.goal}" (${Math.max(1, Math.round((Date.now() - session.recentContext.endedAt) / 1000))}s ago; result: ${session.recentContext.summary}). Continue seamlessly from the current screen if this follow-up clause builds on it.`
          : ''
        const voiceSourceLine = (step <= 2 && session.goalSource === 'voice_asr')
          ? `GOAL_SOURCE: voice_asr${session.rawVoiceText && session.rawVoiceText !== session.goal ? ` (repaired from raw_asr="${session.rawVoiceText.slice(0, 60)}")` : ''} — verify target against visible tabs/apps/UI; NEVER blindly search garbled text and click random images.`
          : ''
        const hasOscillation = (() => {
          if (trajectory.length < 4) return false
          const normTraj = (s) => String(s || '').replace(/^(?:#\d+\s+\[[^\]]+\]\s*|S\d+:\s*)/, '').trim()
          const t4 = trajectory.slice(-4).map(normTraj)
          return t4[0] && t4[1] && t4[0] !== t4[1] && t4[0] === t4[2] && t4[1] === t4[3]
        })()
        const oscillationNotice = hasOscillation
          ? 'OSCILLATION_WARNING: You are alternating back and forth between the exact same two steps (A -> B -> A -> B)! STOP repeating this cycle immediately: your hotkey/action is NOT producing the expected state — try a completely DIFFERENT approach (click directly, use Find & Replace "k ctrl+h", or if you already clicked Save/Confirm and the modal closed with updated data, emit "next" NOW)!'
          : ''
        const stuckRecoveryHint = (stuckSteps >= 2 || macroRepeatSteps >= 3)
          ? `STUCK_RECOVERY_HINT: Recent actions made no progress (stuck=${stuckSteps}, repeat=${macroRepeatSteps}). Try a DIFFERENT path immediately: press "k esc" if an open dropdown/popup is blocking clicks, use "z x y <target>" for 1:1 precision zoom-click on small widgets, use keyboard shortcuts ("k tab"/"k space"/"k enter"/"k alt+n"/"k alt+d"/"k ctrl+l"), or emit "replan <reason>" if the subgoal is blocked.`
          : ''
        const userLines = [
          planBlock ? `OVERALL_GOAL: ${session.goal}\n${planBlock}` : `GOAL: ${session.goal}`,
          `STATE: time=${nowClock} | step=${stepLabel} | last=${session.lastActionSummary} | sinceLastActionMs=${sinceLastActionMs}ms | diff=${screenDiffTag}${curVd ? ` | desktop=${curVd.index}/${curVd.count}` : ''}${cursorTrailStr ? ` | trail=${cursorTrailStr}` : ''}${cap.hasZoom ? ' | zoom=1:1_INSET' : ''}${pendingWav ? ' | audio=ATTACHED_LISTEN_NOW' : ''}${consecutiveWaitSteps > 0 ? ` | waiting=${consecutiveWaitSteps}/${cfg.maxWaitSteps}` : ''}${stuckSteps > 0 ? ` | stuck=${stuckSteps}/${cfg.maxStuckSteps}` : ''}`,
          ...(voiceSourceLine ? [voiceSourceLine] : []),
          ...(recentCtxLine ? [recentCtxLine] : []),
          ...(liveVoiceLine ? [liveVoiceLine] : []),
          ...(envDiff.line ? [envDiff.line] : []),
          ...(desktopChangedLine ? [desktopChangedLine] : []),
          ...(actionSucceededLine ? [actionSucceededLine] : []),
          ...(openWindowsLine ? [openWindowsLine] : []),
          ...(openApps ? [`OPEN_APPS: ${openApps}`] : []),
          ...(trayApps ? [`TRAY_RUNNING: ${trayApps}`] : []),
          ...(annSummary ? [annSummary] : []),
          ...(typeVerifyLine ? [typeVerifyLine] : []),
          ...(repeatedTypeWarning ? [repeatedTypeWarning] : []),
          ...(waitStallNotice ? [waitStallNotice] : []),
          ...(stuckRecoveryHint ? [stuckRecoveryHint] : []),
          ...(oscillationNotice ? [oscillationNotice] : []),
          ...(taskNotesLine ? [taskNotesLine] : []),
          ...(this.state.notes ? [`NOTE: ${this.state.notes}`] : []),
          ...(session.nackNotice ? [session.nackNotice] : []),
          ...(observingCheckpoint === 'reached' ? ['ACTION_CHECKPOINT: The previous batch ended at a UI transition. Any later lines in that reply were discarded. Use the current frame to decide what remains; only report done if the goal is now satisfied.'] : []),
          ...(observingCheckpoint === 'wait' ? ['WAIT_CHECKPOINT: The previous batch ended at wait. Later lines were discarded. Use this fresh frame to check readiness before acting or reporting completion.'] : []),
          ...(observingCheckpoint === 'wait_over_budget' ? ['WAIT_NOT_EXECUTED: A wait exceeded the action limit. Check readiness on this frame and wait if still necessary.'] : []),
          ...(checkpointSettle?.outcome === 'stable' ? ['CHECKPOINT_FRAME: A change was observed, followed by a quiet sample. Verify the intended result from the current screen.'] : []),
          ...(observingCheckpoint === 'reached' && checkpointSettle?.outcome !== 'stable' ? ['CHECKPOINT_FRAME: The transition result is not yet confirmed. If the UI looks unchanged or busy, wait and observe before repeating the action or claiming completion.'] : []),
          ...(observingCheckpoint === 'over_budget' ? ['ACTION_CHECKPOINT: A UI transition was beyond the last batch’s action limit and was not sent. Later lines were discarded. Inspect the current frame and issue the transition if still needed.'] : []),
          ...(cfg.verifyCompletionEvidence === true || session.needsTypeConfirmation ? ['COMPLETION_RULE: After acting, use a later frame to check the result. Use next to verify a non-final milestone. Only emit done when the current observation establishes that the overall goal is satisfied.'] : []),
          ...(session.recoveryNotice ? [session.recoveryNotice] : []),
          trajText,
          ...forbiddenLines,
          uiaInfo.text,
          'Emit minimalist command lines now:',
        ]
        const consumedNack = session.nackNotice
        const consumedRecovery = session.recoveryNotice
        session.nackNotice = ''
        session.recoveryNotice = ''

        const stepTurns = [{
          role: 'user',
          step,
          text: userLines.join('\n'),
          jpegBuffer,
          jpegBase64: cap.jpegBase64,
          ...(pendingWav ? { wavBase64: pendingWav } : {}),
          _attachmentRef: prefetchedRef || undefined,
        }]

        const stepCfg = forbiddenList.length > 0
          ? { ...cfg, temperature: Math.max(Number(cfg.temperature) || 0, 0.45) }
          : cfg

        // Token 级抢跑执行队列（begin 预移动 + delta 边吐边敲 + 完整行派发）
        const executed = []
        const executedRaw = []
        let terminalAction = null
        let advanceMilestone = null
        let replanRequest = null
        let recallRequest = null
        let dropRemainingTurn = false
        let execMsTotal = 0
        let queueChain = Promise.resolve()
        let actionCount = 0
        let streamedText = ''
        let useAtomicType = false
        let checkpointQueued = false
        let checkpointReached = false
        let checkpointOverBudget = ''
        let checkpointFramePromise = null
        let checkpointObserver = null
        let batchTruncated = false
        const cutOnTransition = cfg.actionCheckpoints === true && cfg.checkpointStopStream === true
        const turnController = new AbortController()
        const turnSignal = AbortSignal.any([signal, turnController.signal])
        let resolveCheckpointCut
        const checkpointCut = new Promise(resolve => { resolveCheckpointCut = resolve })
        const queueFailure = Promise.withResolvers()
        let restartRequested = false
        let actionAdmitted = false
        const superseded = () => cfg.voiceMicroTurn === true && session.voiceGeneration !== turnVoiceGeneration
        const appendAction = (fn) => {
          actionAdmitted = true
          // Parsing can run several actions ahead of the native bridge. Only
          // an already dispatched action may finish after a correction.
          queueChain = queueChain.then(() => {
            if (!currentRun() || superseded()) return
            const pending = session.voiceCandidate
            if (pending) return pending.promise.then(() => currentRun() && !superseded() ? fn() : undefined)
            return fn()
          })
          // An approval can fail while a provider is still streaming. Attach
          // immediately so a rejected guard never leaves a live model turn.
          queueChain.catch((err) => {
            dropRemainingTurn = true
            queueFailure.reject(err)
            turnController.abort()
          })
        }
        let modelReturned = false
        let streamCutAtCheckpoint = false
        const cutOldReply = () => {
          if (signal.aborted || modelReturned || streamCutAtCheckpoint) return
          streamCutAtCheckpoint = true
          resolveCheckpointCut()
          turnController.abort()
        }

        const resolveElementCoord = (elId) => {
          const els = Array.isArray(cap?.elements) ? cap.elements : []
          if (!els.length || !Number.isInteger(elId) || elId <= 0) return null
          const exact = els.find((e) => Number(e?.id) === elId)
          if (exact && Number.isFinite(Number(exact.x)) && Number.isFinite(Number(exact.y))) return exact
          const byIdx = els[elId - 1]
          if (byIdx && Number.isFinite(Number(byIdx.x)) && Number.isFinite(Number(byIdx.y))) return byIdx
          return null
        }

        const staleVoiceGeneration = () => {
          if (!superseded()) return false
          requestRestart()
          return true
        }
        const onBegin = (ev) => {
          if (staleVoiceGeneration()) return
          if (signal.aborted || terminalAction || checkpointQueued || actionCount >= cfg.maxActionsPerStep) return
          let bx = ev.x
          let by = ev.y
          if (ev.kind === 'pre_move_id') {
            const hit = resolveElementCoord(ev.elId)
            if (!hit) return
            bx = Math.round(Number(hit.x))
            by = Math.round(Number(hit.y))
          }
          if ((ev.kind === 'pre_move' || ev.kind === 'pre_move_id') && !isBlockedAction({ a: ev.a, x: bx, y: by })) {
            if (cfg.showOverlayHud && this.native.overlayDraw) {
              this.native.overlayDraw({
                layer: 'hud',
                replace: false,
                sync: false,
                shapes: [{ type: 'ripple', x: bx, y: by, radius: 14, color: '#38bdf8', ttlMs: 360 }],
              }).catch(() => {})
            }
            appendAction(async () => {
              if (signal.aborted || terminalAction || dropRemainingTurn) return
              const t0 = performance.now()
              const moved = await this.native.act({ action: 'move', x: bx, y: by, expectedFrameGen: cap.frameGen })
                .catch(err => { if (cfg.nativeTakeover === true) throw err })
              checkNativeInput(moved, correctionSignal)
              execMsTotal += +(performance.now() - t0).toFixed(1)
            })
          }
        }

        const holdStreamedType = (error) => {
          dropRemainingTurn = true
          session.forceFreshCapture = true
          session.needsTypeConfirmation = true
          executed.push(`BATCH_HELD(type:${error})`)
          this._pushLog({ kind: 'batch_held', step, action: 'type', error })
          session.recoveryNotice = 'TYPE_INTERRUPTED: Prior streaming input may have reached the field. The rest of that batch was withheld. Inspect the fresh screen and current field value before retrying or finishing. Never append the full text to a partial value.'
        }

        const dispatchTypeDelta = async (chunk) => {
          if (signal.aborted || dropRemainingTurn || useAtomicType) return
          const next = streamedText + chunk
          if (/[\r\n]/.test(chunk) || !assessActionRisk({ a: 'type', t: next }, cap, { enabled: cfg.safetyBrake, prevTypedInWindow }).safe) {
            if (streamedText) holdStreamedType('streamed_type_requires_atomic')
            else useAtomicType = true
            return
          }
          const t0 = performance.now()
          let result
          try { result = await this.native.act({ action: 'type_delta', text: chunk, expectedFrameGen: cap.frameGen }) } catch { /* delivery is unknown */ }
          checkNativeInput(result, correctionSignal)
          execMsTotal += +(performance.now() - t0).toFixed(1)
          if (result?.ok === true) {
            streamedText = next
            return
          }
          // These protocol responses promise that this chunk was never sent.
          // Any accepted prefix (or unclassified failure) makes replay unsafe.
          if (!streamedText && result?.ok === false &&
              ['atomic_paste_preferred', 'unknown action: type_delta'].includes(result.error)) {
            useAtomicType = true
          } else if (!signal.aborted) {
            holdStreamedType(result?.error === 'stale_frame_gen' ? 'stale_frame_gen' : 'streamed_type_unconfirmed')
          }
        }

        const onTypeDelta = (chunk, { final = false } = {}) => {
          if (staleVoiceGeneration()) return
          // The complete-line handler compares the final normalized text to
          // the acknowledged prefix before dispatching any remaining suffix.
          if (final || signal.aborted || terminalAction || checkpointQueued || !chunk) return
          appendAction(() => dispatchTypeDelta(chunk))
        }

        const enqueueAction = (act) => {
          if (staleVoiceGeneration()) return
          // Stop admitting lines when the checkpoint queues. Otherwise parser-time
          // controls may skip the pending native action or mutate state from the old frame.
          if (signal.aborted || terminalAction || checkpointQueued) return
          actionAdmitted = true
          if (act.a === 'done' || act.a === 'fail' || act.a === 'ask') {
            terminalAction = act
            return
          }
          if (act.a === 'next') {
            advanceMilestone = { ...act, _beforeActions: actionCount === 0 }
            return
          }
          if (act.a === 'replan') {
            replanRequest = act
            dropRemainingTurn = true
            return
          }
          if (act.a === 'recall') {
            recallRequest = act
            return
          }
          if (act.a === 'note') {
            const rawNote = String(act.m || '').trim()
            if (rawNote.startsWith('+')) {
              const item = rawNote.slice(1).trim().slice(0, 120)
              if (item) {
                if (!Array.isArray(this.state.taskNotes)) this.state.taskNotes = []
                if (!this.state.taskNotes.includes(item)) {
                  this.state.taskNotes.push(item)
                  if (this.state.taskNotes.length > 12) this.state.taskNotes.shift()
                }
                this._pushLog({ kind: 'task_note_add', step, note: item, count: this.state.taskNotes.length })
              }
            } else if (rawNote.startsWith('-')) {
              const needle = rawNote.slice(1).trim()
              if (needle && Array.isArray(this.state.taskNotes)) {
                const idxNum = Number(needle)
                if (Number.isInteger(idxNum) && idxNum >= 1 && idxNum <= this.state.taskNotes.length) {
                  this.state.taskNotes.splice(idxNum - 1, 1)
                } else {
                  this.state.taskNotes = this.state.taskNotes.filter((x) => !x.includes(needle))
                }
                this._pushLog({ kind: 'task_note_del', step, needle, count: this.state.taskNotes.length })
              }
            } else {
              this.state.notes = rawNote.slice(0, 320)
              this._pushLog({ kind: 'note', step, note: this.state.notes })
            }
            return
          }
          if (act.a === 'say') {
            const spoken = String(act.m || '').trim().slice(0, 120)
            if (spoken) {
              this.recordSpokenReply(spoken)
              this._pushLog({ kind: 'say', step, text: spoken })
              this._emitEvent('say', { step, text: spoken })
              this._syncDesktopPet()
            }
            return
          }
          if (act.a === 'confirm') {
            appendAction(async () => {
              if (signal.aborted || dropRemainingTurn) return
              const risk = {
                safe: false,
                level: 'high',
                category: 'model_confirm',
                label: '模型主动请求确认',
                reason: act.m || '模型判断下一步操作不可逆或存在歧义，需要你的确认。',
                matchedTarget: 'confirm',
              }
              const decision = await this._awaitApproval(act, risk, cap, signal, superseded)
              if (signal.aborted || this._abortController?.signal !== signal) return
              if (decision === 'abort') {
                this.state.status = 'stopped'
                this.state.summary = `用户拒绝确认: ${risk.reason}`
                terminalAction = { a: 'fail', m: `用户拒绝确认: ${risk.reason}` }
                try { this._abortController?.abort(new Error('confirm_aborted')) } catch { /* ignore */ }
                return
              }
              if (superseded()) return
              if (decision === 'skip') {
                dropRemainingTurn = true
                executed.push(`SKIP(confirm)`)
                this._pushLog({ kind: 'skip', step, action: 'confirm', reason: risk.reason })
                return
              }
              executed.push(`CONFIRMED(${act.m.slice(0, 24)})`)
              session._stepHadConfirm = true
            })
            return
          }
          const waitBoundary = cfg.interruptibleWaits === true && act.a === 'wait'
          const endsBatch = waitBoundary || cfg.actionCheckpoints === true && needsActionCheckpoint(
            act,
            cap.elements,
            act.elId && (act.x === undefined || act.y === undefined) ? resolveElementCoord(act.elId) : null,
          )
          if (endsBatch) checkpointQueued = true
          if (actionCount >= cfg.maxActionsPerStep) {
            if (endsBatch) checkpointOverBudget = waitBoundary ? 'wait_over_budget' : 'over_budget'
            batchTruncated = true
            return
          }
          actionCount++

          appendAction(async () => {
            if (signal.aborted || dropRemainingTurn) return

            // 现存窗口原子切换原语（`sw W2`）：严格按当前帧 OPEN_WINDOWS 句柄解析，绝不启动外部程序
            if (act.a === 'switch_window') {
              const wins = Array.isArray(cap.openWindows) ? cap.openWindows : []
              const targetWin = wins.find((w, idx) => (Number(w.id) || (idx + 1)) === act.winId)
              if (!targetWin) {
                const label = formatActionShort(act)
                executed.push(`UNKNOWN_WIN(${label})`)
                session.recoveryNotice = wins.length === 0
                  ? `NO_OPEN_WINDOWS_ON_THIS_DESKTOP: OPEN_WINDOWS is EMPTY on the current virtual desktop — DO NOT emit "sw W#"! Check OPEN_APPS / TRAY_RUNNING, switch virtual desktop ("k ctrl+win+left"), or launch the app via Start Menu / desktop shortcut.`
                  : `UNKNOWN_WINDOW_ID: "W${act.winId}" is not in OPEN_WINDOWS (valid: W1..W${wins.length}). Check OPEN_WINDOWS and pick a valid W# id.`
                dropRemainingTurn = true
                actionCount = cfg.maxActionsPerStep
                return
              }
              act.handle = String(targetWin.handle || '')
              act.pid = Number(targetWin.pid || 0)
              act._winTitle = String(targetWin.title || targetWin.process || '')
            }

            // 若指令按 Set-of-Mark 元素编号点击或选择下拉项（`c #3` / `sel #5 High`），解析为当前帧 UIA 精确中心坐标（0px 误差）
            if ((act.a === 'click' || act.a === 'double_click' || act.a === 'right_click' || act.a === 'move' || act.a === 'select_option') && act.elId && (act.x === undefined || act.y === undefined)) {
              const hit = resolveElementCoord(act.elId)
              if (!hit) {
                const label = formatActionShort(act)
                const curUiaCount = Array.isArray(cap?.elements) ? cap.elements.length : 0
                executed.push(`BATCH_HELD(${label}:unknown_el_id)`)
                this._pushLog({ kind: 'batch_held', step, action: label, error: 'unknown_el_id', ms: 0 })
                session.recoveryNotice = curUiaCount === 0
                  ? `UNKNOWN_EL_ID: "#${act.elId}" does NOT exist because UIA(0) has NO numbered badges on this frame! Do NOT emit "c #id" — use "c x y", "z x y <target>", or hotkeys (e.g. "k alt+n", "k enter").`
                  : `UNKNOWN_EL_ID: "#${act.elId}" does NOT exist (valid UIA range is #1..#${curUiaCount}). Pick an actual [#id] from the UIA list or use "c x y" / "z x y <target>".`
                dropRemainingTurn = true
                actionCount = cfg.maxActionsPerStep
                return
              }
              act.x = Math.round(Number(hit.x))
              act.y = Math.round(Number(hit.y))
              act._targetName = hit.n || ''
            }

            // 坐标点击也自动反查当前帧最近 UIA 控件名，写入 HISTORY 避免无状态单帧模型忘记上一步点的是什么按钮
            if ((act.a === 'click' || act.a === 'double_click' || act.a === 'right_click') && !act._targetName && typeof act.x === 'number' && typeof act.y === 'number' && Array.isArray(cap.elements) && cap.elements.length) {
              let best = null
              let bestD2 = 36 * 36
              for (const el of cap.elements) {
                if (!el?.n) continue
                const dx = Number(el.x) - act.x
                const dy = Number(el.y) - act.y
                const d2 = dx * dx + dy * dy
                if (d2 < bestD2) { bestD2 = d2; best = el }
              }
              if (best?.n) act._targetName = String(best.n).trim()
            }

            // 一次性创建或窗口关闭动作刚生效后的防重发硬保护（既防重复新建桌面，也防连发 Alt+F4 / Cmd+Q 误杀下层无辜前台窗口）
            const normActKey = (act.a === 'key' && act.k) ? normalizeKeyCombo(act.k) : ''
            const isDupCreateKey = Boolean(normActKey && justSucceededCreateKeys.has(normActKey))
            const isDupCreateDesktopClick = desktopJustCreated && (act.a === 'click' || act.a === 'double_click') && /新建桌面|new desktop/i.test(String(act._targetName || ''))
            const isDupCloseKey = Boolean(normActKey && WINDOW_CLOSE_KEYS.has(normActKey) && (
              justSucceededCloseKeys.has(normActKey) ||
              executedRaw.some((pa) => pa.a === 'key' && pa.k && WINDOW_CLOSE_KEYS.has(normalizeKeyCombo(pa.k)))
            ))
            if (isDupCreateKey || isDupCreateDesktopClick || isDupCloseKey) {
              const label = formatActionShort(act)
              const tag = isDupCloseKey ? 'BLOCKED_REPEAT_CLOSE' : 'BLOCKED_REPEAT_CREATE'
              executed.push(`${tag}(${label})`)
              this._pushLog({ kind: isDupCloseKey ? 'blocked_repeat_close' : 'blocked_repeat_create', step, action: label, reason: isDupCloseKey ? '窗口已关闭/切换，拦截重复关闭快捷键防止误杀下层前台窗口' : '上一步创建动作已生效（如已新建虚拟桌面），拦截连续重复创建' })
              if (isDupCloseKey) {
                session.recoveryNotice = `BLOCKED_REPEAT_CLOSE: Window close hotkey (${act.k}) was already sent and changed the foreground window — blocked to prevent closing an unrelated window underneath! Inspect the current screen before acting.`
              }
              dropRemainingTurn = true
              actionCount = cfg.maxActionsPerStep
              return
            }

            if (isBlockedAction(act)) {
              const label = formatActionShort(act)
              executed.push(`BLOCKED_REPEAT(${label})`)
              this._pushLog({ kind: 'blocked_repeat', step, action: label, reason: '该坐标已连续无变化，已拦截重复点击并挂起同批剩余动作 (BatchStatus.HELD)' })
              if (typeof act.x === 'number' && typeof act.y === 'number') {
                const alreadyZoomed = failedClicks.some((fc) => fc.zoomTried && Math.abs(fc.x - act.x) <= 24 && Math.abs(fc.y - act.y) <= 24)
                session.recoveryNotice = alreadyZoomed
                  ? `BLOCKED_REPEAT: Both click and zoom_click near (${act.x},${act.y}) produced no visible progress! STOP clicking this control — scroll the page ("s 500 500 -12"), use an alternative navigation/search box, or emit "replan <reason>".`
                  : `BLOCKED_REPEAT: Repeating click near (${act.x},${act.y}) is blocked. Try "z ${act.x} ${act.y} <target>" once for 1:1 zoom-click, scroll to reveal expanded/below-fold items ("s 500 500 -12"), press "k esc", or use keyboard navigation ("k tab" / "k space" / "k enter").`
              }
              // BatchStatus.HELD：前置重复死点被拦截时立即挂起同轮剩余动作（防后续 type/enter 敲偏）
              dropRemainingTurn = true
              actionCount = cfg.maxActionsPerStep
              return
            }

            if (act.a === 'type' && act._streamedLen > 0 && !useAtomicType) {
              // Match the normalized command against what the bridge actually
              // acknowledged. Never resend an acknowledged prefix.
              if (!act.t.startsWith(streamedText)) {
                holdStreamedType('streamed_type_text_mismatch')
                return
              }
              const remainder = act.t.slice(streamedText.length)
              if (remainder) await dispatchTypeDelta(remainder)
              if (signal.aborted || dropRemainingTurn || superseded()) return
              if (!useAtomicType) {
                this.state.totalActions++
                session.lastActionDoneTs = Date.now()
                executed.push(`${formatActionShort(act)}[streamed]`)
                executedRaw.push(act)
                this._pushLog({ kind: 'act', step, action: `${formatActionShort(act)} [stream]`, ms: 0 })
                return
              }
            }

            // <1ms 本地高危自动刹车
            const risk = assessActionRisk(act, cap, { enabled: cfg.safetyBrake, prevTypedInWindow })
            if (!risk.safe) {
              const decision = await this._awaitApproval(act, risk, cap, signal, superseded)
              if (signal.aborted || this._abortController?.signal !== signal) return
              if (decision === 'abort') {
                this.state.status = 'stopped'
                this.state.summary = `用户拒绝高危动作: ${risk.label}`
                terminalAction = { a: 'fail', m: `用户拒绝高危动作: ${risk.label}` }
                try { this._abortController?.abort(new Error('approval_aborted')) } catch { /* ignore */ }
                return
              }
              if (superseded()) return
              if (decision === 'skip') {
                executed.push(`SKIP(${formatActionShort(act)})`)
                this._pushLog({ kind: 'skip', step, action: formatActionShort(act), reason: risk.label })
                if (cfg.verifyCompletionEvidence === true) dropRemainingTurn = true
                return
              }
              act._approvedByUser = true
            }

            // Same-batch settle between pointer/clipboard/dialog/focus-shift actions and follow-up typing/keys:
            // prevents React/Electron/WinUI3/Explorer race conditions where type() fires before <input>/dialog/address-bar/CF_HDROP is ready!
            const prevInBatch = executedRaw[executedRaw.length - 1]
            if (prevInBatch && (act.a === 'type' || act.a === 'key')) {
              let settleMs = 0
              if (prevInBatch.a === 'click' || prevInBatch.a === 'double_click' || prevInBatch.a === 'zoom_click' || prevInBatch.a === 'ground_click') {
                settleMs = Number.isFinite(cfg.clickToTypeSettleMs) ? Math.max(0, cfg.clickToTypeSettleMs) : 65
              } else if (prevInBatch.a === 'key' && prevInBatch.k) {
                const prevK = normalizeKeyCombo(prevInBatch.k)
                if (CLIPBOARD_WRITE_KEYS.has(prevK)) settleMs = 90
                else if (DIALOG_OPEN_KEYS.has(prevK)) settleMs = 160
                else if (FOCUS_SHIFT_KEYS.has(prevK)) settleMs = 120
              }
              if (settleMs > 0) await sleep(settleMs, correctionSignal)
              if (signal.aborted || dropRemainingTurn) return
            }

            // A candidate may have arrived during approval or click-to-type settling.
            if (session.voiceCandidate) await session.voiceCandidate.promise
            if (!currentRun() || superseded()) return
            const tExec0 = performance.now()
            // A wait produces no desktop input. Its stale reply can be
            // discarded immediately, while the queue still awaits the timer.
            if (waitBoundary) cutOldReply()
            const result = await this._dispatchNativeAction(act, cap, cfg, signal, executedRaw.length === 0, correctionSignal)
            // A full pause aborts the run signal even though the same task can
            // resume. Carry the partial-field warning across both kinds of cut.
            const restoreFailed = result?.error === 'input_ime_restore_unconfirmed' || result?.error === 'input_clipboard_restore'
            if (session === this._sessionCtx && (restoreFailed || (act.a === 'type' && result?.error === 'input_cancelled'))) {
              session.needsTypeConfirmation = true
              session.recoveryNotice = 'TYPE_INTERRUPTED: Some text may already have been entered. Inspect the fresh screen and field value before retrying. Never append the full text to a partial value.'
              if (restoreFailed && this.state.status === 'paused_takeover') {
                this._warnRelease(result.error)
                this._emitEvent('state', this.getSnapshot())
              }
            }
            if (!currentRun()) return
            const res = checkNativeInput(result, correctionSignal)
            if (superseded() && res?.error === 'action_aborted') return
            const dt = +(performance.now() - tExec0).toFixed(1)
            execMsTotal += dt
            if (!res?.ok) {
              const errMsg = res?.error || res?.status || 'err'
              executed.push(`BATCH_HELD(${formatActionShort(act)}:${errMsg})`)
              this._pushLog({ kind: 'batch_held', step, action: formatActionShort(act), error: errMsg, ms: dt })
              // BatchStatus.HELD（借鉴 Dexter-1）：批次任一动作失败/过期/impossible，立刻挂起同轮剩余动作，防止后续 type/key 落错位置！
              dropRemainingTurn = true
              actionCount = cfg.maxActionsPerStep
              if (res?.status === 'impossible') {
                session.nackNotice = `DEXTER_IMPOSSIBLE: Pointer task "${act.m}" was reported impossible by local Dexter-1 VLA (batch held; remaining actions skipped). Inspect the current screen and replan or choose a different visible target.`
              } else if (errMsg === 'target_not_in_crop') {
                session.recoveryNotice = `ZOOM_TARGET_NOT_IN_CROP: Target "${act.m || ''}" was NOT visible inside the 1:1 crop around (${act.x},${act.y}) — NO click was sent and remaining actions in this batch were held. Re-inspect the full screenshot to locate "${act.m || 'the target'}" at its true coordinates (or scroll / switch tab first)!`
              } else if (errMsg === 'fg_window_changed') {
                session.recoveryNotice = `FG_WINDOW_CHANGED: The foreground window changed before ${formatActionShort(act)} was sent — blocked automatically so an unrelated window underneath is NOT closed! Inspect the current screen and OPEN_WINDOWS before acting.`
              }
              return
            }

            this.state.totalActions++
            session.lastActionDoneTs = Date.now()
            const correction = this.state.voiceCorrection
            if (correction?.frameMs != null && correction.actionMs == null && !superseded() && act.a !== 'wait') {
              const actionMs = +(performance.now() - session.correctionStarted).toFixed(1)
              this.state.voiceCorrection = { ...correction, actionMs, step }
              this._emitEvent('state', this.getSnapshot())
            }
            const shortAct = (act.a === 'zoom_click' && typeof act._refinedX === 'number' && typeof act._refinedY === 'number')
              ? `zoom_click(${act.x},${act.y}->${act._refinedX},${act._refinedY},"${act.m || ''}")`
              : formatActionShort(act)
            executed.push(shortAct)
            executedRaw.push(act)
            this._pushLog({ kind: 'act', step, action: shortAct, ms: dt })
            if (endsBatch) {
              checkpointReached = true
              session.checkpointObservation = waitBoundary ? 'wait' : 'reached'
              this._pushLog({ kind: 'action_checkpoint', step, action: act.a, ...(act.a === 'key' ? { key: normActKey } : {}) })
              if (cutOnTransition) cutOldReply()
              if (waitBoundary) {
                // The wait has already settled. Capture once at the start of
                // the next turn, after any old stream and queue have closed.
                session.forceFreshCapture = true
              } else if (!signal.aborted && !dropRemainingTurn && !superseded() && (!cfg.maxSteps || step < cfg.maxSteps)) {
                // The parser already stopped admitting desktop actions. Observe
                // while the model still finishes streaming its ignored tail.
                checkpointObserver = new AbortController()
                checkpointFramePromise = this._observeCheckpointFrame(cfg, AbortSignal.any([correctionSignal, checkpointObserver.signal]), {
                  before: cap,
                  includeZoom: stuckSteps > 0 || executedRaw.some((a) => a.a === 'type'),
                  hadEarlierActions: executedRaw.length > 1,
                  target: act.a === 'click' && Number.isFinite(act.x) && Number.isFinite(act.y)
                    ? { x: act.x, y: act.y } : null,
                })
              }
            }
          })
        }

        const parser = new StreamingActionParser({
          onAction: enqueueAction,
          onBegin,
          onTypeDelta: this.native.supportsStreamingType === false ? null : onTypeDelta,
          // 仅当 `t` 是本轮首条指令且非密码框时启用边吐边敲，避免与前置点击或高危检查撕裂
          canStreamType: () => actionCount === 0 && (!cfg.safetyBrake || !cap?.foreground?.focusIsPassword),
        })

        let llmRes
        const llmStarted = performance.now()
        let firstTextMs
        const sessionAbort = Promise.withResolvers()
        signal.addEventListener('abort', sessionAbort.resolve, { once: true })
        if (signal.aborted) sessionAbort.resolve()
        const requestRestart = () => {
          if (turnSignal.aborted || !currentRun()) return
          if (actionAdmitted) {
            // Drain in-flight input exactly once. The queue checks its generation
            // even after the provider has returned and this listener is detached.
            resolveCheckpointCut()
            turnController.abort()
            return
          }
          restartRequested = true
          // Restore consumed context before yielding so a takeover can resume safely.
          session.liveVoiceQueue.unshift(...liveVoices)
          session.nackNotice ||= consumedNack
          session.recoveryNotice ||= consumedRecovery
          session.pendingWavBase64 ||= pendingWav
          session.nextStep = step
          resolveCheckpointCut()
          turnController.abort()
        }
        if (cfg.voiceMicroTurn === true) session.requestVoiceMicroTurn = requestRestart
        try {
          const turn = this._callFastLlm(stepCfg, stepTurns, turnSignal, (delta) => {
            if (turnSignal.aborted || modelReturned) return
            firstTextMs ??= +(performance.now() - llmStarted).toFixed(1)
            parser.push(delta)
          }).finally(() => { modelReturned = true })
          llmRes = await Promise.race([turn, checkpointCut, sessionAbort.promise, queueFailure.promise])
          if (!turnSignal.aborted && !staleVoiceGeneration()) parser.flush()
          if (restartRequested) {
            // Coalesce bursts without paying a long fixed delay for one correction.
            // After two retries, further interruptions consume a normal step.
            const retry = restartCount < 2
            await sleep(restartCount ? 32 : 16, signal)
            if (!currentRun()) break
            microTurnCount += session.liveVoiceQueue.length - liveVoices.length
            this._pushLog({ kind: 'voice_micro_turn', step, corrections: microTurnCount, retry })
            if (retry) {
              microTurnStep = step
              restartCount++
              step-- // The for-loop increment returns to the same action budget.
            }
            continue
          }
          if (streamCutAtCheckpoint) {
            llmRes = { totalMs: +(performance.now() - llmStarted).toFixed(1), ttftMs: firstTextMs }
          }
        } catch (err) {
          dropRemainingTurn = true
          checkpointObserver?.abort()
          await checkpointFramePromise
          await queueChain
          throw err
        } finally {
          if (session.requestVoiceMicroTurn === requestRestart) delete session.requestVoiceMicroTurn
          signal.removeEventListener('abort', sessionAbort.resolve)
        }
        await queueChain
        if (session.voiceCandidate && !signal.aborted) await session.voiceCandidate.promise
        // Approval and native input can finish after takeover and a replacement run.
        if (signal.aborted || this._abortController?.signal !== signal) {
          await checkpointFramePromise
          break
        }
        if (superseded()) {
          terminalAction = advanceMilestone = replanRequest = recallRequest = null
          session._stepHadConfirm = false
          checkpointOverBudget = ''
          checkpointQueued = checkpointReached
          if (streamedText && !executedRaw.some(a => a.a === 'type') && !dropRemainingTurn) {
            holdStreamedType('voice_correction')
          }
          // A capture already in progress must retire before the next frameGen.
          if (checkpointFramePromise) {
            checkpointObserver.abort()
            await checkpointFramePromise
            if (!currentRun()) break
          }
        }
        if (!checkpointReached) {
          session.checkpointObservation = checkpointOverBudget
        }

        if (llmRes?.provider && llmRes?.model) {
          this.state.route = {
            provider: llmRes.provider,
            model: llmRes.model,
            thinking: 'disabled',
          }
        }

        const stepTotalMs = +(performance.now() - stepT0).toFixed(1)
        const metrics = {
          step,
          captureMs,
          attachMs: llmRes?.attachMs ?? 0,
          ttftMs: llmRes?.ttftMs ?? 0,
          llmMs: llmRes?.totalMs ?? 0,
          execMs: +execMsTotal.toFixed(1),
          stepTotalMs,
          actionsInStep: executed.length,
          reasoningChars: llmRes?.reasoningChars ?? 0,
          thinkingDisabled: true,
          frameBytes: cap.bytes,
          ...(cfg.actionCheckpoints === true || checkpointReached ? { actionCheckpoint: checkpointReached } : {}),
          ...(streamCutAtCheckpoint ? { streamCutAtCheckpoint: true } : {}),
          ...(restarted ? { voiceMicroTurn: microTurnCount } : {}),
          ...(checkpointSettle ? { checkpointSettle } : {}),
        }
        this.state.lastMetrics = metrics
        this._pushLog({ kind: 'step_done', ...metrics, actions: executed })
        this._emitEvent('metrics', metrics)

        if (signal.aborted) {
          await checkpointFramePromise
          break
        }

        const requireCompletionEvidence = cfg.verifyCompletionEvidence === true || session.needsTypeConfirmation === true
        if (requireCompletionEvidence && terminalAction?.a === 'done' &&
            (actionCount > 0 || executedRaw.length > 0 || dropRemainingTurn || batchTruncated)) {
          const reason = dropRemainingTurn || batchTruncated ? 'batch_incomplete' : 'post_action_observation'
          if (dropRemainingTurn || batchTruncated) session.forceFreshCapture = true
          this._pushLog({ kind: 'defer_done', step, reason })
          session.recoveryNotice ||= reason === 'batch_incomplete'
            ? 'COMPLETION_DEFERRED: The previous batch did not finish. Inspect the current frame and complete any missing work before declaring done.'
            : 'COMPLETION_DEFERRED: The previous done was sent before observing the result. Verify the outcome from the current frame.'
          terminalAction = null
        }
        if (requireCompletionEvidence && (advanceMilestone || terminalAction?.a === 'done') &&
            (session.goal !== observedGoal || session.plan !== observedPlan || session.planIdx !== observedPlanIdx)) {
          this._pushLog({ kind: 'completion_basis_changed', step })
          session.recoveryNotice ||= 'COMPLETION_DEFERRED: The goal or plan changed during the previous reply. Inspect the current frame and updated plan before verifying a milestone or the overall goal.'
          advanceMilestone = null
          if (terminalAction?.a === 'done') terminalAction = null
        }

        // 纯提问型 confirm 连续自循环防死锁：无物理动作的 confirm 被确认后不再允许无限重发同一句 confirm
        if (session._stepHadConfirm && executedRaw.length === 0 && !terminalAction && !replanRequest) {
          session._stepHadConfirm = false
          consecutiveStandaloneConfirms++
          if (consecutiveStandaloneConfirms >= 2) {
            this.state.status = 'paused_takeover'
            this.state.preemptReason = 'confirm_loop_paused'
            this.state.summary = '连续两次无动作确认仍受阻，已暂停等待人工协助或提供新指引'
            this._pushLog({ kind: 'confirm_loop_pause', step, count: consecutiveStandaloneConfirms })
            this._emitEvent('state', this.getSnapshot())
            break
          }
          session.recoveryNotice = 'CONFIRM_ACKNOWLEDGED: User acknowledged your previous confirm. Do NOT emit another standalone confirm — check OPEN_WINDOWS (use "sw W#" if target window is already open), take a concrete next action, or emit "fail <reason>" if truly impossible.'
        } else {
          session._stepHadConfirm = false
          consecutiveStandaloneConfirms = 0
        }

        if (recallRequest) {
          const rec = this.memory.recall(recallRequest.m)
          const formatted = this.memory.formatRecallForPrompt(rec)
          session.recoveryNotice = formatted
          this._pushLog({ kind: 'memory_recall', step, query: recallRequest.m, hits: rec.items.length })
          if (executedRaw.length === 0 && !terminalAction && !replanRequest) {
            continue
          }
        }

        if (replanRequest) {
          if (session.planPromise) {
            await Promise.race([session.planPromise.catch(() => {}), sleep(500, correctionSignal)])
            if (!currentRun()) break
            if (superseded()) continue
          }
          const reason = replanRequest.m || '当前子目标在画面上受阻'
          this._pushLog({ kind: 'replan_requested', step, reason })
          if (Array.isArray(session.plan) && session.plan.length > 0) {
            const revised = await untilCorrection(updateLongHorizonPlan({
              ctx: this.ctx,
              signal: correctionSignal,
              currentPlan: session.plan,
              activeIndex: session.planIdx,
              currentGoal: session.goal,
              userSpoke: `当前子目标执行受阻（${reason}），请根据现状调整后续里程碑步骤以绕过障碍`,
              newGoal: session.goal,
              config: this._routeConfig(cfg),
              llmCallImpl: this.planLlmImpl,
            }), correctionSignal)
            if (!currentRun()) break
            if (superseded()) continue
            if (revised) {
              session.plan = revised.plan
              session.planIdx = revised.activeIndex
              this.state.plan = revised.plan.slice()
              this.state.planIdx = revised.activeIndex
              failedClicks.length = 0
              failedActionLabels.clear()
              recentWindowSteps.length = 0
              stuckSteps = 0
              session.nackNotice = `REPLAN_APPLIED: Replanned around blocker "${reason}". Follow the updated --> [CURRENT] milestone now.`
              this._pushLog({ kind: 'plan_updated', step, reason, plan: revised.plan, activeIndex: revised.activeIndex, ms: revised.ms })
              this._emitEvent('state', this.getSnapshot())
              continue
            }
          }
          this.state.status = 'paused_takeover'
          this.state.preemptReason = 'replan_needed'
          this.recordSpokenReply(`遇到卡点啦：${reason.slice(0, 48)}，帮我处理一下或语音告诉我怎么继续～`)
          this.state.summary = `执行受阻需要协助：${reason}`
          this._emitEvent('state', this.getSnapshot())
          break
        }

        if (advanceMilestone && Array.isArray(session.plan) && session.plan.length > 0) {
          // 防偷跑：
          // 1) 若模型自己在 `next <note>` 里明确写了「待补/需重命名/未完成/错选」等自相矛盾说明，拒绝推进并留在当前里程碑补全；
          // 2) 若 "next" 位于本轮物理动作之后（还没看到画面反馈就想勾选完成）则推迟；
          // 3) 若 "next" 位于本轮首行（对当前截图视觉核验 [CURRENT] 完成后顺手启动 [NEXT_UP]），安全零延迟推进！
          const selfContradictoryNext = isIncompleteNextNote(advanceMilestone.m)
          const unverifiedNext = requireCompletionEvidence && (dropRemainingTurn || batchTruncated ||
            (actionCount > 0 && !advanceMilestone._beforeActions))
          const shouldDeferNext = selfContradictoryNext || unverifiedNext ||
            (executedRaw.length > 0 && !advanceMilestone._beforeActions && (!cfg.maxSteps || step < cfg.maxSteps))
          if (shouldDeferNext) {
            if (selfContradictoryNext) {
              session.recoveryNotice = `INCOMPLETE_SUBGOAL_BLOCKED: Your "next" note ("${String(advanceMilestone.m || '').slice(0, 80)}") indicates CURRENT_SUBGOAL is still incomplete or wrong! Finish/fix CURRENT_SUBGOAL completely BEFORE advancing.`
              this._pushLog({ kind: 'defer_next', step, reason: 'incomplete_note', note: advanceMilestone.m || '' })
              if (requireCompletionEvidence && terminalAction?.a === 'done') {
                this._pushLog({ kind: 'defer_done', step, reason: 'incomplete_milestone_note' })
                terminalAction = null
              }
            } else {
              this._pushLog({ kind: 'defer_next', step, note: '本轮刚执行动作且 next 在动作之后，需先观察下一帧真实画面再勾选当前里程碑' })
            }
          } else {
            const doneItem = session.plan[session.planIdx] || ''
            const persistFact = extractPersistableMilestoneFact(advanceMilestone.m)
            if (persistFact) {
              if (!Array.isArray(this.state.taskNotes)) this.state.taskNotes = []
              const entry = `[M${(session.planIdx || 0) + 1}] ${persistFact}`
              if (!this.state.taskNotes.includes(entry) && !this.state.taskNotes.includes(persistFact)) {
                this.state.taskNotes.push(entry)
                if (this.state.taskNotes.length > 12) this.state.taskNotes.shift()
                this._pushLog({ kind: 'task_note_add', step, note: entry, count: this.state.taskNotes.length, auto: true })
              }
            }
            session.planIdx = Math.min(session.plan.length, (session.planIdx || 0) + 1)
            this.state.planIdx = session.planIdx
            prevAdvancedMilestone = true
            failedClicks.length = 0
            failedActionLabels.clear()
            recentWindowSteps.length = 0
            stuckSteps = 0
            macroRepeatSteps = 0
            this._pushLog({ kind: 'milestone_done', step, idx: session.planIdx, total: session.plan.length, item: doneItem, note: advanceMilestone.m || '' })
            this.memory.record({
              kind: 'milestone',
              ...sanitizeCaptureForMemory(cap),
              goal: session.goal,
              actions: executed,
              notes: this.state.taskNotes,
              summary: `完成里程碑 ${session.planIdx}/${session.plan.length}: ${doneItem}${advanceMilestone.m ? ` (${advanceMilestone.m})` : ''}`,
            })
            this._emitEvent('state', this.getSnapshot())
            if (session.planIdx >= session.plan.length && executedRaw.length === 0 && !requireCompletionEvidence) {
              pendingCompletion = {
                summary: advanceMilestone.m || `已完成全部 ${session.plan.length} 项长程里程碑`,
                milestoneStep: step,
              }
              break
            }
          }
        }

        const currentCompletionBlocker = () => {
          if (session.liveVoiceQueue?.length > 0) return 'queued_voice'
          if (Array.isArray(session.plan) && session.planIdx < session.plan.length - 1) return 'remaining_plan'
          return ''
        }
        const deferUnverifiedDone = (reason) => {
          this._pushLog({ kind: 'defer_done', step, reason })
          if (reason === 'remaining_plan') {
            session.recoveryNotice ||= 'COMPLETION_DEFERRED: Further milestones remain. Verify the current milestone with next before continuing to the remaining work.'
          }
        }
        if (requireCompletionEvidence && terminalAction?.a === 'done') {
          const blocker = currentCompletionBlocker() ||
            (observedPlanIdx < observedPlan.length - 1 ? 'remaining_plan' : '')
          if (blocker) {
            deferUnverifiedDone(blocker)
            terminalAction = null
          }
        }

        if (terminalAction) {
          // 防偷跑：若本轮末尾刚执行 wait、还有剩余里程碑、或运行中刚收到用户热注入的后续子句，推迟 done 继续连贯执行！
          const endedWithWait = executedRaw.length > 0 && executedRaw[executedRaw.length - 1]?.a === 'wait'
          const hasRemainingPlan = Array.isArray(session.plan) && session.planIdx < session.plan.length - 1
          const hasQueuedVoice = Array.isArray(session.liveVoiceQueue) && session.liveVoiceQueue.length > 0
          if (terminalAction.a === 'done' && (endedWithWait || hasRemainingPlan || hasQueuedVoice) && (!cfg.maxSteps || step < cfg.maxSteps)) {
            if (hasQueuedVoice) {
              this._pushLog({ kind: 'defer_done_for_voice', step, queued: session.liveVoiceQueue.length })
            } else if (hasRemainingPlan) {
              session.planIdx++
              this.state.planIdx = session.planIdx
              failedClicks.length = 0
              recentWindowSteps.length = 0
              stuckSteps = 0
              this._pushLog({ kind: 'milestone_auto_advance', step, idx: session.planIdx, total: session.plan.length, note: '还有未完成的后续里程碑，自动推进至下一项' })
              this._emitEvent('state', this.getSnapshot())
            } else {
              this._pushLog({ kind: 'defer_done', step, note: '本轮刚执行 wait，需先观察下一帧真实画面再确认完成' })
            }
          } else {
            if (terminalAction.a === 'done') {
              // 快慢双速终态核验：多步长程任务宣告 done 时执行按需 low-think 视觉审计（最多 2 次；首次通过零额外开销），拦下漏字/漏行/漏改字段
              const reflectCount = Number(session.reflectCount || 0)
              const hasMultiStepWork = (Array.isArray(session.plan) && session.plan.length >= 2) || step >= 5
              const reflectEnabled = Boolean(cfg.verifyBeforeDone) && hasMultiStepWork &&
                (requireCompletionEvidence || !cfg.maxSteps || step < cfg.maxSteps) &&
                (typeof this.reflectLlmImpl === 'function' || !this.streamImpl)
              const shouldReflect = reflectEnabled && reflectCount < 2
              if (shouldReflect) {
                session.reflectCount = reflectCount + 1
                session.reflectedOnce = true
                const auditedPlan = session.plan
                const auditedPlanIdx = session.planIdx
                const auditedGoal = session.goal
                const audit = await untilCorrection(verifyTaskCompletion({
                  ctx: this.ctx,
                  config: this._routeConfig(cfg),
                  goal: session.goal,
                  claimedSummary: terminalAction.m || '',
                  plan: session.plan,
                  taskNotes: this.state.taskNotes || [],
                  trajectory,
                  uiaText: uiaInfo.text,
                  openWindowsLine,
                  envDiffLine: envDiff.line,
                  jpegBuffer,
                  jpegBase64: cap.jpegBase64,
                  signal: correctionSignal,
                  llmCallImpl: this.reflectLlmImpl,
                }), correctionSignal)
                if (!currentRun()) break
                if (superseded()) {
                  session.reflectCount = reflectCount
                  session.reflectedOnce = reflectCount > 0
                  continue
                }
                this._pushLog({ kind: 'reflect_audit', step, completed: audit.completed, reason: audit.reason, nextFix: audit.nextFix, ms: audit.ms })
                if (requireCompletionEvidence &&
                    (currentCompletionBlocker() || session.goal !== auditedGoal || session.plan !== auditedPlan || session.planIdx !== auditedPlanIdx)) {
                  this._pushLog({ kind: 'completion_basis_changed', step, phase: 'audit' })
                  session.recoveryNotice ||= 'COMPLETION_DEFERRED: New instructions or milestones arrived during the audit. Inspect the current frame before confirming completion.'
                  session.reflectCount = reflectCount
                  continue
                }
                if (audit.ok && audit.completed === false && !signal.aborted) {
                  session.recoveryNotice = `REFLECT_REJECTED_DONE: Final visual audit found the task is NOT complete yet (${audit.reason || 'missing requirement'}). Fix it now: ${audit.nextFix || 'inspect the current screen and complete the missing requirement before emitting done.'}`
                  stuckSteps = 0
                  continue
                }
                if (requireCompletionEvidence && !audit.ok) {
                  this._pushLog({ kind: 'completion_unverified', step, reason: 'audit_unavailable' })
                  this.state.status = 'failed'
                  this.state.summary = '完成审计不可用，任务结果尚未确认'
                  this._sessionCtx = null
                  break
                }
              } else if (requireCompletionEvidence && reflectEnabled) {
                this._pushLog({ kind: 'completion_unverified', step, reason: 'audit_budget_exhausted' })
                this.state.status = 'failed'
                this.state.summary = '完成审计次数已用尽，任务结果尚未确认'
                this._sessionCtx = null
                break
              }
              if (requireCompletionEvidence) {
                const blocker = currentCompletionBlocker()
                if (blocker) {
                  deferUnverifiedDone(blocker)
                  continue
                }
              }
              pendingCompletion = {
                summary: terminalAction.m || '任务已完成',
                memory: {
                  kind: 'completed',
                  ...sanitizeCaptureForMemory(cap),
                  goal: session.goal,
                  actions: executed,
                  notes: this.state.taskNotes,
                },
              }
            } else {
              this.state.status = 'failed'
              this.state.summary = terminalAction.m || '任务无法继续'
              this._sessionCtx = null
            }
            break
          }
        }

        if (checkpointQueued && cfg.maxSteps && step >= cfg.maxSteps) {
          this.state.status = 'failed'
          this.state.summary = checkpointOverBudget === 'wait_over_budget'
            ? '已达到最大步数上限，未执行等待，无法确认界面是否就绪'
            : checkpointOverBudget
            ? '已达到最大步数上限，未执行计划中的界面切换'
            : '已达到最大步数上限，无法在新画面确认动作结果'
          this._sessionCtx = null
          break
        }

        const nextSummary = executed.length ? executed.join(' -> ') : 'no_op'
        trajectory.push(`#${step} [${screenDiffTag}] ${nextSummary}`)
        if (nextSummary === session.lastActionSummary && nextSummary !== 'no_op') {
          repeatActionCount++
        } else {
          repeatActionCount = 1
        }
        session.lastActionSummary = nextSummary
        prevStepActions = executedRaw

        // Fused post-action settle + next-frame prefetch (only attach 1:1 zoom after typing)
        if (!session.forceFreshCapture && executedRaw.length > 0 && (!cfg.maxSteps || step < cfg.maxSteps)) {
          const nextWantZoom = executedRaw.some((a) => a.a === 'type')
          const nextFrame = checkpointFramePromise
            ? await checkpointFramePromise
            : await this._settleAndPrefetchFrame(cfg, correctionSignal, { prevHash: cap.hash, includeZoom: nextWantZoom })
          if (signal.aborted || this._abortController?.signal !== signal) break
          this._prefetched = nextFrame
        }
      }

      if (this._abortController?.signal !== signal) return this.getSnapshot()
      if (!pendingCompletion && (this.state.status === 'running' || this.state.status === 'awaiting_approval')) {
        if (signal.aborted) {
          this.state.status = canResumeAfterPreempt(this.state.preemptReason)
            ? 'paused_takeover'
            : (this.state.preemptReason ? 'preempted' : 'stopped')
          if (!this.state.summary) {
            this.state.summary = this.state.preemptReason ? `已暂停 (${this.state.preemptReason})` : '已取消当前任务'
          }
        } else {
          const unverifiedCompletion = cfg.verifyCompletionEvidence === true || session.needsTypeConfirmation === true
          if (unverifiedCompletion) this.state.status = 'failed'
          else pendingCompletion = { stepLimit: true }
          if (!this.state.summary && cfg.maxSteps) {
            this.state.summary = unverifiedCompletion
              ? `已达到最大步数上限 (${cfg.maxSteps})，任务结果尚未确认`
              : `已达到最大步数上限 (${cfg.maxSteps})`
          }
        }
        if (!pendingCompletion && this.state.status !== 'paused_takeover') this._sessionCtx = null
      }
    } catch (err) {
      if (this._abortController?.signal !== signal) return this.getSnapshot()
      if (signal.aborted) {
        if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
          this.state.status = canResumeAfterPreempt(this.state.preemptReason)
            ? 'paused_takeover'
            : (this.state.preemptReason ? 'preempted' : 'stopped')
        }
      } else {
        this.state.status = 'failed'
        this.state.summary = String(err?.message || err)
        this._sessionCtx = null
        this._pushLog({ kind: 'error', error: this.state.summary })
      }
    } finally {
      takeVoiceFrame?.()
      const isCurrentLoop = this._abortController?.signal === signal
      if (isCurrentLoop) {
        session.voiceCorrectionController = null
        this.state.pendingApproval = null
        this._approvalResolver = null
        const released = await this._releaseNative()
        if (released && pendingCompletion && session.voiceCandidate && !signal.aborted) await session.voiceCandidate.promise
        while (released && pendingCompletion && !signal.aborted && (session.nativeCancel || session.voiceHold)) {
          await (session.nativeCancel || session.voiceHold.promise)
        }
        if (this._abortController?.signal !== signal) return this.getSnapshot()
        // Some exit paths (e.g. unstable captures) pause without preemption.
        // A resumed run must never inherit their recognition barrier.
        session.voiceCandidate?.release()
        if (session.voiceHold && !signal.aborted) this._abortController.abort()
        const unobservedAudio = cfg.voiceInputHold && session.observedVoiceGeneration !== session.voiceGeneration
        if (!released) {
          if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
            this.state.status = 'failed'
            this._sessionCtx = null
          }
          this._warnRelease('disarm')
        } else if (pendingCompletion && !signal.aborted && this.state.status === 'running' &&
                   unobservedAudio && cfg.maxSteps && session.nextStep > cfg.maxSteps) {
          this.state.status = 'failed'
          this.state.summary = '收尾时收到语音，已达到步数上限，任务结果尚未确认'
          this._sessionCtx = null
        } else if (pendingCompletion && !signal.aborted && this.state.status === 'running' &&
                   cfg.voiceMicroTurn && (session.liveVoiceQueue?.length || unobservedAudio) &&
                   (!cfg.maxSteps || session.nextStep <= cfg.maxSteps)) {
          // The guard has already been disarmed. Keep the new intent, but do
          // not silently re-arm across a gap in physical input observation.
          this.state.status = 'paused_takeover'
          this.state.preemptReason = 'voice_during_disarm'
          this.state.summary = '收尾时收到语音，已暂停。点击「继续」后将重新采屏。'
        } else if (pendingCompletion && !signal.aborted && this.state.status === 'running') {
          this._sessionCtx = null
          if (session.liveVoiceQueue?.length) {
            this.state.status = 'failed'
            this.state.summary = '任务收尾时收到新指令，尚未执行，请重新确认'
          } else {
            this.state.status = 'completed'
            if (!pendingCompletion.stepLimit) {
              const { summary, memory, milestoneStep } = pendingCompletion
              this.state.summary = summary
              this._recentCompleted = { goal: session.goal, summary, trajectory: trajectory.slice(-4), endedAt: Date.now() }
              if (memory) this.memory.record({ ...memory, summary })
              if (milestoneStep) this._pushLog({ kind: 'done', step: milestoneStep, summary })
            }
          }
        } else if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
          this.state.status = 'stopped'
          if (!this.state.summary) this.state.summary = '任务已结束'
          this._sessionCtx = null
        }
        if (this.state.status !== 'paused_takeover') {
          this.state.endedAt = Date.now()
        } else if (released && session.unclearDirection) {
          session.directionReady = true
        }
        this._emitEvent('state', this.getSnapshot())
      }
    }

    return this.getSnapshot()
  }

  async _callFastLlm(cfg, turns, signal, onTextDelta) {
    const sysPrompt = getSystemPrompt(this.platform, { dexter: Boolean(cfg.dexterEnabled && cfg.dexterWsUrl) })
    if (this.streamImpl) {
      return this.streamImpl({
        cfg,
        system: sysPrompt,
        turns,
        signal,
        onTextDelta,
      })
    }
    if (cfg.mode === 'external') {
      return streamViaExternalHttp({
        baseUrl: cfg.externalBaseUrl,
        apiKey: cfg.externalApiKey,
        model: cfg.externalModel,
        system: sysPrompt,
        turns,
        maxTokens: cfg.maxTokens,
        temperature: cfg.temperature,
        signal,
        onTextDelta,
      })
    }
    const routedCfg = this._routeConfig(cfg)
    const res = await streamViaDshLlm({
      ctx: this.ctx,
      provider: routedCfg.provider,
      model: routedCfg.model,
      system: sysPrompt,
      turns,
      maxTokens: cfg.maxTokens,
      temperature: cfg.temperature,
      signal,
      onTextDelta,
    })
    if (!signal?.aborted && res?.provider && res?.model) this._resolvedRoute = { provider: res.provider, model: res.model }
    return res
  }

  async _querySingleCrop(crop, targetText, cfg, signal) {
    const cropBuf = Buffer.from(crop.jpegBase64, 'base64')
    const cropTurn = [{
      role: 'user',
      step: 0,
      text: `Click target: ${targetText}\nOutput \`c x y\` now:`,
      jpegBuffer: cropBuf,
      jpegBase64: crop.jpegBase64,
    }]
    let rawText = ''
    try {
      if (this.grounderImpl) {
        const r = await this.grounderImpl({ kind: 'crop_zoom', crop, target: targetText, system: CROP_ZOOM_SYSTEM_PROMPT, signal })
        rawText = typeof r === 'string' ? r : String(r?.text ?? r?.rawText ?? '')
      } else if (cfg.mode === 'external') {
        const r = await streamViaExternalHttp({
          baseUrl: cfg.externalBaseUrl,
          apiKey: cfg.externalApiKey,
          model: cfg.externalModel,
          system: CROP_ZOOM_SYSTEM_PROMPT,
          turns: cropTurn,
          maxTokens: 32,
          temperature: 0,
          signal,
        })
        rawText = r?.text || ''
      } else {
        const routedCfg = this._routeConfig(cfg)
        const r = await streamViaDshLlm({
          ctx: this.ctx,
          provider: routedCfg.provider,
          model: routedCfg.model,
          system: CROP_ZOOM_SYSTEM_PROMPT,
          turns: cropTurn,
          maxTokens: 32,
          temperature: 0,
          signal,
        })
        rawText = r?.text || ''
      }
    } catch {
      return null
    }
    const trimmedRaw = String(rawText || '').trim()
    if (/^(none|not[_\s-]?found|missing|absent)\b/i.test(trimmedRaw)) {
      return { notFound: true }
    }
    const pt = parseGroundingPoint(rawText, { imgW: crop.outWidth || crop.width, imgH: crop.outHeight || crop.height, coordMode: 'auto' })
    if (!pt) return null
    return mapCropNormToScreenNorm(pt.x, pt.y, crop, crop.monitorW || 1920, crop.monitorH || 1080)
  }

  async _refineClickWithCropZoom(coarseX, coarseY, targetText, cfg, signal) {
    const t0 = performance.now()
    if (!this.native?.crop) {
      return { ok: false, x: coarseX, y: coarseY, error: 'native_crop_unavailable', ms: 0 }
    }
    const initSizes = computeAdaptiveCropSizes(this._lastMonitorW || 1920, this._lastMonitorH || 1080, cfg.cropZoomSize || 0)
    const midCrop = await this.native.crop({
      x: coarseX,
      y: coarseY,
      size: initSizes.midCropPx,
      resizeTo: initSizes.midResizeTo,
      quality: 84,
    })
    if (signal?.aborted) return { ok: false, error: 'action_aborted' }
    if (!midCrop?.ok || !midCrop.jpegBase64) {
      return { ok: false, x: coarseX, y: coarseY, error: midCrop?.error || 'crop_failed', ms: +(performance.now() - t0).toFixed(1) }
    }
    const monW = midCrop.monitorW || this._lastMonitorW || 1920
    const monH = midCrop.monitorH || this._lastMonitorH || 1080
    this._lastMonitorW = monW
    this._lastMonitorH = monH

    const pMid = await untilCorrection(this._querySingleCrop(midCrop, targetText, cfg, signal), signal)
    if (signal?.aborted) return { ok: false, error: 'action_aborted' }
    if (pMid?.notFound) {
      return { ok: false, notFoundInCrop: true, x: coarseX, y: coarseY, error: 'target_not_in_crop', ms: +(performance.now() - t0).toFixed(1) }
    }
    if (!pMid) {
      return { ok: false, x: coarseX, y: coarseY, error: 'crop_unparseable', ms: +(performance.now() - t0).toFixed(1) }
    }

    // 防飘移保护：Stage-2 最多允许在裁剪框半宽 45% 内微调，防止失去全局表头上下文时乱跳
    const midJumpPx = Math.hypot(((pMid.x - coarseX) / 1000) * monW, ((pMid.y - coarseY) / 1000) * monH)
    let best = midJumpPx <= Math.max(220, midCrop.width * 0.45) ? pMid : { x: coarseX, y: coarseY }

    // 可选 Stage-3：高分辨率 / 极小图标两级渐进 2× 紧焦精定位（ScreenSpot-Pro 4K/2.5K 实测提分核心）
    if (cfg.progressiveCropZoom !== false) {
      const sizes = computeAdaptiveCropSizes(monW, monH, cfg.cropZoomSize || 0)
      if (sizes.tightCropPx < midCrop.width * 0.85) {
        const tightCrop = await this.native.crop({
          x: best.x,
          y: best.y,
          size: sizes.tightCropPx,
          resizeTo: sizes.tightResizeTo,
          quality: 86,
        }).catch(() => null)
        if (signal?.aborted) return { ok: false, error: 'action_aborted' }
        if (tightCrop?.ok && tightCrop.jpegBase64) {
          const pTight = await untilCorrection(this._querySingleCrop(tightCrop, targetText, cfg, signal), signal)
          if (pTight && !pTight.notFound) {
            const tightJumpPx = Math.hypot(((pTight.x - best.x) / 1000) * monW, ((pTight.y - best.y) / 1000) * monH)
            // Stage-3 紧焦只做小范围精细居中（<=36px），严禁在表格/列表中跨行误跳到相邻同名按钮（如相邻行的 Select/Edit）
            if (tightJumpPx <= Math.min(36, Math.max(24, sizes.tightCropPx * 0.14))) {
              best = pTight
            }
          }
        }
      }
    }

    return { ok: true, x: best.x, y: best.y, ms: +(performance.now() - t0).toFixed(1) }
  }

  async _groundClickWithSystem1(targetText, cap, cfg, signal) {
    if (this.grounderImpl) {
      const r = await this.grounderImpl({ kind: 'system1', target: targetText, cap, cfg, signal })
      if (r && typeof r.x === 'number' && typeof r.y === 'number') {
        return { ok: true, x: r.x, y: r.y, provider: r.provider || 'custom-grounder', ms: r.ms || 0 }
      }
      const pt = parseGroundingPoint(typeof r === 'string' ? r : String(r?.text ?? ''), { imgW: cap.width || 1280, imgH: cap.height || 720 })
      if (pt) return { ok: true, x: pt.x, y: pt.y, provider: 'custom-grounder', ms: 0 }
      return { ok: false, error: 'custom_grounder_failed' }
    }
    if (cfg.grounderEnabled && cfg.grounderBaseUrl) {
      return groundWithExternalModel({
        baseUrl: cfg.grounderBaseUrl,
        apiKey: cfg.grounderApiKey,
        model: cfg.grounderModel,
        jpegBase64: cap.jpegBase64,
        instruction: targetText,
        imgW: cap.width || 1280,
        imgH: cap.height || 720,
        coordMode: cfg.grounderCoordMode || 'auto',
        signal,
      })
    }
    return { ok: false, error: 'grounder_not_configured' }
  }

  async _dispatchNativeAction(act, cap, cfg, signal, isFirstInTurn = true, correctionSignal = signal) {
    const aborted = { ok: false, error: 'action_aborted' }
    if (signal?.aborted) return aborted
    const owner = this._sessionCtx
    const frameGen = cap.frameGen
    // 过期帧校验仅保护本轮首条物理鼠标动作（防思考期间外部弹窗插入）；
    // 本轮前序动作刚改过画面（如选完下拉框再点下方复选框）或用户刚手动审批放行，绝不能用旧 captureTs 自杀！
    const staleGuard = (isFirstInTurn && !act._approvedByUser && cap.captureTs)
      ? { captureTs: cap.captureTs, maxStaleMs: cfg.maxStaleMs || 5000 }
      : {}
    switch (act.a) {
      case 'zoom_click': {
        if (correctionSignal?.aborted) return aborted
        const refined = await this._refineClickWithCropZoom(act.x, act.y, act.m, cfg, correctionSignal)
        if (correctionSignal?.aborted) return aborted
        if (refined.notFoundInCrop) {
          this._pushLog({
            kind: 'crop_zoom_not_found',
            target: act.m,
            coarse: `${act.x},${act.y}`,
            ms: refined.ms || 0,
          })
          return { ok: false, error: 'target_not_in_crop' }
        }
        const fx = refined.ok ? refined.x : act.x
        const fy = refined.ok ? refined.y : act.y
        act._refinedX = fx
        act._refinedY = fy
        const risk = assessActionRisk({ a: 'click', x: fx, y: fy }, cap, { enabled: cfg.safetyBrake })
        if (!risk.safe) {
          return { ok: false, error: `safety_blocked:${risk.category}` }
        }
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{ type: 'ripple', x: fx, y: fy, radius: 22, color: '#06b6d4', label: '精定位', ttlMs: 650 }],
          }).catch(() => {})
        }
        this._pushLog({
          kind: 'crop_zoom_click',
          target: act.m,
          coarse: `${act.x},${act.y}`,
          refined: `${fx},${fy}`,
          ok: refined.ok,
          ms: refined.ms || 0,
        })
        // 刚基于最新原生 1:1 裁切图完成精定位，严禁再用 2~3 秒前的旧 cap.captureTs 触发 stale_frame_changed 误杀
        if (owner?.voiceCandidate && !correctionSignal?.aborted) await owner.voiceCandidate.promise
        if (owner !== this._sessionCtx || correctionSignal?.aborted || signal?.aborted) return aborted
        return this.native.act({
          action: 'click',
          x: fx,
          y: fy,
          button: 'left',
          expectedFrameGen: frameGen,
        })
      }
      case 'ground_click': {
        if (correctionSignal?.aborted) return aborted
        let g
        try {
          g = await untilCorrection(this._groundClickWithSystem1(act.m, cap, cfg, correctionSignal), correctionSignal)
        } catch (err) {
          if (correctionSignal?.aborted) return aborted
          throw err
        }
        if (correctionSignal?.aborted) return aborted
        if (!g.ok) {
          return { ok: false, error: g.error || 'grounder_failed' }
        }
        const risk = assessActionRisk({ a: 'click', x: g.x, y: g.y }, cap, { enabled: cfg.safetyBrake })
        if (!risk.safe) {
          return { ok: false, error: `safety_blocked:${risk.category}` }
        }
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{ type: 'ripple', x: g.x, y: g.y, radius: 22, color: '#a855f7', label: 'S1定位', ttlMs: 650 }],
          }).catch(() => {})
        }
        this._pushLog({
          kind: 'ground_click',
          target: act.m,
          provider: g.provider || 'grounder',
          coord: `${g.x},${g.y}`,
          ms: g.ms || 0,
        })
        if (owner?.voiceCandidate && !correctionSignal?.aborted) await owner.voiceCandidate.promise
        if (owner !== this._sessionCtx || correctionSignal?.aborted || signal?.aborted) return aborted
        return this.native.act({
          action: 'click',
          x: g.x,
          y: g.y,
          button: 'left',
          expectedFrameGen: frameGen,
        })
      }
      case 'pointer': {
        const client = this._ensureDexter(cfg)
        const session = this._sessionCtx
        const isCurrent = () => this._abortController?.signal === signal && this._sessionCtx === session
        const r = await client.runPointer({
          instruction: act.m,
          native: this.native,
          monitor: cap.monitor,
          signal: correctionSignal,
          isCurrent,
          beforePointerInput: cfg.voiceEarlyGuard ? () => session?.voiceCandidate?.promise : undefined,
          maxTicks: cfg.dexterMaxTicks || 40,
          maxWidth: cfg.maxWidth,
          jpegQuality: cfg.jpegQuality,
          showHud: cfg.showOverlayHud !== false,
        })
        if (signal?.aborted || !isCurrent()) return aborted
        checkNativeInput(r, correctionSignal)
        if (correctionSignal?.aborted) return aborted
        this._pushLog({
          kind: 'dexter_pointer',
          instruction: act.m,
          status: r.status,
          ticks: r.ticks,
          medianInferenceMs: r.medianInferenceMs,
          totalMs: r.totalMs,
        })
        return r
      }
      case 'click':
      case 'double_click':
      case 'right_click':
      case 'move':
        if (this.config.showOverlayHud && this.native.overlayDraw && act.a !== 'move') {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{
              type: 'ripple',
              x: act.x,
              y: act.y,
              radius: 22,
              color: act.a === 'right_click' ? '#f59e0b' : '#10b981',
              label: act.a === 'double_click' ? '双击' : (act.a === 'right_click' ? '右键' : ''),
              ttlMs: 650,
            }],
          }).catch(() => {})
        }
        return this.native.act({
          action: act.a,
          x: act.x,
          y: act.y,
          button: act.button || (act.a === 'right_click' ? 'right' : 'left'),
          expectedFrameGen: frameGen,
          ...staleGuard,
        })
      case 'select_option':
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{
              type: 'ripple',
              x: act.x,
              y: act.y,
              radius: 22,
              color: '#06b6d4',
              label: `选:${(act.m || '').slice(0, 12)}`,
              ttlMs: 700,
            }],
          }).catch(() => {})
        }
        return this.native.act({
          action: 'select_option',
          x: act.x,
          y: act.y,
          option: act.m,
          expectedFrameGen: frameGen,
          ...staleGuard,
        })
      case 'drag': {
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{
              type: 'drag',
              x1: act.x1,
              y1: act.y1,
              x2: act.x2,
              y2: act.y2,
              color: '#38bdf8',
              label: '拖拽',
              ttlMs: 850,
            }],
          }).catch(() => {})
        }
        const drag = { started: Date.now() }
        if (owner) owner.nativeDrag = drag
        try {
          return await this.native.act({
            action: 'drag',
            x1: act.x1,
            y1: act.y1,
            x2: act.x2,
            y2: act.y2,
            steps: act.steps || 8,
            expectedFrameGen: frameGen,
            ...staleGuard,
          })
        } finally {
          if (owner?.nativeDrag === drag) owner.nativeDrag = null
        }
      }
      case 'switch_window':
        return this.native.act({
          action: 'switch_window',
          winId: act.winId,
          handle: act.handle || '',
          pid: act.pid || 0,
        })
      case 'scroll':
        return this.native.act({
          action: 'scroll',
          x: act.x,
          y: act.y,
          dy: act.dy,
          dx: act.dx,
          expectedFrameGen: frameGen,
        })
      case 'type':
        return this.native.act({
          action: 'type',
          text: act.t,
          enter: Boolean(act.enter),
          ...(this.platform === 'win32' && cfg.nativeTakeover === true && cap.foreground?.handle
            ? { expectedFgHandle: String(cap.foreground.handle) } : {}),
          expectedFrameGen: frameGen,
        })
      case 'key': {
        const nk = String(act.k || '')
          .toLowerCase()
          .split('+')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((t) => (t === 'control' ? 'ctrl' : (t === 'meta' || t === 'cmd' || t === 'command' || t === 'lwin' ? 'win' : (t === 'return' ? 'enter' : t))))
          .sort()
          .join('+')
        const isCloseKey = nk === 'alt+f4' || nk === 'ctrl+f4' || nk === 'ctrl+w' || nk === 'q+win' || nk === 'w+win'
        const fgGuard = isCloseKey
          ? {
              ...(cap?.foreground?.handle ? { expectedFgHandle: String(cap.foreground.handle) } : {}),
              ...(Number(cap?.foreground?.pid) > 0 ? { expectedFgPid: Number(cap.foreground.pid) } : {}),
            }
          : {}
        const res = await this.native.act({
          action: 'key',
          combo: act.k,
          expectedFrameGen: frameGen,
          ...fgGuard,
        })
        if (signal?.aborted) return aborted
        if (!res?.ok || correctionSignal?.aborted) return res
        // 通用时序防竞态：
        // 1) 保存热键（ctrl+s / cmd+s）后留出落盘缓冲，避免同拍紧跟关闭动作打断写盘；
        // 2) 弹窗/对话框热键（ctrl+g / ctrl+h / ctrl+f / ctrl+o / ctrl+shift+s / f12 等）后自适应等待弹窗就绪（前台切换即早醒），彻底杜绝同批后续 type 敲在弹窗出现前；
        // 3) 地址栏聚焦热键（alt+d / ctrl+l / cmd+l）后短缓冲，防止焦点切换未完成时丢首字符。
        const settle = (ms, smart) => cfg.interruptibleWaits === true
          ? this._waitForUi(ms, smart, correctionSignal)
          : this.native.act({ action: 'wait', ms, smart })
            .catch(err => { if (cfg.nativeTakeover === true) throw err })
            .then(result => checkNativeInput(result, correctionSignal))
        if (nk === 'ctrl+s' || nk === 's+win') {
          await settle(550, false)
        } else if (
          nk === 'ctrl+g' || nk === 'ctrl+f' || nk === 'ctrl+h' || nk === 'ctrl+o' ||
          nk === 'ctrl+n' || nk === 'ctrl+p' || nk === 'ctrl+s+shift' || nk === 'ctrl+n+shift' ||
          nk === 'f12' || nk === 'f+win' || nk === 'g+shift+win' || nk === 'n+win' || nk === 'o+win' || nk === 's+shift+win'
        ) {
          await settle(380, true)
        } else if (nk === 'alt+d' || nk === 'ctrl+l' || nk === 'l+win') {
          await settle(160, false)
        }
        return signal?.aborted ? aborted : res
      }
      case 'wait':
        if (cfg.interruptibleWaits === true) return this._waitForUi(act.ms, true, correctionSignal)
        return this.native.act({ action: 'wait', ms: act.ms })
      default:
        return { ok: false, error: `unsupported action ${act.a}` }
    }
  }

  async _awaitApproval(act, risk, cap, signal, superseded) {
    const session = this._sessionCtx
    const released = await this._releaseNative()
    // Do not change the recording scope while speech is about to be confirmed.
    if (released && !signal?.aborted && session?.voiceCandidate) await session.voiceCandidate.promise
    if (signal?.aborted) return 'abort'
    if (!released) throw new Error('审批前无法确认按键和鼠标按钮已释放，请检查输入状态')
    if (superseded?.()) {
      await this._armGuard(this._sessionCtx?.cfg || this.config, 500, signal)
      return 'skip'
    }

    const approval = {
      id: `apr-${Date.now()}`,
      action: act,
      actionText: formatActionShort(act),
      category: risk.category,
      label: risk.label,
      reason: risk.reason,
      matchedTarget: risk.matchedTarget,
      foreground: cap?.foreground?.title || cap?.foreground?.process || '',
      ts: Date.now(),
    }
    this._voiceApprovalEpoch++
    this.state.status = 'awaiting_approval'
    this.state.pendingApproval = approval
    this.recordSpokenReply(`高危确认：${approval.reason || approval.label || '请确认是否执行'}`, { updateLastPetReply: false })
    this._pushLog({ kind: 'approval_required', ...approval, action: approval.actionText })
    this._emitEvent('approval', approval)
    this._emitEvent('state', this.getSnapshot())

    const decision = await new Promise((resolve) => {
      this._approvalResolver = resolve
      if (signal?.aborted) {
        this._approvalResolver = null
        resolve('abort')
      }
    })

    if (!signal?.aborted && decision !== 'abort') {
      this.state.status = 'running'
      this._emitEvent('state', this.getSnapshot())
      await this._armGuard(this._sessionCtx?.cfg || this.config, 500, signal)
    }
    return decision
  }

  async drawOverlay(payload = {}) {
    if (!this.native?.overlayDraw) return { ok: false, error: 'native overlay unavailable' }
    return this.native.overlayDraw(payload)
  }

  async setAnnotateMode(payload = {}) {
    if (!this.native?.overlayAnnotate) return { ok: false, error: 'native overlay unavailable' }
    this._annotateInteractive = payload.active !== false
    return this.native.overlayAnnotate(payload)
  }

  async clearOverlay(layer = 'all') {
    if (layer === 'all' || layer === 'annotation') {
      this._userAnnotations = []
      this._annotateInteractive = false
      this._syncDesktopPet()
    }
    if (!this.native?.overlayClear) return { ok: true, layer }
    return this.native.overlayClear(layer)
  }

  async getOverlayStatus() {
    if (!this.native?.overlayStatus) {
      return { ok: true, hudCount: 0, annotationCount: this._userAnnotations.length, annotateInteractive: this._annotateInteractive, annotations: this._userAnnotations }
    }
    return this.native.overlayStatus()
  }

  async probeOverlay(payload = {}) {
    if (!this.native?.overlayProbe) return { ok: false, error: 'native overlay unavailable' }
    return this.native.overlayProbe(payload)
  }

  recallMemory(queryOrOpts = {}) {
    return this.memory.recall(queryOrOpts)
  }

  async clearMemory() {
    await this.memory.clear()
    return { ok: true }
  }

  getWatchStatus() {
    return { ...this._watchState }
  }

  startWatch(rule, opts = {}) {
    const cleanRule = String(rule || '').trim()
    if (!cleanRule) return { ok: false, error: '请输入盯屏规则' }
    this.stopWatch()
    const intervalMs = Math.max(50, Math.min(5000, Number(opts.intervalMs) || 1000))
    const autoAct = opts.autoAct !== false
    const minHamming = Math.max(2, Number(opts.minHamming) || 5)
    this._watchState = {
      active: true,
      rule: cleanRule,
      lastHash: '',
      checks: 0,
      triggers: 0,
      lastMessage: '',
      startedAt: Date.now(),
    }
    this._pushLog({ kind: 'watch_started', rule: cleanRule, intervalMs })
    let busy = false

    const tick = async () => {
      if (!this._watchState.active || busy) return
      if (this.state.status === 'running' || this.state.status === 'awaiting_approval') return
      busy = true
      try {
        this._watchState.checks++
        const h = await this.native.fastHash().catch(() => null)
        if (!h?.ok || !h.hash) return
        const prevHash = this._watchState.lastHash
        this._watchState.lastHash = h.hash
        if (!prevHash) return
        if (h.hash === prevHash || (typeof h.hammingDiff === 'number' && h.hammingDiff < minHamming)) {
          return // 画面未变：0 LLM Token 消耗
        }
        const cap = await this.native.capture({
          maxWidth: this.config.maxWidth,
          quality: this.config.jpegQuality,
          includeUia: this.config.includeUia,
          includeGrid: false,
          includeSom: this.config.includeSom !== false,
          includeZoom: false,
          uiaMaxNodes: this.config.uiaMaxNodes,
          uiaBudgetMs: this.config.uiaBudgetMs,
        }).catch(() => null)
        if (!cap?.ok || !this._watchState.active) return
        const uia = formatUiaContext(cap)
        const jpegBuffer = cap.jpegBase64 ? Buffer.from(cap.jpegBase64, 'base64') : null
        const judged = await evaluateWatchCondition({
          ctx: this.ctx,
          config: this.config,
          watchRule: cleanRule,
          uiaText: uia.text,
          jpegBuffer,
          jpegBase64: cap.jpegBase64,
          llmCallImpl: this.watchLlmImpl,
        })
        if (judged.triggered && this._watchState.active) {
          this._watchState.triggers++
          this._watchState.lastMessage = judged.message || cleanRule
          this.recordSpokenReply(judged.message || `盯屏命中：${cleanRule.slice(0, 40)}`)
          this._pushLog({ kind: 'watch_triggered', rule: cleanRule, mode: judged.mode, message: judged.message, goal: judged.goal, ms: judged.ms })
          const triggerPayload = { rule: cleanRule, ...judged }
          this._emitEvent('watch_triggered', triggerPayload)
          this.emit('watch_triggered', triggerPayload)
          this.memory.record({
            kind: 'watch_triggered',
            ...sanitizeCaptureForMemory(cap),
            goal: cleanRule,
            summary: judged.message || judged.goal,
          })
          this._syncDesktopPet()
          if (opts.once !== false) {
            this.stopWatch()
          }
          if (autoAct && judged.mode === 'act' && judged.goal) {
            this.start(judged.goal).catch(() => {})
          }
        }
      } finally {
        busy = false
      }
    }

    // 立即记录首帧基线哈希，避免多等一个完整周期
    tick().catch(() => {})
    this._watchTimer = setInterval(() => { tick().catch(() => {}) }, intervalMs)
    if (typeof this._watchTimer.unref === 'function') this._watchTimer.unref()
    return { ok: true, watch: this.getWatchStatus() }
  }

  stopWatch() {
    if (this._watchTimer) {
      clearInterval(this._watchTimer)
      this._watchTimer = null
    }
    if (this._watchState?.active) {
      this._watchState.active = false
      this._pushLog({ kind: 'watch_stopped', rule: this._watchState.rule, checks: this._watchState.checks, triggers: this._watchState.triggers })
    }
    return { ok: true, watch: this.getWatchStatus() }
  }

  async dispose() {
    this._voiceTargetEpoch++
    this._clearVoiceFrames()
    try { this._prewarmController?.abort() } catch { /* ignore */ }
    this.stopWatch()
    clearTimeout(this._petHoldTimer)
    this.hideDesktopPet()
    try { this.dexter?.close?.() } catch { /* ignore */ }
    try { await this.native.overlayClear?.('all') } catch { /* ignore */ }
    await this.stop('plugin_disposed')
    this.native.off('preempt', this._onPreempt)
    this.native.off?.('pet_action', this._onPetAction)
    this.native.off?.('overlay_annotated', this._onOverlayAnnotated)
    await this.native.dispose()
  }
}
