/**
 * voice-duplex.js —— Layer-1 零依赖全双工语音前端 DSP 与自回声抑制内核
 *
 * 同时兼容 Node.js 服务端/基准测试与 Chromium 浏览器前端（可内联至 client.js）：
 *   1. 16kHz 语音频带二阶 IIR 带通滤波（140Hz 高通去 50/60/100Hz 空调交流嗡声 + 3600Hz 低通去高频嘶声）
 *   2. 自适应房间底噪追踪 + 双阈值 SNR 迟滞 VAD（覆盖远场轻声说话、嘈杂风扇房不锁死、机械键盘瞬态抗误触）
 *   3. 面向 WebRTC 3A + 本地 TTS 播报的双层回声防护：
 *      - Layer A（声学层）：TTS 播报期及 420ms 混响尾音期内动态跟踪扬声器泄露底噪；
 *        残余回声自动抑制，真人洪亮插话在 80–160ms 内立即触发 onTtsBargeIn() 切断播报并无损保首字！
 *      - Layer B（语义/字面层）：isSelfEchoTranscript() 10s 滑动窗 n-gram 相似度过滤漏网回声，
 *        零 LLM 开销，杜绝 AI 听见自己说话造成误审批/误纠偏。
 *   4. 自然句中停顿容忍（480ms 自适应 hangover），避免“打开浏览器…查一下天气”被误斩两段。
 */

function makeBiquadCoeffs(type, fc, sr = 16000, q = 0.7071) {
  const w0 = (2 * Math.PI * fc) / sr
  const cosW0 = Math.cos(w0)
  const sinW0 = Math.sin(w0)
  const alpha = sinW0 / (2 * q)
  let b0, b1, b2, a0, a1, a2
  if (type === 'highpass') {
    b0 = (1 + cosW0) / 2
    b1 = -(1 + cosW0)
    b2 = (1 + cosW0) / 2
    a0 = 1 + alpha
    a1 = -2 * cosW0
    a2 = 1 - alpha
  } else {
    b0 = (1 - cosW0) / 2
    b1 = 1 - cosW0
    b2 = (1 - cosW0) / 2
    a0 = 1 + alpha
    a1 = -2 * cosW0
    a2 = 1 - alpha
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
}

function createBiquadState(c) {
  let z1 = 0
  let z2 = 0
  return (x) => {
    const y = c.b0 * x + z1
    z1 = c.b1 * x - c.a1 * y + z2
    z2 = c.b2 * x - c.a2 * y
    return y
  }
}

export function normalizeEchoText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/<\|[^|>]+\|>/g, '')
    .replace(/[\s，。！？、,.!?;；:："'“”‘’()（）\[\]【】~～—\-…·]+/g, '')
    .trim()
}

function charBigrams(str) {
  const out = new Set()
  if (!str) return out
  if (str.length < 2) {
    out.add(str)
    return out
  }
  for (let i = 0; i < str.length - 1; i++) {
    out.add(str.slice(i, i + 2))
  }
  return out
}

/**
 * Layer-B 服务端自回声抑制：判断刚转写出的文本是否与最近几秒内大肥鱼自己播报的 TTS 高度重合
 */
export function isSelfEchoTranscript(transcript, recentSpoken = [], nowMs = Date.now(), windowMs = 10000) {
  const norm = normalizeEchoText(transcript)
  if (!norm || norm.length < 2 || !Array.isArray(recentSpoken) || recentSpoken.length === 0) {
    return { isEcho: false, score: 0, matchedText: '' }
  }
  const tBigrams = charBigrams(norm)
  let bestScore = 0
  let bestMatch = ''

  for (const item of recentSpoken) {
    const raw = typeof item === 'string' ? item : String(item?.text || '')
    const ts = typeof item === 'object' && item?.ts ? Number(item.ts) : nowMs
    if (Math.abs(nowMs - ts) > windowMs) continue
    const ref = normalizeEchoText(raw)
    if (!ref || ref.length < 2) continue

    if (ref === norm || (norm.length >= 4 && ref.includes(norm))) {
      return { isEcho: true, score: 1, matchedText: raw }
    }
    const rBigrams = charBigrams(ref)
    let inter = 0
    for (const bg of tBigrams) {
      if (rBigrams.has(bg)) inter++
    }
    const contain = inter / Math.max(1, tBigrams.size)
    const jaccard = inter / Math.max(1, tBigrams.size + rBigrams.size - inter)
    const score = Math.max(jaccard, norm.length >= 4 ? contain * 0.92 : 0)
    if (score > bestScore) {
      bestScore = score
      bestMatch = raw
    }
  }

  return {
    isEcho: bestScore >= 0.52,
    score: +bestScore.toFixed(3),
    matchedText: bestScore >= 0.52 ? bestMatch : '',
  }
}

/**
 * 自适应语音频带全双工 VAD 控制器（20ms 帧级 @ 16kHz PCM16）
 */
export function createDuplexVad(opts = {}) {
  const sampleRate = opts.sampleRate || 16000
  const preRollFrames = opts.preRollFrames ?? 15 // 300ms 前置防吞字
  const minSpeechFrames = opts.minSpeechFrames ?? 7 // 140ms 连续语音频带起振（天然抗 18ms 机械键盘敲击）
  const bargeInFrames = opts.bargeInFrames ?? 4 // 80ms 强人声立即打断正在播报的 TTS
  const hangoverFrames = opts.hangoverFrames ?? 24 // 480ms 容忍自然句中换气停顿（340-400ms 不误斩）
  const maxUtteranceFrames = opts.maxUtteranceFrames ?? 1500 // 30s 上限
  const ttsTailMs = opts.ttsTailMs ?? 420 // TTS 播报结束后的房间混响尾音保护窗
  const minAbsFloor = opts.minAbsFloor ?? 0.0055 // 极安静夜间远场轻声也能捕获

  const hp = createBiquadState(makeBiquadCoeffs('highpass', 180, sampleRate, 0.7071))
  const lp = createBiquadState(makeBiquadCoeffs('lowpass', 3600, sampleRate, 0.7071))

  const onSpeechStart = typeof opts.onSpeechStart === 'function' ? opts.onSpeechStart : null
  const onTtsBargeIn = typeof opts.onTtsBargeIn === 'function' ? opts.onTtsBargeIn : null
  const onUtterance = typeof opts.onUtterance === 'function' ? opts.onUtterance : null

  let noiseFloor = opts.initialNoiseFloor ?? 0.004
  let noiseInitFrames = 0
  let preRoll = []
  let speechFrames = []
  let inSpeech = false
  let startedDuringTts = false
  let startFrame = -1
  let voicedCount = 0
  let bargeCount = 0
  let silentCount = 0
  let reVoiceCount = 0
  let lastRms = 0
  let lastBandRms = 0

  // TTS 播报同步状态（支持 WebAudio/WebRTC AEC 之外的二道声学回声门限）
  // 仅在 TTS 有声帧上跟踪扬声器泄露均值，避免 TTS 词间静音把参考底噪拉低导致下个元音误触发
  let ttsSpeaking = false
  let ttsEndedAtMs = -1e9
  let ttsLeakMean = 0.028
  let ttsVoicedFrames = 0

  function setTtsState({ speaking, nowMs = Date.now() } = {}) {
    const next = Boolean(speaking)
    if (ttsSpeaking && !next) {
      ttsEndedAtMs = nowMs
    }
    if (!ttsSpeaking && next) {
      ttsLeakMean = Math.max(noiseFloor * 1.8, 0.028)
      ttsVoicedFrames = 0
      bargeCount = 0
    }
    ttsSpeaking = next
  }

  function pushFrame(frame, frameIdx = 0, nowMs = frameIdx * 20) {
    let rawSq = 0
    let bandSq = 0
    let zcr = 0
    let prevB = 0
    const len = frame.length || 1
    for (let i = 0; i < len; i++) {
      const x = frame[i] / 32768
      rawSq += x * x
      const b = lp(hp(x))
      bandSq += b * b
      if (i > 0 && ((b >= 0 && prevB < 0) || (b < 0 && prevB >= 0))) zcr++
      prevB = b
    }
    const rawRms = Math.sqrt(rawSq / len)
    const bandRms = Math.sqrt(bandSq / len)
    const zcrRate = zcr / len
    lastRms = rawRms
    lastBandRms = bandRms

    // 语音频带能量占比（纯 50/100Hz 交流嗡声经过 180Hz 高通后 bandRatio 极低；人声通常 >0.35）
    const bandRatio = bandRms / (rawRms + 1e-6)
    const inTtsGuard = ttsSpeaking || (nowMs - ttsEndedAtMs) <= ttsTailMs

    // 冷启动前 20 帧（400ms）快速标定环境底噪，随后慢速 EMA 跟踪（嘈杂空调/风扇永不锁死）
    if (!inSpeech && !inTtsGuard) {
      if (noiseInitFrames < 20) {
        noiseFloor = noiseInitFrames === 0 ? Math.max(0.0012, bandRms) : (noiseFloor * 0.8 + Math.max(0.0012, bandRms) * 0.2)
        noiseInitFrames++
      } else if (bandRms < noiseFloor * 2.2) {
        noiseFloor = noiseFloor * 0.96 + Math.max(0.0012, bandRms) * 0.04
      } else {
        // 即使环境底噪突然抬升（如新开了风扇），仍以极慢速率向上收敛防永久锁死
        noiseFloor = noiseFloor * 0.995 + bandRms * 0.005
      }
    }

    // 正常环境双阈值迟滞：起振高、延续低；同时过滤纯超低频嗡声与极高频尖脉冲
    const onsetThresh = Math.max(minAbsFloor, noiseFloor * 2.5)
    const keepThresh = Math.max(minAbsFloor * 0.72, noiseFloor * 1.65)
    const speechLikeSpectrum = bandRatio >= 0.22 && zcrRate <= 0.48

    if (inTtsGuard && !inSpeech) {
      // TTS 播报期间（Double-Talk Detector）：
      // 仅统计 TTS 活跃有声帧均值时，元音峰谷比（voiced crest factor）约 2.3~2.6x；
      // 阈值设为 2.65x 活跃泄露均值（下限 0.095），避免扬声器回声误触发，同时让近场插话 80-160ms 内打断。
      const bargeThresh = Math.max(0.095, ttsLeakMean * 2.65, noiseFloor * 3.5)
      const isStrongHumanBarge = bandRms >= bargeThresh && speechLikeSpectrum

      if (!isStrongHumanBarge) {
        if (ttsSpeaking && bandRms >= Math.max(0.012, noiseFloor * 2.0)) {
          ttsVoicedFrames++
          const alpha = ttsVoicedFrames <= 15 ? 0.18 : 0.06
          ttsLeakMean = Math.max(0.024, ttsLeakMean * (1 - alpha) + bandRms * alpha)
        }
        // 漏积分器衰减：容忍汉语爆破音/辅音偶发 1 帧能量跌落，不清空刚累积的插话计数
        bargeCount = Math.max(0, bargeCount - 1)
        preRoll.push(frame)
        if (preRoll.length > preRollFrames) preRoll.shift()
        return { voiced: false, inSpeech: false, bandRms, noiseFloor, inTtsGuard: true }
      }

      preRoll.push(frame)
      if (preRoll.length > preRollFrames) preRoll.shift()
      // 极强近场语音（>= 1.6x 插话门限）加快收敛，进一步压低打断延迟
      bargeCount += (bandRms >= bargeThresh * 1.6) ? 1.5 : 1
      if (bargeCount >= bargeInFrames) {
        // 真人全双工插话确认！立即切断 TTS 播报并从人类开口起保首字录音
        ttsSpeaking = false
        ttsEndedAtMs = -1e9
        inSpeech = true
        startedDuringTts = true
        silentCount = 0
        reVoiceCount = 0
        bargeCount = 0
        voicedCount = minSpeechFrames
        // 只保留最近 8 帧（160ms）作为保首字 preRoll，避免把前面大段 AI 回声混进用户指令
        const keepPre = preRoll.slice(-8)
        startFrame = Math.max(0, frameIdx - keepPre.length + 1)
        speechFrames = keepPre
        preRoll = []
        if (onTtsBargeIn) onTtsBargeIn({ frameIdx, nowMs, bandRms, ttsLeakMean })
        if (onSpeechStart) onSpeechStart({ frameIdx, nowMs, bargeIn: true })
      }
      return { voiced: true, inSpeech, bandRms, noiseFloor, inTtsGuard: true }
    }

    const voiced = inSpeech
      ? (bandRms >= keepThresh && bandRatio >= 0.18)
      : (bandRms >= onsetThresh && speechLikeSpectrum)

    if (!inSpeech) {
      preRoll.push(frame)
      if (preRoll.length > preRollFrames) preRoll.shift()
      voicedCount = voiced ? voicedCount + 1 : 0
      if (voicedCount >= minSpeechFrames) {
        inSpeech = true
        startedDuringTts = false
        silentCount = 0
        reVoiceCount = 0
        startFrame = Math.max(0, frameIdx - preRoll.length + 1)
        speechFrames = preRoll.slice()
        preRoll = []
        if (onSpeechStart) onSpeechStart({ frameIdx, nowMs, bargeIn: false })
      }
      return { voiced, inSpeech, bandRms, noiseFloor, inTtsGuard: false }
    }

    speechFrames.push(frame)
    if (voiced) {
      // 尾音防瞬态抖动：进入静默尾段（>=40ms）后，需连续 >=2 帧（40ms）语音频带语音才重置静默计数，
      // 避免用户说完话继续敲击机械键盘（单帧 18ms 尖脉冲）反复续命拖长断句
      if (silentCount >= 2) {
        reVoiceCount++
        if (reVoiceCount >= 2) {
          silentCount = 0
          reVoiceCount = 0
        }
      } else {
        silentCount = 0
        reVoiceCount = 0
      }
    } else {
      reVoiceCount = 0
      silentCount++
    }
    const hitMax = speechFrames.length >= maxUtteranceFrames
    if (silentCount >= hangoverFrames || hitMax) {
      const captured = speechFrames
      const endFrame = frameIdx
      const sFrame = startFrame
      const wasDuringTts = startedDuringTts
      speechFrames = []
      inSpeech = false
      startedDuringTts = false
      voicedCount = 0
      silentCount = 0
      reVoiceCount = 0
      startFrame = -1
      if (onUtterance) {
        onUtterance({
          frames: captured,
          startFrame: sFrame,
          endFrame,
          hitMaxFrames: hitMax,
          startedDuringTts: wasDuringTts,
        })
      }
    }

    return { voiced, inSpeech, bandRms, noiseFloor, inTtsGuard: false }
  }

  function flush(frameIdx = 0) {
    if (!inSpeech || speechFrames.length === 0) return false
    const captured = speechFrames
    const sFrame = startFrame
    const wasDuringTts = startedDuringTts
    speechFrames = []
    inSpeech = false
    startedDuringTts = false
    voicedCount = 0
    silentCount = 0
    reVoiceCount = 0
    startFrame = -1
    if (onUtterance) {
      onUtterance({
        frames: captured,
        startFrame: sFrame,
        endFrame: frameIdx,
        hitMaxFrames: false,
        startedDuringTts: wasDuringTts,
      })
    }
    return true
  }

  function getState() {
    return {
      inSpeech,
      ttsSpeaking,
      noiseFloor: +noiseFloor.toFixed(5),
      ttsLeakMean: +ttsLeakMean.toFixed(5),
      lastRms: +lastRms.toFixed(5),
      lastBandRms: +lastBandRms.toFixed(5),
    }
  }

  return { setTtsState, pushFrame, flush, getState }
}
