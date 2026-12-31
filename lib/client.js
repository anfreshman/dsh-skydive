/**
 * client.js —— DSH 浏览器端「极简极速 Skydive 控制台 + 运行期高危审批/急停胶囊」
 *
 * 零构建依赖（直连 DSH ModuleLoader + React）：
 *   1. 在 DSH 设置导航挂载「⚡ Skydive 极速操控」完整控制面板
 *   2. 实时 SSE 订阅毫秒级延迟拆解（采屏 ms / TTFT ms / 执行 ms / 思考字符数）
 *   3. 仅在任务运行中或命中高危刹车时，在页面底部弹出轻量状态/审批条，平时 0 遮挡
 */

window.__ModuleLoader__.load({
  id: 'dsh-skydive',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const ReactDOM = (() => { try { return require('react-dom') } catch { return null } })()
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const API = '/skydive'
    const NS = 'skydive'

    async function api(path, body) {
      try {
        const res = await fetch(API + path, body === undefined ? {} : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        return await res.json()
      } catch (err) {
        return { ok: false, error: String(err?.message ?? '请求失败') }
      }
    }

    /* ============================================================
     * 20ms 帧级能量 VAD + 16kHz PCM16 WAV 编码 + 开口 Barge-in 控制器
     * ============================================================ */
    function encodePcm16Wav(int16Samples, sampleRate = 16000) {
      const dataLen = int16Samples.length * 2
      const buf = new ArrayBuffer(44 + dataLen)
      const view = new DataView(buf)
      const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)) }
      writeStr(0, 'RIFF')
      view.setUint32(4, 36 + dataLen, true)
      writeStr(8, 'WAVE')
      writeStr(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, sampleRate, true)
      view.setUint32(28, sampleRate * 2, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      writeStr(36, 'data')
      view.setUint32(40, dataLen, true)
      let pos = 44
      for (let i = 0; i < int16Samples.length; i++) {
        view.setInt16(pos, int16Samples[i], true)
        pos += 2
      }
      return new Uint8Array(buf)
    }

    function downsampleTo16k(float32, srcRate) {
      if (srcRate === 16000) {
        const out = new Int16Array(float32.length)
        for (let i = 0; i < float32.length; i++) {
          const s = Math.max(-1, Math.min(1, float32[i]))
          out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
        }
        return out
      }
      const ratio = srcRate / 16000
      const outLen = Math.max(1, Math.floor(float32.length / ratio))
      const out = new Int16Array(outLen)
      for (let i = 0; i < outLen; i++) {
        const start = Math.floor(i * ratio)
        const end = Math.min(float32.length, Math.floor((i + 1) * ratio) || start + 1)
        let sum = 0
        for (let j = start; j < end; j++) sum += float32[j]
        const avg = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)))
        out[i] = avg < 0 ? avg * 0x8000 : avg * 0x7fff
      }
      return out
    }

    const voiceController = (() => {
      const TARGET_SR = 16000
      const FRAME_SAMPLES = 320 // 20ms @ 16kHz
      const PRE_ROLL_FRAMES = 15 // 300ms 前置防吞字
      const MIN_SPEECH_FRAMES = 7 // 140ms 连续语音频带起振（天然抗 18ms 机械键盘敲击）
      const BARGE_IN_FRAMES = 4 // 80ms 强近场人声瞬时切断正在播报的 TTS
      const HANGOVER_FRAMES = 24 // 480ms 容忍自然句中换气停顿（340-400ms 不误斩）
      const PREFETCH_AT = HANGOVER_FRAMES - 9 // 仅借用最后 180ms，断句时间不变
      const MAX_UTTERANCE_FRAMES = 1500 // 最长 30s 完整口述指令
      const TTS_TAIL_MS = 420 // TTS 结束后的房间混响尾音保护窗

      // 16kHz 语音频带二阶 Biquad IIR（180Hz 高通去空调/交流嗡声 + 3600Hz 低通去高频嘶声）
      function makeBiquad(type, fc, sr = 16000, q = 0.7071) {
        const w0 = (2 * Math.PI * fc) / sr
        const cosW0 = Math.cos(w0)
        const sinW0 = Math.sin(w0)
        const alpha = sinW0 / (2 * q)
        let b0, b1, b2, a0, a1, a2
        if (type === 'highpass') {
          b0 = (1 + cosW0) / 2; b1 = -(1 + cosW0); b2 = (1 + cosW0) / 2
          a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha
        } else {
          b0 = (1 - cosW0) / 2; b1 = 1 - cosW0; b2 = (1 - cosW0) / 2
          a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha
        }
        const c = { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
        let z1 = 0, z2 = 0
        return (x) => {
          const y = c.b0 * x + z1
          z1 = c.b1 * x - c.a1 * y + z2
          z2 = c.b2 * x - c.a2 * y
          return y
        }
      }

      const listeners = new Set()
      let state = {
        listening: false,
        speaking: false,
        unconfirmedScope: '',
        pressTurn: '',
        pressExpiredScope: '',
        ttsSpeaking: false,
        ttsEnabled: true,
        transcribing: false,
        rms: 0,
        noiseFloor: 0.004,
        threshold: 0.028,
        lastText: '',
        lastReply: '',
        lastIntent: '',
        lastSttMs: 0,
        lastError: '',
      }

      let mediaStream = null
      let audioCtx = null
      let sourceNode = null
      let procNode = null
      let hpFilter = makeBiquad('highpass', 180, TARGET_SR)
      let lpFilter = makeBiquad('lowpass', 3600, TARGET_SR)
      let pendingSamples = []
      let preRoll = []
      let prefix = null
      let speechFrames = []
      let inSpeech = false
      let voicedCount = 0
      let strongFrames = 0
      let lastCandidateAt = 0
      let nextCandidateAt = 0
      let nextPreviewAt = 0
      let candidate = null
      let bargeCount = 0
      let silentCount = 0
      let reVoiceCount = 0
      let noiseFloor = 0.004
      let noiseInitFrames = 0
      let ttsEndedAtMs = -1e9
      let ttsLeakMean = 0.028
      let ttsVoicedFrames = 0
      let lastWarmupTs = 0
      let turnPrefetch = false
      let tailId = ''
      let onsetScope = ''
      let latestSnapshot = null
      let activeRecording = null
      let cancelOnsetRetry = null
      let confirmationTimer
      let pressTimer
      let uploadSequence = 0
      let pendingUploads = 0
      let lastSpokenKey = ''

      // Two strong frames are already buffered. Look for a common period
      // (80–500 Hz at 16 kHz) in both, using mean-free autocorrelation.
      // This is only timing evidence: a beep can also pass this test.
      function hasStablePeriod(a, b, allowPartial = false) {
        if (!a || !b) return false
        function repeats(frame, lag) {
          const n = frame.length - lag
          // A partial frame must still contribute at least 5 ms of pairs.
          if (n < 80) return false
          let x = 0, y = 0, xx = 0, yy = 0, xy = 0
          for (let i = 0; i < n; i++) {
            const u = frame[i], v = frame[i + lag]
            x += u
            y += v
            xx += u * u
            yy += v * v
            xy += u * v
          }
          const energy = (xx - x * x / n) * (yy - y * y / n)
          return energy > 0 && xy - x * y / n >= 0.65 * Math.sqrt(energy)
        }
        for (let lag = 32; lag <= 200; lag++) {
          if (!repeats(b, lag)) continue
          if (repeats(a, lag)) return true
          // A word may start in the last 2 ms of a frame. Test continuity
          // across the boundary at the period found in the second frame.
          // This evidence can buy time, but cannot authorize split onset.
          if (allowPartial) {
            let error = 0, energy = 0
            for (let j = 1; j <= 32; j++) {
              const x = a[a.length - j], y = b[lag - j]
              error += (x - y) * (x - y)
              energy += x * x + y * y
            }
            if (energy > 64 * (0.035 * 32768) ** 2 && error < 0.1 * energy) return true
          }
        }
        return false
      }

      // A single sinusoid satisfies x[n-4] + x[n+4] = c * x[n] for
      // any frequency. Reject a near-perfect fit even for fading beeps.
      // This veto only affects early joining and drag braking, never ordinary onset.
      function differsFromSingleTone(frame) {
        let xx = 0, xy = 0, yy = 0
        for (let i = 4; i < frame.length - 4; i++) {
          const x = frame[i], y = frame[i - 4] + frame[i + 4]
          xx += x * x
          xy += x * y
          yy += y * y
        }
        return xx > 0 && yy - xy * xy / xx > 0.05 * xx
      }

      // Broadband bursts can pass the energy gate. Require short-range
      // correlation in the raw PCM before allowing an early mouse release.
      function correlatedFrame(frame) {
        let power = 0, adjacent = 0, second = 0
        for (let i = 2; i < frame.length; i++) {
          power += frame[i] * frame[i]
          adjacent += frame[i] * frame[i - 1]
          second += frame[i] * frame[i - 2]
        }
        return Math.max(Math.abs(adjacent), Math.abs(second)) > 0.3 * power
      }

      // Two sinusoids satisfy z = a*y + b*x for symmetric sample pairs
      // at lags 8 and 4. Fit each half separately so a gain change in
      // the middle of an alert does not conceal both steady sections.
      function balancedDualTone(frame, matches, capture, allowUnequal = false) {
        const half = FRAME_SAMPLES / 2
        for (let start = 0; start < FRAME_SAMPLES; start += half) {
          let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0
          for (let i = start + 8; i < start + half - 8; i++) {
            const x = frame[i]
            const y = frame[i - 4] + frame[i + 4]
            const z = frame[i - 8] + frame[i + 8]
            xx += x * x
            xy += x * y
            xz += x * z
            yy += y * y
            yz += y * z
            zz += z * z
          }
          const det = xx * yy - xy * xy
          if (!xx || det < 1e-5 * xx * xx) continue
          const a = (xx * yz - xy * xz) / det
          const b = (yy * xz - xy * yz) / det
          // A tiny residual alone also fits a dominant pitch and faint
          // harmonic. Require similar energy in the two components.
          const separation = a * a + 4 * (b + 2)
          // White noise contributes variance from both symmetric pairs
          // and the centre sample. Bound it in PCM units and as a share
          // of the signal so a quiet, irregular frame cannot pass on noise.
          const noise = (half - 16) * (0.0038 * 32768) ** 2 * (2 + 2 * a * a + b * b)
          if (zz - a * yz - b * xz < Math.min(0.03 * xx, noise) &&
              (xy / xx - a / 2) ** 2 < ((matches || capture || allowUnequal) ? 0.16 : 0.04) * separation) {
            if (capture) capture.push([a, b])
            else if (!matches || matches.some(([p, q]) => Math.abs(a - p) < 0.13 && Math.abs(b - q) < 0.2)) return true
          }
        }
        return false
      }

      // Measure a quiet edge in whole milliseconds. A partial frame can
      // hide a shared period when silence starts inside a strong syllable.
      function quietEdge(frame, leading) {
        for (let n = 0; n < FRAME_SAMPLES; n += 16) {
          const start = leading ? n : FRAME_SAMPLES - n - 16
          let energy = 0
          for (let i = start; i < start + 16; i++) energy += frame[i] * frame[i]
          // Only locating an edge, never deciding silence or releasing
          // a held action. Stay below the normal voice floor (0.0055).
          if (energy > 16 * (0.0045 * 32768) ** 2) return n
        }
        return FRAME_SAMPLES
      }

      // Re-slice just the evidence. The recorded PCM and all deadlines
      // remain on the original clock.
      function alignedFrames(start, count, offset) {
        const pcm = new Int16Array(count * FRAME_SAMPLES)
        for (let i = 0; i < count; i++) {
          pcm.set(preRoll[start + i].subarray(offset), i * FRAME_SAMPLES)
          pcm.set(preRoll[start + i + 1].subarray(0, offset), (i + 1) * FRAME_SAMPLES - offset)
        }
        return Array.from({ length: count }, (_, i) => pcm.subarray(i * FRAME_SAMPLES, (i + 1) * FRAME_SAMPLES))
      }

      function frameLevel(frame) {
        let sum = 0
        for (const value of frame) sum += value * value
        return Math.sqrt(sum / frame.length) / 32768
      }

      function alignedPrefix() {
        const tail = quietEdge(preRoll.at(-1), false)
        if (tail >= FRAME_SAMPLES) return false
        // The second strong frame may end just before a pause. On a
        // steep attack, exclude the first 2 ms of the weaker frame.
        const [a, b] = tail >= 32
          ? alignedFrames(preRoll.length - 3, 2, FRAME_SAMPLES - tail)
          : [preRoll.at(-2).subarray(32), preRoll.at(-1)]
        const first = frameLevel(a)
        return first >= 0.035 && frameLevel(b) >= first * (tail >= 32 ? 2 : 3) &&
          differsFromSingleTone(a) && differsFromSingleTone(b) && hasStablePeriod(a, b)
      }

      function alignedReturn(count) {
        const start = preRoll.length - count
        const head = quietEdge(preRoll[start], true)
        // One measured millisecond is enough to shift the evidence.
        // A zero offset provides no edge to align against.
        if (head === 0 || head >= FRAME_SAMPLES) return false
        const frames = alignedFrames(start, count - 1, head)
        const [a, b, c, d, e] = frames
        const [x, y, z, w] = frames.map(frameLevel)
        // Require a sustained decay across the aligned vowel, not a
        // stationary alert tone with an incidental silent leading edge.
        if (!(x > y && y > z && z > w && w >= 0.035 && w <= x / 2) ||
            !frames.every(differsFromSingleTone)) return false
        if (!e && (hasStablePeriod(a, b) || hasStablePeriod(b, c) || hasStablePeriod(c, d))) return true
        // A fading tail may be too quiet to qualify for a sixth voiced
        // frame. Use only its observed samples, never pad it with silence.
        const last = e || preRoll.at(-1).subarray(head)
        if (last.length < 80) return false
        const tail = frameLevel(last)
        if (!(tail >= 0.0055 && tail < 0.035 && tail <= w / 2 && differsFromSingleTone(last))) return false
        if (last.length >= 192) return hasStablePeriod(d, last)
        // A 5–11 ms tail only confirms decay. Look for pitch in two
        // complete capture frames, requiring a 6 dB drop there too.
        const previous = preRoll.at(-2), current = preRoll.at(-1)
        if (strongFrames !== 5 || frameLevel(current) > frameLevel(previous) / 2 ||
            !differsFromSingleTone(previous) || !differsFromSingleTone(current) || !hasStablePeriod(previous, current)) return false
        // A two-tone alert can emerge from noise only in this last pair.
        // Compare the same frames that supplied the periodic evidence.
        const tones = []
        balancedDualTone(previous, null, tones)
        return !tones.length || !balancedDualTone(current, tones)
      }

      function clearCandidate() {
        if (candidate?.retry != null) clearTimeout(candidate.retry)
        candidate = null
      }

      // The same URL preserves the original identity and deadline. Even a
      // duplicate (deferred:false) acknowledges delivery, never release.
      function notifyCandidate(current, issuedAt, scope, brake) {
        const url = API + '/voice/candidate' + current.query + (brake ? '&brake=1' : '')
        const post = () => fetch(url, { method: 'POST' })
        const enabled = () => latestSnapshot?.config?.voiceDragBrakeRetry === true &&
          latestSnapshot.config.voiceDragBrake === true && latestSnapshot.config.voiceEarlyGuard === true
        if (!brake || !enabled()) {
          post().catch(() => {})
          return
        }
        current.retry = setTimeout(() => {
          current.retry = null
          const age = Date.now() - issuedAt
          if (candidate !== current || scope !== onsetScope || !enabled() || !state.listening ||
              state.speaking || latestSnapshot.voiceInputPending || latestSnapshot.pendingApproval ||
              age < 0 || age >= (current.tonal ? 420 : 200)) return
          post().catch(() => {})
        }, 40)
        post().then(res => {
          if (res.ok && candidate === current && current.retry != null) {
            clearTimeout(current.retry)
            current.retry = null
          }
        }).catch(() => {})
      }

      // One optional follow-up per candidate. Losing it leaves the original
      // deadline intact. Never infer silence from missing audio callbacks.
      function trackCandidate(nowMs, enabled, voiced, quiet) {
        if (!candidate) return
        const age = nowMs - lastCandidateAt
        if (!enabled || age < 0 || age >= (candidate.tonal ? 420 : 200)) {
          clearCandidate()
          return
        }
        if (!voiced) candidate.gap = true
        // At the end of the window there may only be time for one strong
        // frame before expiry. This can extend a delay, never start recording.
        // Use elapsed time independently of the strict silence test. Even
        // soft room noise or a third voiced frame rules out early release.
        const lateReturn = age >= 150 && strongFrames === 1
        if (candidate.silence >= 0) candidate.silence = quiet ? candidate.silence + 1 : -1
        let event
        if (candidate.gap && (voicedCount === 2 || lateReturn)) {
          event = 'resume'
          // Don't send a second candidate into an active extended wait and
          // consume its cooldown while the server cannot accept it.
          nextCandidateAt = lastCandidateAt + (candidate.tonal ? 460 : 340)
        }
        // Check wall time too. One audio callback can deliver multiple frames.
        // A 240 ms pause spans twelve frames. Wait for the next frame
        // before treating the pause as silence instead of a returning word.
        else if (candidate.silence >= (candidate.tonal ? 13 : 9) && age >= (candidate.tonal ? 260 : 180)) event = 'end'
        else return
        fetch(API + '/voice/candidate/' + event + candidate.query, { method: 'POST' }).catch(() => {})
        if (event === 'end') prefix = null
        clearCandidate()
      }

      function syncRecording({ turn, scope }, cancel = false) {
        fetch(API + '/pet/sync', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ voiceOnset: { turn, scope, cancel } }),
        }).catch(() => {})
      }

      function clearConfirmation() {
        clearTimeout(confirmationTimer)
        state.unconfirmedScope = ''
      }

      function clearPress() {
        clearTimeout(pressTimer)
        state.pressTurn = ''
      }

      function notifyOnset(nowMs, joined = false, press = false) {
        if (onsetScope) {
          const nonce = window.crypto?.randomUUID?.() || Math.random().toString(36).slice(2) || '0'
          const scope = onsetScope
          const turn = 'v2_' + nowMs + '_' + (press ? 'press-' : '') + nonce
          const query = '?turn=' + turn + '&scope=' + encodeURIComponent(scope) + (joined ? '&joined=1' : '')
          const recording = { turn, scope, query, backup: false }
          activeRecording = recording
          if (press) {
            state.pressTurn = turn
            pressTimer = setTimeout(() => {
              if (activeRecording !== recording || state.pressTurn !== turn) return
              clearPress()
              clearConfirmation()
              cancelOnsetRetry?.()
              activeRecording = null
              state.pressExpiredScope = scope
              cancelRecording(recording)
              emit()
            }, 4000)
          }
          // Allow both 80ms attempts and one more interval for the state
          // stream. A transport acknowledgement never proves a pause.
          confirmationTimer = setTimeout(() => {
            // An earlier recording can still be processing. Remember this
            // deadline underneath its status in case that hold ends first.
            if (activeRecording !== recording || scope !== onsetScope) return
            state.unconfirmedScope = scope
            emit()
          }, 240)
          // One normal retry, then one metadata-only sync if the route stays
          // unavailable. No partial audio or transcript ever leaves this path.
          const post = async () => {
            const res = await fetch(API + '/voice/onset' + query, { method: 'POST' })
            if (!res.ok) return false
            const reply = await res.json()
            // held:false is a valid reply to a duplicate. Only the engine's
            // snapshot can confirm a pause to the user.
            return reply?.ok === true && typeof reply.held === 'boolean'
          }
          let timer, attempts = 0
          const cancel = () => {
            clearTimeout(timer)
            if (cancelOnsetRetry === cancel) cancelOnsetRetry = null
          }
          const attempt = () => {
            if (cancelOnsetRetry !== cancel) return
            clearTimeout(timer)
            if (activeRecording !== recording || onsetScope !== scope) return cancel()
            if (attempts === 2) {
              cancel()
              recording.backup = true
              syncRecording(recording)
              return
            }
            const current = ++attempts
            // A late failure from an earlier request cannot advance the timer.
            const retry = () => { if (attempts === current) attempt() }
            timer = setTimeout(retry, 80)
            post().then(acknowledged => acknowledged ? cancel() : retry(), retry)
          }
          cancelOnsetRetry = cancel
          attempt()
        } else if (!turnPrefetch && nowMs - lastWarmupTs >= 900) {
          lastWarmupTs = nowMs
          fetch(API + '/voice/warmup', { method: 'POST' }).catch(() => {})
        }
      }

      function cancelRecording(recording) {
        if (!recording) return
        fetch(API + '/voice/onset' + recording.query + '&cancel=1', { method: 'POST' }).catch(() => {})
        if (recording.backup) syncRecording(recording, true)
      }

      function startSpeech(nowMs, joined = false) {
        // The press reserved this exact upload. Don't start a second hold
        // when speech arrives, even if its acknowledgement is still in flight.
        state.speaking = true
        state.pressExpiredScope = ''
        if (state.pressTurn && activeRecording?.turn === state.pressTurn) {
          clearPress()
          if (joined) activeRecording.query += '&joined=1'
        } else notifyOnset(nowMs, joined)
        emit()
      }

      function pressScope() {
        return state.listening && !state.speaking && !state.transcribing && !state.unconfirmedScope &&
          !activeRecording && !state.pressExpiredScope && latestSnapshot?.voicePressEnabled === true &&
          !latestSnapshot.voiceInputPending && !latestSnapshot.voicePressTurn && !latestSnapshot.pendingApproval
          ? onsetScope : ''
      }

      function cancelTail() {
        if (!tailId) return
        fetch(API + '/voice/warmup?phase=cancel&turn=' + tailId, { method: 'POST' }).catch(() => {})
        tailId = ''
      }

      function emit() {
        const snap = { ...state }
        for (const fn of listeners) {
          try { fn(snap) } catch {}
        }
      }

      function cancelTts() {
        if (state.ttsSpeaking) {
          state.ttsSpeaking = false
          ttsEndedAtMs = Date.now()
          emit()
        }
        try {
          if (typeof window !== 'undefined' && window.speechSynthesis) {
            window.speechSynthesis.cancel()
          }
        } catch {}
      }

      function speakReply(text, { dedupeKey = '' } = {}) {
        const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim()
        if (!clean || !state.ttsEnabled) return false
        const key = dedupeKey || clean
        if (key === lastSpokenKey) return false
        lastSpokenKey = key
        if (typeof window === 'undefined' || !window.speechSynthesis || typeof SpeechSynthesisUtterance !== 'function') {
          return false
        }
        try {
          window.speechSynthesis.cancel()
          const utt = new SpeechSynthesisUtterance(clean.slice(0, 120))
          utt.lang = 'zh-CN'
          utt.rate = 1.12
          const voices = window.speechSynthesis.getVoices?.() || []
          const zhVoice = voices.find((v) => /zh[-_]CN/i.test(v.lang) && /Xiaoyi|Xiaoxiao|Tingting|Mei|Natural/i.test(v.name))
            || voices.find((v) => /zh/i.test(v.lang))
          if (zhVoice) utt.voice = zhVoice
          utt.onstart = () => {
            ttsLeakMean = Math.max(noiseFloor * 1.8, 0.028)
            ttsVoicedFrames = 0
            bargeCount = 0
            state.ttsSpeaking = true
            emit()
          }
          const onEnd = () => {
            if (state.ttsSpeaking) {
              state.ttsSpeaking = false
              ttsEndedAtMs = Date.now()
              emit()
            }
          }
          utt.onend = onEnd
          utt.onerror = onEnd
          // 立即标记保护态，防起音首帧抢先误触发
          ttsLeakMean = Math.max(noiseFloor * 1.8, 0.028)
          ttsVoicedFrames = 0
          bargeCount = 0
          state.ttsSpeaking = true
          emit()
          window.speechSynthesis.speak(utt)
          return true
        } catch {
          state.ttsSpeaking = false
          return false
        }
      }

      async function sendUtteranceWav(frames) {
        clearConfirmation()
        cancelOnsetRetry?.()
        const id = tailId
        const recording = activeRecording
        activeRecording = null
        tailId = ''
        const sequence = ++uploadSequence
        const totalLen = frames.reduce((s, f) => s + f.length, 0)
        const merged = new Int16Array(totalLen)
        let off = 0
        for (const f of frames) { merged.set(f, off); off += f.length }
        const wav = encodePcm16Wav(merged, TARGET_SR)

        pendingUploads++
        state.transcribing = true
        state.lastError = ''
        emit()
        try {
          const res = await fetch(API + '/voice/utterance' + (recording?.query || (id ? '?turn=' + id : '')), {
            method: 'POST',
            headers: { 'content-type': 'audio/wav' },
            body: wav,
          })
          const data = await res.json()
          if (!data?.ok || data.intent === 'stale_voice') cancelRecording(recording)
          if (sequence !== uploadSequence || data?.intent === 'stale_voice') return
          if (!data?.ok) {
            state.lastError = data?.error || '语音转写失败'
          } else {
            state.lastText = data.text || ''
            state.lastReply = data.reply || ''
            state.lastIntent = data.intent || ''
            state.lastSttMs = data.stt?.sttMs || 0
            if (data.reply && state.ttsEnabled && state.listening && data.intent !== 'self_echo') {
              speakReply(data.reply, { dedupeKey: `${data.reply}@${Math.floor(Date.now() / 4000)}` })
            }
          }
        } catch (err) {
          cancelRecording(recording)
          if (sequence === uploadSequence) state.lastError = String(err?.message ?? '语音上传失败')
        } finally {
          state.transcribing = --pendingUploads > 0
          emit()
        }
      }

      function process20msFrame(frame) {
        let rawSq = 0
        let bandSq = 0
        let zcr = 0
        let prevB = 0
        const len = frame.length || 1
        for (let i = 0; i < len; i++) {
          const x = frame[i] / 32768
          rawSq += x * x
          const b = lpFilter(hpFilter(x))
          bandSq += b * b
          if (i > 0 && ((b >= 0 && prevB < 0) || (b < 0 && prevB >= 0))) zcr++
          prevB = b
        }
        const rawRms = Math.sqrt(rawSq / len)
        const bandRms = Math.sqrt(bandSq / len)
        const zcrRate = zcr / len
        const bandRatio = bandRms / (rawRms + 1e-6)
        const nowMs = Date.now()
        state.rms = +bandRms.toFixed(4)

        const inTtsGuard = state.ttsSpeaking || (nowMs - ttsEndedAtMs) <= TTS_TAIL_MS

        // 自适应房间底噪追踪（嘈杂空调/风扇不锁死，安静远场轻声也能灵敏捕获）
        if (!inSpeech && !inTtsGuard) {
          if (noiseInitFrames < 20) {
            noiseFloor = noiseInitFrames === 0 ? Math.max(0.0012, bandRms) : (noiseFloor * 0.8 + Math.max(0.0012, bandRms) * 0.2)
            noiseInitFrames++
          } else if (bandRms < noiseFloor * 2.2) {
            noiseFloor = noiseFloor * 0.96 + Math.max(0.0012, bandRms) * 0.04
          } else {
            noiseFloor = noiseFloor * 0.995 + bandRms * 0.005
          }
          state.noiseFloor = +noiseFloor.toFixed(5)
        }

        // 用户阈值仅作为灵敏度微调下限（默认 0.028 对应自适应下限 0.0055，避免远场轻声被旧静态阈值截断）
        const minAbsFloor = state.threshold <= 0.015 ? Math.max(0.004, state.threshold) : 0.0055
        const onsetThresh = Math.max(minAbsFloor, noiseFloor * 2.5)
        const keepThresh = Math.max(minAbsFloor * 0.72, noiseFloor * 1.65)
        const speechLikeSpectrum = bandRatio >= 0.22 && zcrRate <= 0.48

        if (inTtsGuard && !inSpeech) {
          strongFrames = 0
          clearCandidate()
          prefix = null
          if (preRoll.length > PRE_ROLL_FRAMES) preRoll = preRoll.slice(-PRE_ROLL_FRAMES)
          const bargeThresh = Math.max(0.095, ttsLeakMean * 2.65, noiseFloor * 3.5)
          const isStrongHumanBarge = bandRms >= bargeThresh && speechLikeSpectrum
          if (!isStrongHumanBarge) {
            if (state.ttsSpeaking && bandRms >= Math.max(0.012, noiseFloor * 2.0)) {
              ttsVoicedFrames++
              const alpha = ttsVoicedFrames <= 15 ? 0.18 : 0.06
              ttsLeakMean = Math.max(0.024, ttsLeakMean * (1 - alpha) + bandRms * alpha)
            }
            bargeCount = Math.max(0, bargeCount - 1)
            preRoll.push(frame)
            if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift()
            return
          }
          preRoll.push(frame)
          if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift()
          bargeCount += (bandRms >= bargeThresh * 1.6) ? 1.5 : 1
          if (bargeCount >= BARGE_IN_FRAMES) {
            // 全双工真人插话确认：毫秒级切断 TTS 播报，保留最近 160ms 首字开录！
            cancelTts()
            ttsEndedAtMs = -1e9
            inSpeech = true
            silentCount = 0
            reVoiceCount = 0
            bargeCount = 0
            voicedCount = MIN_SPEECH_FRAMES
            speechFrames = preRoll.slice(-8)
            preRoll = []
            startSpeech(nowMs)
          }
          return
        }

        const voiced = inSpeech
          ? (bandRms >= keepThresh && bandRatio >= 0.18)
          : (bandRms >= onsetThresh && speechLikeSpectrum)

        if (!inSpeech) {
          preRoll.push(frame)
          voicedCount = voiced ? voicedCount + 1 : 0
          // Two strong frames can delay a queued action but cannot by
          // themselves start recording, transcription or replanning.
          const candidateEnabled = onsetScope && latestSnapshot?.config?.voiceEarlyGuard === true
          // Keep the start of an interrupted word until confirmed onset.
          // Cap both elapsed time and buffered audio (at most six voiced
          // frames before confirmation plus 21 frames of candidate time).
          const age = nowMs - lastCandidateAt
          if (prefix) {
            prefix.frames++
            if (!candidateEnabled || age < 0 || age > 420 || prefix.frames > MIN_SPEECH_FRAMES - 1 + 21) prefix = null
          }
          strongFrames = candidateEnabled && voiced && bandRms >= Math.max(0.035, onsetThresh * 1.6)
            ? strongFrames + 1 : 0
          // A voiced lead-in followed by one strong frame can buy time for
          // the next frame. Do not change the VAD, pre-roll or full candidate.
          if (strongFrames === 1 && voicedCount >= 2 && voicedCount < MIN_SPEECH_FRAMES - 1 &&
              nowMs >= nextCandidateAt && nowMs >= nextPreviewAt &&
              latestSnapshot.voiceCandidatePreviewEnabled === true) {
            nextPreviewAt = nowMs + 300
            const id = window.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)
            fetch(API + '/voice/candidate?profile=preview&at=' + nowMs +
              '&scope=' + encodeURIComponent(onsetScope) + '&id=' + id, { method: 'POST' }).catch(() => {})
          }
          let latePeriod = false
          // Only the separate split-onset experiment can join two voiced
          // runs. Allow a single gap, at least 3 + 4 voiced frames, with
          // periodic evidence on both sides and a strong returning frame.
          if (prefix?.split) {
            if (!voiced) {
              if (prefix.firstFrames < 3 || prefix.returned || ++prefix.gap > 12) prefix.split = false
            } else if (!prefix.gap) {
              // The first run can continue beyond the two strong candidate
              // frames. Freeze its length and end time only when it breaks.
              prefix.firstFrames = voicedCount
              prefix.lastVoicedAt = nowMs
            } else if (prefix.gap) {
              // Twelve missing frames plus the returning frame take 260 ms.
              // Allow a frame of scheduling jitter, never a 13th gap frame.
              if (!prefix.returned && nowMs - prefix.lastVoicedAt > 280) prefix.split = false
              prefix.returned = true
              if (strongFrames) prefix.strong = true
              if (voicedCount >= 2 && voicedCount <= 4 && !prefix.periodic) {
                prefix.periodic = hasStablePeriod(preRoll[preRoll.length - 2], frame)
              }
              // A changing pitch can settle just as the syllable fades.
              // Retry only on a decaying run of four strong frames that
              // falls back to ordinary voice, at least 6 dB down in one
              // frame. Steady or rising tones cannot earn this retry.
              if (voicedCount === 1) prefix.fading = true
              else if (bandRms >= prefix.returnRms) prefix.fading = false
              if (voicedCount === 4 && strongFrames === 4 && prefix.fading && !prefix.periodic) {
                prefix.retryBelow = bandRms / 2
              }
              prefix.returnRms = bandRms
              if (voicedCount === 5 && !strongFrames && prefix.retryBelow && bandRms <= prefix.retryBelow) {
                const previous = preRoll[preRoll.length - 2]
                latePeriod = hasStablePeriod(previous, frame) &&
                  differsFromSingleTone(previous) && differsFromSingleTone(frame)
              }
            }
          }
          trackCandidate(nowMs, candidateEnabled, voiced, rawRms < 0.002 && bandRms < 0.002)
          if (strongFrames === 2 && voicedCount < MIN_SPEECH_FRAMES && nowMs >= nextCandidateAt) {
            lastCandidateAt = nowMs
            const id = window.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)
            const previous = preRoll[preRoll.length - 2]
            const v2 = latestSnapshot.voiceCandidateVersion === 2
            const allowSplit = v2 && latestSnapshot.voiceSplitOnsetEnabled === true
            const regular = allowSplit && hasStablePeriod(previous, frame)
            const aligned = allowSplit && !regular && voicedCount >= 3 && alignedPrefix()
            const split = regular || aligned
            const tonal = v2 && (split || hasStablePeriod(previous, frame, true))
            nextCandidateAt = nowMs + (tonal ? 420 : 300)
            prefix = latestSnapshot.voiceCandidateVersion === 2 ? {
              frames: voicedCount, gap: 0,
              firstFrames: voicedCount, lastVoicedAt: nowMs,
              split, aligned,
            } : null
            const query = '?at=' + nowMs + '&scope=' + encodeURIComponent(onsetScope) + '&id=' + id +
              (tonal ? '&profile=tonal' : '')
            candidate = { query, tonal, gap: false, silence: voicedCount === 2 ? 0 : -1 }
            // A beep may justify delaying queued actions. Dropping an item
            // is harder to undo, so require richer audio for that path.
            const brake = latestSnapshot.config.voiceDragBrake === true &&
              correlatedFrame(frame) && differsFromSingleTone(frame) && !balancedDualTone(frame, null, null, true)
            notifyCandidate(candidate, nowMs, onsetScope, brake)
          }
          const capacity = Math.max(PRE_ROLL_FRAMES, prefix?.frames || 0)
          if (preRoll.length > capacity) preRoll.splice(0, preRoll.length - capacity)
          // Always check the second and third frames of the return.
          const returnStart = preRoll.length - voicedCount
          let splitOnset = false
          if (prefix?.split && prefix.strong && latestSnapshot.voiceSplitOnsetEnabled === true) {
            if (!prefix.aligned && ((voicedCount === 4 && prefix.periodic) || latePeriod)) {
              splitOnset = differsFromSingleTone(preRoll[returnStart + 1]) && differsFromSingleTone(preRoll[returnStart + 2])
            }
            if (!splitOnset && (voicedCount === 5 || voicedCount === 6)) {
              splitOnset = alignedReturn(voicedCount)
            }
            // Apply the veto to every early path, including late pitch.
            // Seven consecutive frames still use ordinary voice onset.
            if (splitOnset && (
              (balancedDualTone(preRoll[returnStart + 1]) && balancedDualTone(preRoll[returnStart + 2])) ||
              (balancedDualTone(preRoll.at(-2)) && balancedDualTone(frame))
            )) splitOnset = false
            // A level change can make a real alert look unbalanced. For the
            // supplement, require matching recurrence coefficients in both
            // the initial burst and the returning burst.
            if (splitOnset && prefix.gap >= 1 && returnStart - prefix.gap >= 2) {
              const cut = returnStart - prefix.gap
              const initial = []
              balancedDualTone(preRoll[cut - 2], null, initial)
              balancedDualTone(preRoll[cut - 1], null, initial)
              if (initial.length &&
                  balancedDualTone(preRoll[returnStart + 1], initial) &&
                  balancedDualTone(preRoll[returnStart + 2], initial)) splitOnset = false
            }
          }
          if (voicedCount >= MIN_SPEECH_FRAMES || splitOnset) {
            prefix = null
            strongFrames = 0
            clearCandidate()
            inSpeech = true
            silentCount = 0
            reVoiceCount = 0
            speechFrames = preRoll.slice()
            preRoll = []
            startSpeech(nowMs, splitOnset)
          }
          return
        }

        speechFrames.push(frame)
        if (voiced) {
          if (silentCount >= 2) {
            reVoiceCount++
            if (reVoiceCount >= 2) {
              cancelTail()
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
          if (!activeRecording && turnPrefetch && silentCount === PREFETCH_AT && speechFrames.length < MAX_UTTERANCE_FRAMES) {
            const nonce = window.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)
            tailId = 'v1_' + Date.now() + '_' + nonce
            fetch(API + '/voice/warmup?phase=tail&turn=' + tailId, { method: 'POST' }).catch(() => {})
          }
        }
        if (silentCount >= HANGOVER_FRAMES || speechFrames.length >= MAX_UTTERANCE_FRAMES) {
          const captured = speechFrames
          speechFrames = []
          inSpeech = false
          voicedCount = 0
          silentCount = 0
          reVoiceCount = 0
          state.speaking = false
          emit()
          sendUtteranceWav(captured)
        }
      }

      let lastMeterEmit = 0
      function onAudioProcess(ev) {
        if (!state.listening) return
        const input = ev.inputBuffer.getChannelData(0)
        const pcm16 = downsampleTo16k(input, audioCtx?.sampleRate || 48000)
        for (let i = 0; i < pcm16.length; i++) pendingSamples.push(pcm16[i])
        while (pendingSamples.length >= FRAME_SAMPLES) {
          const frame = new Int16Array(pendingSamples.splice(0, FRAME_SAMPLES))
          process20msFrame(frame)
        }
        const now = Date.now()
        if (now - lastMeterEmit >= 120) {
          lastMeterEmit = now
          emit()
        }
      }

      return {
        getState: () => ({ ...state }),
        pressScope,
        pressToSteer(scope = onsetScope) {
          if (!scope || pressScope() !== scope) return false
          notifyOnset(Date.now(), false, true)
          emit()
          return true
        },
        setVoiceSnapshot(snapshot) {
          // Both the pet and console receive events as well as HTTP responses.
          // Reuse the newest server snapshot if a slower response lost the race.
          if (latestSnapshot?.snapshotSeq > (snapshot?.snapshotSeq ?? 0)) return latestSnapshot
          latestSnapshot = snapshot
          if (onsetScope !== (snapshot?.voiceOnsetScope || '')) {
            onsetScope = snapshot?.voiceOnsetScope || ''
            cancelOnsetRetry?.()
            if (state.pressTurn || state.pressExpiredScope) {
              if (state.pressTurn) {
                clearPress()
                clearConfirmation()
                cancelRecording(activeRecording)
                activeRecording = null
              }
              state.pressExpiredScope = ''
              emit()
            }
            strongFrames = 0
            lastCandidateAt = 0
            nextCandidateAt = 0
            nextPreviewAt = 0
            clearCandidate()
            prefix = null
            if (!inSpeech) {
              // Never count or upload a previous task's partial onset. An
              // established recording retains its original scope until sent.
              voicedCount = 0
              bargeCount = 0
              preRoll = []
              pendingSamples = []
            }
          }
          if (state.pressTurn && snapshot.voicePressTurn === state.pressTurn) {
            const warned = state.unconfirmedScope
            clearConfirmation()
            if (warned) emit()
          }
          if (activeRecording && activeRecording.scope !== onsetScope) {
            const warned = state.unconfirmedScope
            clearConfirmation()
            if (warned) emit()
          }
          this.setTurnPrefetch(snapshot?.config?.voiceTurnPrefetch)
          return snapshot
        },
        setTurnPrefetch(enabled) {
          turnPrefetch = enabled === true
          if (!turnPrefetch) cancelTail()
        },
        setTtsEnabled(enabled) {
          state.ttsEnabled = Boolean(enabled)
          if (!state.ttsEnabled) cancelTts()
          emit()
        },
        speakReply,
        cancelTts,
        flushNow() {
          if (!inSpeech || speechFrames.length === 0) return false
          const captured = speechFrames
          speechFrames = []
          inSpeech = false
          voicedCount = 0
          silentCount = 0
          reVoiceCount = 0
          state.speaking = false
          emit()
          sendUtteranceWav(captured)
          return true
        },
        setThreshold(th) {
          const n = Number(th)
          if (Number.isFinite(n) && n >= 0.004 && n <= 0.2) {
            state.threshold = n
            emit()
          }
        },
        subscribe(fn) {
          listeners.add(fn)
          fn({ ...state })
          return () => listeners.delete(fn)
        },
        async start(threshold) {
          if (state.listening) return { ok: true }
          if (threshold) this.setThreshold(threshold)
          if (!navigator?.mediaDevices?.getUserMedia) {
            state.lastError = '当前浏览器环境不支持麦克风 API'
            emit()
            return { ok: false, error: state.lastError }
          }
          try {
            mediaStream = await navigator.mediaDevices.getUserMedia({
              audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            })
            const AC = window.AudioContext || window.webkitAudioContext
            audioCtx = new AC()
            sourceNode = audioCtx.createMediaStreamSource(mediaStream)
            procNode = audioCtx.createScriptProcessor(1024, 1, 1)
            procNode.onaudioprocess = onAudioProcess
            sourceNode.connect(procNode)
            procNode.connect(audioCtx.destination)

            hpFilter = makeBiquad('highpass', 180, TARGET_SR)
            lpFilter = makeBiquad('lowpass', 3600, TARGET_SR)
            pendingSamples = []
            preRoll = []
            speechFrames = []
            inSpeech = false
            strongFrames = 0
            voicedCount = 0
            bargeCount = 0
            silentCount = 0
            reVoiceCount = 0
            noiseFloor = 0.004
            noiseInitFrames = 0
            state.listening = true
            state.speaking = false
            state.lastError = ''
            emit()
            return { ok: true }
          } catch (err) {
            state.lastError = `麦克风启动失败: ${String(err?.message ?? err)}`
            emit()
            return { ok: false, error: state.lastError }
          }
        },
        stop() {
          clearPress()
          state.pressExpiredScope = ''
          clearConfirmation()
          cancelOnsetRetry?.()
          cancelRecording(activeRecording)
          activeRecording = null
          cancelTail()
          uploadSequence++
          cancelTts()
          state.listening = false
          state.speaking = false
          state.rms = 0
          inSpeech = false
          strongFrames = 0
          clearCandidate()
          prefix = null
          voicedCount = 0
          bargeCount = 0
          silentCount = 0
          reVoiceCount = 0
          pendingSamples = []
          preRoll = []
          speechFrames = []
          try { procNode?.disconnect() } catch {}
          try { sourceNode?.disconnect() } catch {}
          try { audioCtx?.close() } catch {}
          try { mediaStream?.getTracks?.().forEach((t) => t.stop()) } catch {}
          procNode = null
          sourceNode = null
          audioCtx = null
          mediaStream = null
          emit()
        },
      }
    })()

    const STATUS_META = {
      idle: { label: '待命', color: '#64748b', bg: '#f1f5f9' },
      running: { label: '极速执行中', color: '#059669', bg: '#d1fae5' },
      awaiting_approval: { label: '高危刹车·待确认', color: '#d97706', bg: '#fef3c7' },
      paused_takeover: { label: '已暂停', color: '#0284c7', bg: '#e0f2fe' },
      completed: { label: '已完成', color: '#2563eb', bg: '#dbeafe' },
      preempted: { label: '人工已急停', color: '#dc2626', bg: '#fee2e2' },
      stopped: { label: '已停止', color: '#475569', bg: '#e2e8f0' },
      failed: { label: '已终止/异常', color: '#dc2626', bg: '#fee2e2' },
    }

    function voiceProgress(snap, voice) {
      if (snap?.status !== 'running' || snap.pendingApproval) return null
      if (voice.pressTurn) {
        if (voice.pressTurn === snap.voicePressTurn) return {
          phase: 'recording', badge: '待开口', title: '已暂停新动作，请在 4 秒内开口',
          detail: '已发出的操作可能仍在执行',
        }
        if (voice.unconfirmedScope === snap.voiceOnsetScope) return {
          phase: 'listening', urgent: true, badge: '未确认', title: '暂停未确认',
          detail: '动作可能仍在执行，需要立即停止请按 Esc',
        }
        return { phase: 'listening', badge: '待开口', title: '等待你说话…', detail: '等待暂停确认，动作可能仍在执行' }
      }
      if (voice.pressExpiredScope && voice.pressExpiredScope === snap.voiceOnsetScope) return {
        phase: 'listening', urgent: true, badge: '待核对', title: '未检测到开口，请核对任务状态',
        detail: '确认暂停后可点继续，若动作仍在执行请点急停',
      }
      if (snap.voiceProgress) return snap.voiceProgress
      if (snap.voiceInputPending) return { badge: '语音中', title: '已暂停新动作', detail: '正在处理语音' }
      if (!voice.speaking) return null
      if (voice.unconfirmedScope && voice.unconfirmedScope === snap.voiceOnsetScope) {
        return { phase: 'listening', urgent: true, badge: '未确认', title: '暂停未确认',
          detail: '动作可能仍在执行，需要立即停止请按 Esc' }
      }
      return { phase: 'listening', badge: '听你说', title: '正在听你说',
        detail: snap.voiceOnsetScope ? '等待暂停确认，动作可能仍在执行' : '任务仍在运行，需要立即停止请点急停' }
    }

    function pauseTitle(snap) {
      if (snap.inputReleaseWarning) return '已暂停 · 请检查输入状态'
      if (snap.voiceDragReview) return '拖拽已暂停 · 请核对落点'
      if (snap.preemptReason === 'voice_input_failed') return '已暂停 · 语音未确认'
      return '已暂停新动作'
    }

    const directions = ['左', '右', '上', '下']
    function manualDirectionScope(snap, voice) {
      return snap?.status === 'paused_takeover' && (snap.voiceDragReview || snap.preemptReason === 'voice_input_failed') &&
        !snap.inputReleaseWarning && !snap.pendingApproval && !voice.speaking && !voice.transcribing
        ? snap.voiceDirectionScope || '' : ''
    }

    function dragReviewWait(snap, voice) {
      if (snap.inputReleaseWarning) return '请检查鼠标状态，再点「重试释放输入」。确认释放后才能选方向。'
      if (voice.speaking || voice.transcribing) return '正在处理语音。处理结束后，请核对落点并手动选方向。'
      if (snap.voiceDirectionScope) return '请选择实际要去的方向。'
      return '方向选项尚未就绪。请核对物件位置，或终止任务。'
    }

    function manualDirectionHint(snap) {
      return snap?.voiceDragReview === true
        ? '拖拽物件可能已在途中放下。核对画面，选择实际要去的方向'
        : '核对画面后，选方向并继续'
    }

    function escHtml(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    }

    const PET_CSS = `
      .sd-pet-root{position:fixed;z-index:2147483000;display:flex;flex-direction:column;align-items:flex-end;gap:10px;font-family:system-ui,-apple-system,Segoe UI,sans-serif;user-select:none;-webkit-app-region:no-drag}
      .sd-pet-bubble{position:relative;width:320px;max-width:calc(100vw - 32px);background:rgba(15,23,42,.94);color:#f8fafc;border:1.5px solid rgba(56,189,248,.52);border-radius:18px;padding:12px 14px;box-shadow:0 16px 40px rgba(0,0,0,.46);backdrop-filter:blur(12px)}
      .sd-pet-bubble.warn{border-color:#f59e0b;box-shadow:0 16px 44px rgba(245,158,11,.28)}
      .sd-pet-bubble.speak{border-color:#ef4444;box-shadow:0 16px 44px rgba(239,68,68,.28)}
      .sd-pet-bubble.run{border-color:#10b981;box-shadow:0 16px 44px rgba(16,185,129,.22)}
      .sd-pet-bubble::after{content:'';position:absolute;right:28px;bottom:-7px;width:12px;height:12px;background:rgba(15,23,42,.94);border-right:1.5px solid inherit;border-bottom:1.5px solid inherit;transform:rotate(45deg)}
      .sd-pet-stage{position:relative;width:78px;height:78px;cursor:grab;display:flex;align-items:center;justify-content:center;transition:transform .16s cubic-bezier(.34,1.56,.64,1)}
      .sd-pet-stage:hover{transform:scale(1.06)}
      .sd-pet-stage:active{cursor:grabbing;transform:scale(.96)}
      .sd-pet-img{width:76px;height:76px;object-fit:contain;pointer-events:none;filter:drop-shadow(0 8px 18px rgba(15,23,42,.45));animation:sd-float 3.2s ease-in-out infinite}
      .sd-pet-img.inspect{animation:sd-inspect 1.4s ease-in-out infinite}
      .sd-pet-img.alert{animation:sd-bounce .9s ease-in-out infinite}
      .sd-pet-ring{position:absolute;inset:-4px;border-radius:50%;pointer-events:none;border:2px solid transparent;transition:all .15s ease}
      .sd-pet-ring.listen{border-color:rgba(56,189,248,.65);box-shadow:0 0 18px rgba(56,189,248,.35)}
      .sd-pet-ring.speak{border-color:#ef4444;box-shadow:0 0 24px rgba(239,68,68,.65);animation:sd-pulse .75s ease-out infinite}
      .sd-pet-ring.run{border-color:#10b981;box-shadow:0 0 20px rgba(16,185,129,.45)}
      .sd-pet-ring.warn{border-color:#f59e0b;box-shadow:0 0 24px rgba(245,158,11,.6);animation:sd-pulse 1s ease-out infinite}
      .sd-pet-badge{position:absolute;top:-2px;right:-4px;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:800;color:#fff;background:#0284c7;box-shadow:0 2px 8px rgba(0,0,0,.35);pointer-events:none}
      .sd-pet-btn{border:1px solid rgba(148,163,184,.3);background:rgba(30,41,59,.9);color:#e2e8f0;border-radius:999px;padding:4px 10px;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:all .14s}
      .sd-pet-btn:hover{background:#334155}
      .sd-pet-btn.primary{background:#0284c7;border-color:#0284c7;color:#fff}
      .sd-pet-btn.green{background:#10b981;border-color:#10b981;color:#fff}
      .sd-pet-btn.red{background:#ef4444;border-color:#ef4444;color:#fff}
      .sd-pet-btn.amber{background:#f59e0b;border-color:#f59e0b;color:#0f172a}
      .sd-pet-iconbtn{border:none;background:transparent;color:#94a3b8;cursor:pointer;font-size:13px;padding:2px 5px;border-radius:6px;line-height:1}
      .sd-pet-iconbtn:hover{background:rgba(148,163,184,.18);color:#fff}
      @keyframes sd-pop{0%{opacity:0;transform:translateY(6px) scale(.96)}100%{opacity:1;transform:translateY(0) scale(1)}}
      @keyframes sd-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}
      @keyframes sd-inspect{0%,100%{transform:translateY(0) rotate(-3deg)}50%{transform:translateY(-4px) rotate(4deg)}}
      @keyframes sd-bounce{0%,100%{transform:translateY(0) scale(1)}50%{transform:translateY(-5px) scale(1.04)}}
      @keyframes sd-pulse{0%{transform:scale(.96);opacity:1}100%{transform:scale(1.16);opacity:.25}}
    `

    function ensurePetStyles() {
      if (typeof document === 'undefined' || document.getElementById('sd-pet-style')) return
      const el = document.createElement('style')
      el.id = 'sd-pet-style'
      el.textContent = PET_CSS
      document.head?.appendChild?.(el)
    }

    const petUiBus = (() => {
      const handlers = { wake: null, openConsole: null, stateListeners: new Set() }
      let active = false
      return {
        isActive: () => active,
        setActive(val) {
          const next = Boolean(val)
          if (active === next) return
          active = next
          try { window.__DSH_SKYDIVE_PET_ACTIVE__ = next } catch {}
          try {
            if (typeof CustomEvent === 'function') {
              window.dispatchEvent?.(new CustomEvent('skydive:pet-active', { detail: { active: next } }))
            }
          } catch {}
          for (const fn of handlers.stateListeners) { try { fn(next) } catch {} }
        },
        subscribe(fn) {
          handlers.stateListeners.add(fn)
          return () => handlers.stateListeners.delete(fn)
        },
        bindWake(fn) { handlers.wake = fn },
        bindOpenConsole(fn) { handlers.openConsole = fn },
        wake(opts) { handlers.wake?.(opts) },
        openConsole() { handlers.openConsole?.() },
      }
    })()

    /* ============================================================
     * 鲸鱼娘语音桌宠 + 悬浮对话框（替代居中大弹窗，支持语音操控/插话/高危确认）
     * 与 dsh-soul-fish 共享 sf_float_xy 位置坐标并自动无重叠避让联动
     * ============================================================ */
    function mountPetCompanion() {
      if (typeof document === 'undefined') return () => {}
      ensurePetStyles()
      const host = document.createElement('div')
      host.id = 'dsh-skydive-pet-root'
      document.body.appendChild(host)

      let snap = null
      let voiceInfo = null
      let vState = voiceController.getState()
      let es = null
      let awake = false
      let useNativePet = true
      let bubbleCollapsed = false
      let showTypeInput = false
      let holdUntilTs = 0
      let holdTimer = null
      let lastDomKey = ''
      let lastSyncKey = ''
      let lastRmsSyncTs = 0
      let pos = { right: 20, bottom: 20 }

      const syncToNativePet = (force = false) => {
        if (!useNativePet) return
        const now = Date.now()
        const baseKey = JSON.stringify({
          awake,
          listening: vState.listening,
          speaking: vState.speaking,
          unconfirmedScope: vState.unconfirmedScope,
          transcribing: vState.transcribing,
          lastText: vState.lastText,
          lastReply: vState.lastReply,
          lastSttMs: vState.lastSttMs,
          lastError: vState.lastError,
        })
        const rmsChanged = vState.listening && (now - lastRmsSyncTs >= 180)
        if (!force && baseKey === lastSyncKey && !rmsChanged) return
        lastSyncKey = baseKey
        if (vState.listening) lastRmsSyncTs = now
        api('/pet/sync', {
          awake,
          listening: vState.listening,
          speaking: vState.speaking,
          unconfirmedScope: vState.unconfirmedScope,
          transcribing: vState.transcribing,
          rms: vState.rms,
          threshold: vState.threshold,
          lastText: vState.lastText,
          lastReply: vState.lastReply,
          lastSttMs: vState.lastSttMs,
          lastError: vState.lastError,
        }).then((r) => {
          if (r && r.ok && r.nativePet === false && useNativePet) {
            useNativePet = false
            render()
          }
        }).catch(() => {})
      }

      const refreshVoiceInfo = async () => {
        const res = await api('/status')
        if (res?.ok) {
          if (res.snapshot) snap = voiceController.setVoiceSnapshot(res.snapshot)
          if (res.voice) voiceInfo = res.voice
          if (typeof res.nativePet === 'boolean') useNativePet = res.nativePet
          render()
        }
      }

      const applyPos = (el) => {
        if (!el) return
        const winW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
        const winH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
        const w = el.offsetWidth || 320
        const h = el.offsetHeight || 220
        if (pos && pos.left !== undefined && pos.top !== undefined) {
          el.style.left = `${Math.max(12, Math.min(Math.max(12, winW - w - 12), pos.left))}px`
          el.style.top = `${Math.max(12, Math.min(Math.max(12, winH - h - 12), pos.top))}px`
          el.style.right = 'auto'
          el.style.bottom = 'auto'
        } else {
          el.style.right = `${pos?.right ?? 20}px`
          el.style.bottom = `${pos?.bottom ?? 20}px`
          el.style.left = 'auto'
          el.style.top = 'auto'
        }
      }

      const choosePetSprite = (st) => {
        if (st === 'awaiting_approval' || st === 'paused_takeover') {
          return { src: `${API}/assets/pet-ask.png`, imgCls: 'alert', ringCls: st === 'awaiting_approval' ? 'warn' : 'listen' }
        }
        if (st === 'running' || vState.speaking) {
          return { src: `${API}/assets/pet-inspect.png`, imgCls: 'inspect', ringCls: vState.speaking ? 'speak' : 'run' }
        }
        if (st === 'failed' || st === 'preempted' || st === 'stopped') {
          return { src: `${API}/assets/pet-dizzy.png`, imgCls: '', ringCls: vState.listening ? 'listen' : '' }
        }
        return { src: `${API}/assets/pet-happy.png`, imgCls: '', ringCls: vState.listening ? 'listen' : '' }
      }

      function render() {
        const st = snap?.status || 'idle'
        const activeSnap = st === 'running' || st === 'awaiting_approval' || st === 'paused_takeover'
        const inHold = Date.now() < holdUntilTs
        const visible = awake || activeSnap || vState.listening || inHold

        petUiBus.setActive(visible)
        if (useNativePet) {
          // Windows 系统级桌面透明桌宠托管渲染：自由拖到桌面任意位置、硬件合成零闪烁、不裁切
          if (host.innerHTML) {
            host.innerHTML = ''
            lastDomKey = ''
          }
          syncToNativePet(false)
          return
        }

        if (!visible) {
          if (host.innerHTML) host.innerHTML = ''
          lastDomKey = ''
          return
        }

        const apr = snap?.pendingApproval
        const m = snap?.lastMetrics
        const sprite = choosePetSprite(st)
        const progress = voiceProgress(snap, vState)
        const directionScope = manualDirectionScope(snap, vState)
        const dragReview = st === 'paused_takeover' && snap.voiceDragReview === true
        const pressScope = voiceController.pressScope()
        const rmsPct = Math.min(100, Math.round((vState.rms / Math.max(0.01, vState.threshold * 3)) * 100))

        // 关键防闪烁：仅音量条变化时绝不重建 innerHTML，只局部更新进度条宽度！
        const domKey = JSON.stringify({
          st,
          step: snap?.step || 0,
          goal: snap?.goal || '',
          summary: snap?.summary || '',
          lastPetReply: snap?.lastPetReply || '',
          correctionFeedback: snap?.correctionFeedback || '',
          progress,
          preemptReason: snap?.preemptReason,
          directionScope,
          dragReview,
          pressScope,
          releaseWarning: snap?.inputReleaseWarning,
          aprId: apr?.id || '',
          listening: vState.listening,
          speaking: vState.speaking,
          transcribing: vState.transcribing,
          lastText: vState.lastText,
          lastReply: vState.lastReply,
          lastError: vState.lastError,
          svReady: voiceInfo?.senseVoiceReady,
          svPhase: voiceInfo?.senseVoicePhase,
          bubbleCollapsed,
          showTypeInput,
        })
        if (domKey === lastDomKey && host.firstChild) {
          const bar = host.querySelector('#sd-pet-rms-bar')
          if (bar) {
            bar.style.width = `${rmsPct}%`
            bar.style.background = vState.speaking ? '#ef4444' : '#38bdf8'
          }
          return
        }
        lastDomKey = domKey
        const micLabel = vState.listening ? (vState.speaking ? '🔴 聆听中' : (vState.transcribing ? '⏳ 转写中' : '🎤 监听中')) : '🎤 开麦'
        const badgeText = progress ? escHtml(progress.badge) : apr ? '待确认' : (st === 'paused_takeover' ? '已暂停' : (st === 'running' ? `S${snap.step}` : (vState.speaking ? '听你说' : (vState.listening ? 'MIC' : '⚡'))))
        const badgeBg = progress?.urgent ? '#b91c1c' : apr || progress?.phase === 'listening' ? '#b45309' : progress ? '#0369a1' : (vState.speaking ? '#dc2626' : (st === 'running' ? '#059669' : '#0284c7'))
        if (progress) sprite.ringCls = progress.phase === 'listening' ? 'warn' : 'listen'

        let bubbleHtml = ''
        const forceBubble = Boolean(apr || progress || st === 'paused_takeover' || vState.speaking || vState.transcribing || showTypeInput)

        if (!bubbleCollapsed || forceBubble) {
          const svNotice = voiceInfo?.dshSpeechMounted && !voiceInfo?.senseVoiceReady
            ? `<div style="margin-top:6px;display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#93c5fd;background:rgba(56,189,248,.12);padding:4px 8px;border-radius:8px;">
                <span>本地 SenseVoiceSmall: ${escHtml(voiceInfo.senseVoicePhase)}</span>
                <button id="sd-pet-prep" class="sd-pet-btn primary" style="padding:2px 8px;font-size:10px;">⬇️ 预热</button>
              </div>`
            : ''

          if (apr) {
            // 1. 高危确认悬浮对话框（支持语音“批准/跳过/取消”+ 一键点击）
            bubbleHtml = `
              <div class="sd-pet-bubble warn">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                  <span style="font-weight:800;color:#fbbf24;font-size:13px;">⚠️ 主人确认一下 · ${escHtml(apr.label)}</span>
                  <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="打开详细控制台">⚙️</button>
                </div>
                <div style="font-size:12px;color:#e2e8f0;line-height:1.45;margin-bottom:6px;">${escHtml(apr.reason)}</div>
                <div style="font-family:monospace;font-size:11px;background:#1e293b;padding:5px 8px;border-radius:8px;color:#38bdf8;margin-bottom:8px;word-break:break-all;">${escHtml(apr.actionText)}</div>
                <div style="font-size:11px;color:#fde68a;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;gap:6px;">
                  <span>${vState.listening ? '🎤 直接自然说出你的决定（如“发吧”或“别发，改成明天两点”）' : '点右侧开麦可直接语音沟通'}</span>
                  ${!vState.listening ? '<button id="sd-pet-mic" class="sd-pet-btn primary" style="padding:2px 8px;font-size:10px;">🎤 语音沟通</button>' : ''}
                </div>
                <div style="display:flex;gap:6px;">
                  <button id="sd-pet-approve" class="sd-pet-btn green" style="flex:1;justify-content:center;">✓ 批准</button>
                  <button id="sd-pet-skip" class="sd-pet-btn">跳过</button>
                  <button id="sd-pet-abort" class="sd-pet-btn red">终止</button>
                </div>
              </div>
            `
          } else if (st === 'paused_takeover') {
            // 2. 开口插话 / 人工接管暂停对话框
            const title = pauseTitle(snap)
            const warning = snap.inputReleaseWarning || snap.preemptReason === 'voice_input_failed'
            const message = warning ? snap.summary : vState.speaking ? '正在听你说' : vState.transcribing
              ? '正在理解你的指令' : snap.summary || snap.lastPetReply || vState.lastReply || '核对画面后再继续'
            bubbleHtml = `
              <div class="sd-pet-bubble${vState.speaking ? ' speak' : ''}">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                  <span style="font-weight:800;color:#38bdf8;font-size:13px;">${title}</span>
                  <div>
                    ${dragReview ? '' : '<button id="sd-pet-type-toggle" class="sd-pet-iconbtn" title="切换文字补充">⌨️</button>'}
                    <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="打开详细控制台">⚙️</button>
                  </div>
                </div>
                <div style="font-size:12px;color:#cbd5e1;line-height:1.45;margin-bottom:6px;">
                  ${escHtml(message)}
                </div>
                ${!warning && vState.lastText ? `<div style="font-size:11px;color:#93c5fd;margin-bottom:6px;">刚才听到：「${escHtml(vState.lastText)}」(${vState.lastSttMs}ms)</div>` : ''}
                ${showTypeInput && !dragReview ? `<div style="display:flex;gap:6px;margin-bottom:8px;"><input id="sd-pet-input" placeholder="输入纠偏或新指令回车..." style="flex:1;min-width:0;padding:5px 8px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:12px;outline:none;" /><button id="sd-pet-send" class="sd-pet-btn primary">发</button></div>` : ''}
                ${directionScope && (dragReview || !showTypeInput) ? `<div style="margin-bottom:8px;font-size:12px;">
                  <div id="sd-pet-direction-hint" role="status" style="margin-bottom:5px;">${manualDirectionHint(snap)}</div>
                  <div style="display:flex;gap:4px;">${directions.map((d, i) =>
                    `<button id="sd-pet-direction-${i}" class="sd-pet-btn" style="flex:1;justify-content:center;" aria-label="改到${d}边并继续">${d}边</button>`).join('')}</div>
                </div>` : dragReview ? `<div id="sd-pet-direction-hint" role="status" style="margin-bottom:8px;font-size:12px;">${dragReviewWait(snap, vState)}</div>` : ''}
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button id="sd-pet-mic" class="sd-pet-btn ${vState.listening ? 'primary' : ''}">${micLabel}</button>
                  ${vState.speaking ? '<button id="sd-pet-flush" class="sd-pet-btn amber">⚡ 说完了</button>' : ''}
                  ${dragReview ? (snap.inputReleaseWarning ? '<button id="sd-pet-retry-release" class="sd-pet-btn amber">重试释放输入</button>' : '')
                    : '<button id="sd-pet-resume" class="sd-pet-btn green" style="flex:1;justify-content:center;">▶ 继续</button>'}
                  <button id="sd-pet-stop" class="sd-pet-btn red">终止</button>
                </div>
              </div>
            `
          } else if (st === 'running') {
            // 3. 极速执行中气泡（举放大镜盯屏 + 随时开口打断）
            const perf = snap.correctionFeedback ? escHtml(snap.correctionFeedback)
              : m ? `采屏 ${m.captureMs}ms · 首字 ${m.ttftMs}ms` : '正在采屏与首拍推理...'
            bubbleHtml = `
              <div class="sd-pet-bubble ${progress ? (progress.phase === 'listening' ? 'warn' : '') : 'run'}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;">
                  <span role="status" style="font-weight:800;color:${progress ? (progress.phase === 'listening' ? '#fbbf24' : '#7dd3fc') : '#34d399'};font-size:12.5px;">${progress ? escHtml(progress.title) : `⚡ Step ${snap.step} · 极速操控中`}</span>
                  <div style="display:flex;align-items:center;gap:2px;">
                    <button id="sd-pet-collapse" class="sd-pet-iconbtn" title="收起气泡">—</button>
                    <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="打开详细控制台">⚙️</button>
                  </div>
                </div>
                <div style="font-size:12px;color:#f1f5f9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:4px;">🎯 ${escHtml(snap.goal || '')}</div>
                ${!progress && (snap.lastPetReply || vState.lastReply) ? `<div style="font-size:11px;color:#7dd3fc;margin-bottom:4px;">🐳 ${escHtml(snap.lastPetReply || vState.lastReply)}</div>` : ''}
                <div style="font-size:12px;color:#cbd5e1;margin-bottom:8px;">${progress ? escHtml(progress.detail) : perf + (vState.listening ? ' · 可用语音纠偏' : ' · 动鼠标/Esc 急停')}</div>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <button id="sd-pet-mic" class="sd-pet-btn ${vState.listening ? (vState.speaking ? 'red' : 'primary') : ''}">${micLabel}</button>
                  ${pressScope ? '<button id="sd-pet-press" class="sd-pet-btn amber" title="请求暂停新动作，请在 4 秒内开口">先停再说</button>' : ''}
                  ${vState.speaking ? '<button id="sd-pet-flush" class="sd-pet-btn amber">说完了</button>' : ''}
                  <button id="sd-pet-stop" class="sd-pet-btn red" style="margin-left:auto;">🛑 急停</button>
                </div>
              </div>
            `
          } else {
            // 4. 语音待命 / 刚完成汇报气泡
            const petLine = vState.lastReply || snap?.lastPetReply || ''
            const headText = vState.speaking
              ? '🔴 正在听你完整说完...'
              : vState.transcribing
                ? '⏳ 正在转写并理解你的指令...'
                : st === 'completed' && snap?.summary
                  ? `✓ 完成啦：${escHtml(snap.summary)}`
                  : (st === 'failed' || st === 'preempted' || st === 'stopped') && snap?.summary
                    ? `💫 ${escHtml(snap.summary)}`
                    : petLine
                      ? `🐳 ${escHtml(petLine)}`
                      : '🐳 不用记任何关键字，直接完整说出你想做的事吧！'
            const subText = vState.lastError
              ? `⚠️ ${escHtml(vState.lastError)}`
              : vState.lastText
                ? `刚才听到：「${escHtml(vState.lastText)}」(${vState.lastSttMs}ms)`
                : '比如：“帮我打开飞书，找第一个群写一句明天上午十点开会，先别发等我看一眼”'

            bubbleHtml = `
              <div class="sd-pet-bubble${vState.speaking ? ' speak' : ''}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;">
                  <span style="font-weight:800;font-size:12.5px;color:#38bdf8;">⚡ Skydive 语音小鲸</span>
                  <div style="display:flex;align-items:center;gap:2px;">
                    <button id="sd-pet-type-toggle" class="sd-pet-iconbtn" title="偶尔用文字输入">⌨️</button>
                    <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="测速 / 遥测 / 高级参数">⚙️</button>
                    <button id="sd-pet-dismiss" class="sd-pet-iconbtn" title="收起（还原桌面肥鱼）">×</button>
                  </div>
                </div>
                <div style="font-size:12px;color:#f8fafc;line-height:1.45;margin-bottom:4px;">${headText}</div>
                <div style="font-size:11px;color:#94a3b8;line-height:1.4;margin-bottom:8px;">${subText}</div>
                ${vState.listening ? `
                  <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
                    <div style="flex:1;height:5px;border-radius:99px;background:#1e293b;overflow:hidden;">
                      <div id="sd-pet-rms-bar" style="width:${rmsPct}%;height:100%;background:${vState.speaking ? '#ef4444' : '#38bdf8'};transition:width 70ms linear;"></div>
                    </div>
                    <span style="font-size:10px;color:#94a3b8;font-variant-numeric:tabular-nums;">VAD</span>
                  </div>
                ` : ''}
                ${showTypeInput ? `
                  <div style="display:flex;gap:6px;margin-bottom:8px;">
                    <input id="sd-pet-input" placeholder="也可以直接输入指令回车起飞..." style="flex:1;min-width:0;padding:6px 9px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:12px;outline:none;" />
                    <button id="sd-pet-send" class="sd-pet-btn green">⚡</button>
                  </div>
                ` : ''}
                <div style="display:flex;align-items:center;gap:6px;">
                  <button id="sd-pet-mic" class="sd-pet-btn ${vState.listening ? (vState.speaking ? 'red' : 'primary') : 'green'}" style="flex:1;justify-content:center;">
                    ${vState.listening ? (vState.speaking ? '🔴 听你说话中...' : '🎤 语音监听中（点此关麦）') : '🎤 点击开麦说话'}
                  </button>
                  ${vState.speaking ? '<button id="sd-pet-flush" class="sd-pet-btn amber">⚡ 说完了</button>' : ''}
                </div>
                ${svNotice}
              </div>
            `
          }
        }

        host.innerHTML = `
          <div class="sd-pet-root" id="sd-pet-box">
            ${bubbleHtml}
            <div class="sd-pet-stage" id="sd-pet-avatar" title="单击开/关语音监听 · 拖拽挪位置 · 右键收起/展开对话气泡">
              <span class="sd-pet-ring ${sprite.ringCls}"></span>
              <img class="sd-pet-img ${sprite.imgCls}" src="${sprite.src}" alt="Skydive 鲸鱼娘桌宠" draggable="false" />
              <span class="sd-pet-badge" style="background:${badgeBg};">${badgeText}</span>
            </div>
          </div>
        `

        const box = host.querySelector('#sd-pet-box')
        applyPos(box)

        // 绑定气泡内按钮
        host.querySelector('#sd-pet-mic')?.addEventListener('click', () => {
          if (voiceController.getState().listening) {
            voiceController.stop()
          } else {
            awake = true
            voiceController.start()
          }
        })
        host.querySelector('#sd-pet-flush')?.addEventListener('click', () => voiceController.flushNow())
        host.querySelector('#sd-pet-press')?.addEventListener('click', () => voiceController.pressToSteer(pressScope))
        host.querySelector('#sd-pet-approve')?.addEventListener('click', () => api('/approve', { decision: 'approve' }))
        host.querySelector('#sd-pet-skip')?.addEventListener('click', () => api('/approve', { decision: 'skip' }))
        host.querySelector('#sd-pet-abort')?.addEventListener('click', () => api('/approve', { decision: 'abort' }))
        host.querySelector('#sd-pet-stop')?.addEventListener('click', () => api('/stop', { reason: 'pet_stop' }))
        if (directionScope) directions.forEach((direction, i) => {
          host.querySelector('#sd-pet-direction-' + i)?.addEventListener('click', async () => {
            if (manualDirectionScope(snap, vState) !== directionScope) return
            const result = await api('/voice/confirm-direction', { scope: directionScope, direction })
            const hint = host.querySelector('#sd-pet-direction-hint')
            if (!result?.ok && hint && snap?.voiceDirectionScope === directionScope) {
              hint.textContent = result?.error || '未能确认方向，请核对任务'
            }
          })
        })
        host.querySelector('#sd-pet-resume')?.addEventListener('click', () => {
          if (snap?.voiceDragReview) return
          const val = host.querySelector('#sd-pet-input')?.value || ''
          showTypeInput = false
          api('/resume', { steer: val })
        })
        host.querySelector('#sd-pet-retry-release')?.addEventListener('click', async () => {
          if (snap?.status !== 'paused_takeover' || !snap.voiceDragReview || !snap.inputReleaseWarning) return
          const result = await api('/resume', {})
          if (result?.snapshot) {
            snap = voiceController.setVoiceSnapshot(result.snapshot)
            render()
          }
          const hint = host.querySelector('#sd-pet-direction-hint')
          if (!result?.ok && hint && snap?.voiceDragReview && snap.inputReleaseWarning) {
            hint.textContent = '仍无法确认输入已释放。请检查鼠标状态，或终止任务。'
          }
        })
        host.querySelector('#sd-pet-collapse')?.addEventListener('click', () => { bubbleCollapsed = true; render() })
        host.querySelector('#sd-pet-type-toggle')?.addEventListener('click', () => {
          showTypeInput = !showTypeInput
          render()
          if (showTypeInput) setTimeout(() => host.querySelector('#sd-pet-input')?.focus?.(), 25)
        })
        host.querySelector('#sd-pet-cfg')?.addEventListener('click', () => petUiBus.openConsole())
        host.querySelector('#sd-pet-dismiss')?.addEventListener('click', () => {
          awake = false
          showTypeInput = false
          holdUntilTs = 0
          if (voiceController.getState().listening) voiceController.stop()
          render()
        })
        host.querySelector('#sd-pet-prep')?.addEventListener('click', async () => {
          await api('/voice/prepare', {})
          refreshVoiceInfo()
        })

        const sendTyped = async () => {
          if (snap?.voiceDragReview) return
          const val = String(host.querySelector('#sd-pet-input')?.value || '').trim()
          if (!val) return
          showTypeInput = false
          if (st === 'paused_takeover') {
            await api('/resume', { steer: val })
          } else {
            await api('/voice/text-steer', { text: val, provider: 'pet-text' })
          }
          render()
        }
        host.querySelector('#sd-pet-send')?.addEventListener('click', sendTyped)
        host.querySelector('#sd-pet-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendTyped() })

        // 桌宠拖拽 + 单击开/关麦 + 右键折叠气泡
        const avatar = host.querySelector('#sd-pet-avatar')
        if (avatar && box) {
          avatar.onmousedown = (e) => {
            if (e.button !== 0) return
            const startX = e.clientX
            const startY = e.clientY
            const rect = box.getBoundingClientRect()
            let moved = false
            const onMove = (ev) => {
              const dx = ev.clientX - startX
              const dy = ev.clientY - startY
              if (Math.hypot(dx, dy) > 5) moved = true
              if (moved) {
                pos = { left: rect.left + dx, top: rect.top + dy }
                applyPos(box)
              }
            }
            const onUp = () => {
              window.removeEventListener('mousemove', onMove)
              window.removeEventListener('mouseup', onUp)
              if (moved) {
                try { localStorage.setItem('sf_float_xy', JSON.stringify(pos)) } catch {}
              } else if (bubbleCollapsed) {
                bubbleCollapsed = false
                render()
              } else if (voiceController.getState().listening) {
                voiceController.stop()
              } else {
                awake = true
                voiceController.start()
              }
            }
            window.addEventListener('mousemove', onMove)
            window.addEventListener('mouseup', onUp)
          }
          avatar.oncontextmenu = (e) => {
            e.preventDefault()
            bubbleCollapsed = !bubbleCollapsed
            render()
          }
        }
      }

      const wakeFn = ({ toggle = true, autoListen = true } = {}) => {
        if (toggle && awake && !snap?.pendingApproval && snap?.status !== 'running' && snap?.status !== 'paused_takeover') {
          awake = false
          showTypeInput = false
          holdUntilTs = 0
          if (voiceController.getState().listening) voiceController.stop()
          if (useNativePet) api('/pet/hide', {}).catch(() => {})
          render()
          return
        }
        awake = true
        bubbleCollapsed = false
        refreshVoiceInfo()
        if (autoListen && !voiceController.getState().listening) {
          voiceController.start()
        }
        render()
        syncToNativePet(true)
      }
      petUiBus.bindWake(wakeFn)
      try { window.__DSH_SKYDIVE_WAKE_PET__ = wakeFn } catch {}

      const offVoice = voiceController.subscribe((vs) => {
        vState = vs
        if (vs.listening) awake = true
        render()
      })

      try {
        es = new EventSource(API + '/events')
        const onSnap = (e) => {
          try {
            const next = voiceController.setVoiceSnapshot(JSON.parse(e.data).data)
            if (next === snap) return
            const prevStatus = snap?.status
            snap = next
            if (next?.status === 'running' || next?.status === 'awaiting_approval' || next?.status === 'paused_takeover') {
              bubbleCollapsed = false
            } else if (prevStatus === 'running' && (next?.status === 'completed' || next?.status === 'failed' || next?.status === 'stopped' || next?.status === 'preempted')) {
              holdUntilTs = Date.now() + 6500
              clearTimeout(holdTimer)
              holdTimer = setTimeout(() => render(), 6600)
            }
            render()
          } catch {}
        }
        es.addEventListener('snapshot', onSnap)
        es.addEventListener('state', onSnap)
        es.addEventListener('config', (e) => {
          try { voiceController.setTurnPrefetch(JSON.parse(e.data).data.voiceTurnPrefetch) } catch {}
          refreshVoiceInfo().catch(() => {})
        })
        es.addEventListener('say', (e) => {
          try {
            const payload = JSON.parse(e.data)?.data
            if (payload?.text && voiceController.getState().listening) {
              voiceController.speakReply(payload.text, { dedupeKey: `say:${payload.step || 0}:${payload.text}` })
            }
          } catch {}
        })
        es.addEventListener('approval', (e) => {
          try {
            const apr = JSON.parse(e.data)?.data
            const prompt = apr?.reason ? `高危确认：${apr.reason}` : ''
            if (prompt && voiceController.getState().listening) {
              voiceController.speakReply(prompt, { dedupeKey: `apr:${apr.id || prompt}` })
            }
          } catch {}
        })
        es.addEventListener('pet_command', (e) => {
          try {
            const cmd = JSON.parse(e.data)?.data?.action
            if (cmd === 'toggle_mic') {
              if (voiceController.getState().listening) {
                voiceController.stop()
              } else {
                awake = true
                voiceController.start()
              }
            } else if (cmd === 'flush_voice') {
              voiceController.flushNow()
            } else if (cmd === 'open_console') {
              petUiBus.openConsole()
            } else if (cmd === 'dismiss') {
              awake = false
              holdUntilTs = 0
              if (voiceController.getState().listening) voiceController.stop()
              render()
            }
          } catch {}
        })
      } catch { /* ignore */ }

      refreshVoiceInfo()
      // 通知 dsh-soul-fish 刷新悬停操作条，立刻显示「🎤语音操控」入口
      try {
        if (typeof CustomEvent === 'function') {
          window.dispatchEvent?.(new CustomEvent('skydive:pet-active', { detail: { active: false } }))
        }
      } catch {}

      return () => {
        clearTimeout(holdTimer)
        petUiBus.setActive(false)
        try { delete window.__DSH_SKYDIVE_WAKE_PET__ } catch {}
        try { offVoice?.() } catch {}
        try { es?.close() } catch {}
        if (host.parentNode) host.parentNode.removeChild(host)
      }
    }

    /* ============================================================
     * DSH 内置极简极速控制面板（settings.section）
     * ============================================================ */
    function SkydiveConsoleSection(props = {}) {
      const onStarted = props?.onStarted
      const [snap, setSnap] = useState(null)
      const [dshRoute, setDshRoute] = useState(null)
      const [voiceInfo, setVoiceInfo] = useState(null)
      const [vState, setVState] = useState(() => voiceController.getState())
      const [goal, setGoal] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [bench, setBench] = useState(null)
      const [preview, setPreview] = useState(null)
      const [showAdv, setShowAdv] = useState(false)
      const inputRef = useRef(null)

      const loadStatus = useCallback(async () => {
        const r = await api('/status')
        if (r?.ok) {
          const latest = voiceController.setVoiceSnapshot(r.snapshot)
          setSnap(latest)
          setDshRoute(r.dshRoute)
          if (r.voice) setVoiceInfo(r.voice)
          if (latest?.config?.voiceVadThreshold) {
            voiceController.setThreshold(latest.config.voiceVadThreshold)
          }
          if (typeof latest?.config?.voiceTtsEnabled === 'boolean') {
            voiceController.setTtsEnabled(latest.config.voiceTtsEnabled)
          }
        }
      }, [])

      useEffect(() => {
        return voiceController.subscribe((vs) => setVState(vs))
      }, [])

      useEffect(() => {
        loadStatus()
        let es = null
        try {
          es = new EventSource(API + '/events')
          const onUpdate = (e) => {
            try {
              const ev = JSON.parse(e.data)
              if (ev.data) {
                setSnap(voiceController.setVoiceSnapshot(ev.data))
              }
            } catch {}
          }
          es.addEventListener('snapshot', onUpdate)
          es.addEventListener('state', onUpdate)
          es.addEventListener('log', () => loadStatus())
          es.addEventListener('metrics', () => loadStatus())
          es.addEventListener('voice', () => loadStatus())
        } catch {}
        return () => { try { es?.close() } catch {} }
      }, [loadStatus])

      const onToggleVoice = async () => {
        if (vState.listening) {
          voiceController.stop()
          return
        }
        const r = await voiceController.start(snap?.config?.voiceVadThreshold || 0.022)
        if (!r.ok) setMsg(r.error || '无法开启麦克风')
      }

      const onPrepareSenseVoice = async () => {
        setBusy(true)
        setMsg('正在触发下载/预热本地 SenseVoiceSmall ONNX + Silero VAD（自动走国内镜像）...')
        const r = await api('/voice/prepare', {})
        setBusy(false)
        if (r?.ok) {
          setMsg('已开始在后台准备 SenseVoiceSmall，几秒后点刷新即可看到 ready 状态')
          setTimeout(loadStatus, 2000)
        } else {
          setMsg(r?.error || '准备失败')
        }
      }

      const onRun = async () => {
        const g = goal.trim()
        if (!g) return
        setBusy(true)
        setMsg('')
        const r = await api('/run', { goal: g })
        setBusy(false)
        if (!r?.ok) setMsg(r?.error || '启动失败')
        else {
          if (r.snapshot) setSnap(voiceController.setVoiceSnapshot(r.snapshot))
          if (typeof onStarted === 'function') setTimeout(() => onStarted(), 80)
        }
      }

      const onStop = async () => {
        const r = await api('/stop', { reason: 'panel_stop' })
        if (r?.snapshot) setSnap(voiceController.setVoiceSnapshot(r.snapshot))
      }

      const onResume = async (steer = '') => {
        if (snap?.voiceDragReview) return
        const r = await api('/resume', { steer })
        if (r?.ok) {
          if (r.snapshot) setSnap(voiceController.setVoiceSnapshot(r.snapshot))
          if (typeof onStarted === 'function') setTimeout(() => onStarted(), 80)
        }
      }

      const onRetryRelease = async () => {
        if (snap?.status !== 'paused_takeover' || !snap.voiceDragReview || !snap.inputReleaseWarning) return
        const r = await api('/resume', {})
        if (r?.snapshot) setSnap(voiceController.setVoiceSnapshot(r.snapshot))
        setMsg(r?.ok ? '' : '仍无法确认输入已释放。请检查鼠标状态，或终止任务。')
      }

      const onApprove = async (decision) => {
        const r = await api('/approve', { decision })
        if (r?.snapshot) setSnap(voiceController.setVoiceSnapshot(r.snapshot))
      }

      const onToggleConfig = async (patch) => {
        const r = await api('/config', patch)
        if (r?.ok) loadStatus()
      }

      const onBench = async () => {
        setBusy(true)
        setMsg('正在实测原生采屏 + UIA 树耗时...')
        const r = await api('/bench', { frames: 5 })
        setBusy(false)
        if (r?.ok) {
          setBench(r)
          setMsg(`稳态单帧平均耗时：${r.steadyAvgMs} ms`)
        } else {
          setMsg(r?.error || '测速失败')
        }
      }

      const onObserve = async () => {
        setBusy(true)
        const r = await api('/observe', {})
        setBusy(false)
        if (r?.ok) setPreview(r)
        else setMsg(r?.error || '抓取失败')
      }

      const cfg = snap?.config || {}
      const directionScope = manualDirectionScope(snap, vState)
      const dragReview = snap?.status === 'paused_takeover' && snap.voiceDragReview === true
      const pressScope = voiceController.pressScope()
      const progress = voiceProgress(snap, vState)
      const st = progress?.urgent ? { label: progress.title, color: '#991b1b', bg: '#fee2e2' }
        : progress ? { label: progress.title, color: '#075985', bg: '#e0f2fe' }
        : STATUS_META[snap?.status || 'idle'] || STATUS_META.idle
      const m = snap?.lastMetrics
      const isRunning = snap?.status === 'running' || snap?.status === 'awaiting_approval'
      const apr = snap?.pendingApproval
      const routeText = snap?.route
        ? `${snap.route.provider} / ${snap.route.model} (thinking=disabled)`
        : dshRoute
          ? `${dshRoute.provider} / ${dshRoute.model} (thinking=disabled)`
          : '等待检测 DSH 模型路由...'

      const cardStyle = {
        background: 'var(--bg-secondary, #0f172a0d)',
        border: '1px solid var(--border-color, #e2e8f0)',
        borderRadius: 12,
        padding: 16,
        marginBottom: 14,
      }

      return h('div', { style: { maxWidth: 860, padding: '8px 4px', fontFamily: 'system-ui,-apple-system,sans-serif' } },
        // 顶栏
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 } },
          h('div', null,
            h('div', { style: { fontSize: 18, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 8 } },
              '⚡ dsh-skydive',
              h('span', {
                style: {
                  fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 999,
                  background: st.bg, color: st.color,
                },
              }, st.label),
            ),
            h('div', { style: { fontSize: 12, opacity: 0.72, marginTop: 3 } },
              `极简极速桌面操控 · 路由：${routeText} · 急停：Esc / Ctrl+Shift+Space / 物理动鼠标`
            ),
          ),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', {
              onClick: onBench,
              disabled: busy || isRunning,
              style: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12 },
            }, '⏱ 本地采屏测速'),
            h('button', {
              onClick: onObserve,
              disabled: busy || isRunning,
              style: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12 },
            }, '📸 瞬时抓帧'),
          ),
        ),

        // 高危审批横幅
        apr ? h('div', {
          style: {
            background: '#fffbeb', border: '2px solid #f59e0b', borderRadius: 12,
            padding: 14, marginBottom: 14, color: '#78350f',
          },
        },
          h('div', { style: { fontWeight: 800, fontSize: 14, marginBottom: 6 } }, `⚠️ 高危自动刹车：${apr.label}`),
          h('div', { style: { fontSize: 13, marginBottom: 6 } }, apr.reason),
          h('div', { style: { fontFamily: 'monospace', fontSize: 12, background: '#fef3c7', padding: '6px 10px', borderRadius: 8, marginBottom: 10 } }, apr.actionText),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', {
              onClick: () => onApprove('approve'),
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#10b981', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, '✓ 批准执行'),
            h('button', {
              onClick: () => onApprove('skip'),
              style: { padding: '7px 14px', borderRadius: 8, border: '1px solid #d97706', background: '#fff', color: '#b45309', fontWeight: 600, cursor: 'pointer', fontSize: 12 },
            }, '跳过此步'),
            h('button', {
              onClick: () => onApprove('abort'),
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, '终止任务'),
          ),
        ) : null,

        // 人工接管暂停恢复条
        snap?.status === 'paused_takeover' ? h('div', {
          style: {
            background: '#0c4a6e33', border: '2px solid #38bdf8', borderRadius: 12,
            padding: 14, marginBottom: 14,
          },
        },
          h('div', { role: 'status', style: { fontWeight: 800, fontSize: 14, marginBottom: 6, color: '#38bdf8' } }, pauseTitle(snap)),
          snap.summary ? h('div', { style: { fontSize: 13, marginBottom: 8 } }, snap.summary) : null,
          h('div', { style: { fontSize: 12, opacity: 0.85, marginBottom: 10 } }, `目标：${snap.goal}${snap.notes ? ` · 笔记：${snap.notes}` : ''}`),
          directionScope ? h('div', {
            style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 12, fontSize: 12 },
          }, manualDirectionHint(snap), ...directions.map(direction => h('button', {
            key: direction, type: 'button', 'aria-label': '改到' + direction + '边并继续',
            style: { padding: '6px 10px', borderRadius: 8, border: '1px solid #38bdf8', background: 'transparent', color: 'inherit', cursor: 'pointer' },
            onClick: async () => {
              if (manualDirectionScope(snap, voiceController.getState()) !== directionScope) return
              const result = await api('/voice/confirm-direction', { scope: directionScope, direction })
              if (!result?.ok) return setMsg(result?.error || '未能确认方向，请核对任务')
              setMsg('')
              if (result.snapshot) setSnap(voiceController.setVoiceSnapshot(result.snapshot))
              if (typeof onStarted === 'function') setTimeout(() => onStarted(), 80)
            },
          }, direction + '边'))) : dragReview ? h('div', { role: 'status', style: { marginBottom: 12, fontSize: 12 } },
            dragReviewWait(snap, vState)) : null,
          h('div', { style: { display: 'flex', gap: 8 } },
            !dragReview || snap.inputReleaseWarning ? h('button', {
              onClick: dragReview ? onRetryRelease : () => onResume(''),
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#0284c7', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, dragReview ? '重试释放输入' : '▶ 从当前画面继续') : null,
            h('button', {
              onClick: onStop,
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, '终止任务'),
          ),
        ) : null,

        // 语音全双工插话栏（20ms 本地 VAD + SenseVoiceSmall）
        h('div', {
          style: {
            ...cardStyle,
            borderColor: vState.speaking ? '#ef4444' : (vState.listening ? '#0284c7' : 'var(--dsw-alias-border-l2, #3f3f46)'),
            padding: '12px 14px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
              h('button', {
                onClick: onToggleVoice,
                style: {
                  padding: '7px 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontWeight: 700, fontSize: 12,
                  background: vState.listening ? (vState.speaking ? '#ef4444' : '#0284c7') : '#10b981',
                  color: '#fff',
                },
              }, vState.listening ? (vState.speaking ? '🔴 正在听你说话...' : '🎤 语音监听中（点此关麦）') : '🎤 开启实时语音插话'),
              pressScope ? h('button', {
                onClick: () => voiceController.pressToSteer(pressScope),
                title: '请求暂停新动作，请在 4 秒内开口',
                style: { padding: '7px 12px', borderRadius: 999, border: 'none', cursor: 'pointer', fontWeight: 700, fontSize: 12, background: '#fbbf24', color: '#0f172a' },
              }, '先停再说') : null,
              vState.speaking ? h('button', {
                onClick: () => voiceController.flushNow(),
                title: '立即提交这段录音，保持麦克风开启',
                style: { padding: '7px 12px', borderRadius: 999, border: 'none', cursor: 'pointer', fontWeight: 700, fontSize: 12, background: '#fbbf24', color: '#0f172a' },
              }, '说完了') : null,
              h('span', { style: { fontSize: 12, opacity: 0.8 } },
                voiceInfo?.dshSpeechMounted
                  ? `SenseVoiceSmall: ${voiceInfo.senseVoicePhase}${voiceInfo.senseVoiceReady ? ' ✓' : ''}`
                  : (cfg.voiceAsrUrl ? '自定义本地 ASR' : '未启用本地语音包')
              ),
              voiceInfo?.dshSpeechMounted && !voiceInfo?.senseVoiceReady
                ? h('button', {
                    onClick: onPrepareSenseVoice,
                    disabled: busy,
                    style: { padding: '4px 10px', borderRadius: 6, border: '1px solid #38bdf8', background: 'transparent', color: '#38bdf8', cursor: 'pointer', fontSize: 11, fontWeight: 600 },
                  }, '⬇️ 一键下载/预热 SenseVoiceSmall')
                : null,
            ),
            vState.listening ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, opacity: 0.78 } },
              '音量:',
              h('div', { style: { width: 64, height: 7, background: '#334155', borderRadius: 99, overflow: 'hidden' } },
                h('div', {
                  style: {
                    width: `${Math.min(100, Math.round((vState.rms / Math.max(0.01, vState.threshold * 3)) * 100))}%`,
                    height: '100%',
                    background: vState.speaking ? '#ef4444' : '#38bdf8',
                    transition: 'width 80ms linear',
                  },
                }),
              ),
            ) : null,
          ),
          progress ? h('div', { role: progress.urgent ? 'alert' : 'status', style: { fontSize: 13, marginTop: 8, fontWeight: 600 } },
            progress.title + ' · ' + progress.detail) : null,
          h('div', { style: { fontSize: 11, opacity: 0.7, marginTop: 6 } },
            vState.lastError
              ? `⚠️ ${vState.lastError}`
              : vState.lastText
                ? `最近识别：「${vState.lastText}」 → 意图=${vState.lastIntent || '?'} (${vState.lastSttMs}ms)`
                : snap?.voiceOnsetScope
                  ? '开口后请留意暂停确认，已发出的操作无法撤回。需要立即停止请点急停。'
                  : '可以说「点右上角那个框」纠偏。开口时任务可能仍在运行，需要立即停止请点急停。'
          ),
        ),

        // 指令发射区
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', gap: 8 } },
            h('input', {
              ref: inputRef,
              value: goal,
              onChange: (e) => setGoal(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter' && !isRunning) onRun() },
              placeholder: '输入桌面操控指令（回车立即起飞，如：打开记事本输入测试文本 / 切到浏览器打开 github.com）',
              disabled: isRunning,
              style: {
                flex: 1, padding: '10px 12px', borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l2, #3f3f46)',
                background: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.05))',
                color: 'var(--dsw-alias-label-primary, inherit)',
                fontSize: 13, outline: 'none',
              },
            }),
            isRunning
              ? h('button', {
                  onClick: onStop,
                  style: { padding: '10px 18px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 13 },
                }, '🛑 急停')
              : h('button', {
                  onClick: onRun,
                  disabled: busy || !goal.trim(),
                  style: { padding: '10px 18px', borderRadius: 8, border: 'none', background: '#10b981', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 13 },
                }, '⚡ 起飞'),
          ),

          // 核心速度开关行
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 12, fontSize: 12, alignItems: 'center' } },
            h('span', {
              style: {
                display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 700,
                padding: '2px 8px', borderRadius: 6, background: '#dcfce7', color: '#166534',
              },
            }, '🚫 思考已强制禁用 (OFF)'),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: cfg.safetyBrake !== false,
                onChange: (e) => onToggleConfig({ safetyBrake: e.target.checked }),
              }),
              '高危自动刹车',
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: cfg.includeUia !== false,
                onChange: (e) => onToggleConfig({ includeUia: e.target.checked }),
              }),
              '并行 UIA 增量树',
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 5 } },
              '帧宽:',
              h('select', {
                value: cfg.maxWidth || 1280,
                onChange: (e) => onToggleConfig({ maxWidth: Number(e.target.value) }),
                style: {
                  padding: '2px 6px', borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2, #3f3f46)',
                  background: 'var(--dsw-alias-bg-layer-2, #27272a)',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                  fontSize: 12,
                },
              },
                h('option', { value: 768 }, '768px (最省Token)'),
                h('option', { value: 1024 }, '1024px (均衡)'),
                h('option', { value: 1280 }, '1280px (极速推荐)'),
                h('option', { value: 1920 }, '1920px (高清 · OSWorld-G 83%+)'),
              ),
            ),
            h('button', {
              onClick: () => setShowAdv(!showAdv),
              style: { marginLeft: 'auto', background: 'none', border: 'none', color: '#3b82f6', cursor: 'pointer', fontSize: 12 },
            }, showAdv ? '收起高级参数 ▲' : '高级参数/外部端点 ▼'),
          ),

          showAdv ? h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px dashed #cbd5e1', display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, fontSize: 12 } },
            h('label', null, '单轮最大连招数',
              h('input', {
                type: 'number', min: 1, max: 8, value: cfg.maxActionsPerStep || 8,
                onChange: (e) => onToggleConfig({ maxActionsPerStep: Number(e.target.value) }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '执行按钮、滚动或窗口切换等动作后，短暂观察重绘，再用新画面决定下一步。' },
              h('input', {
                type: 'checkbox',
                checked: cfg.actionCheckpoints === true,
                onChange: (e) => onToggleConfig({ actionCheckpoints: e.target.checked }),
              }),
              '界面切换后重新观察（实验）',
            ),
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '等待期间可用鼠标接管、语音插话或停止任务。执行等待指令后会丢弃同批剩余操作，重新查看当前画面。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.interruptibleWaits === true,
                onChange: (e) => onToggleConfig({ interruptibleWaits: e.target.checked }),
              }),
              '等待时允许接管（实验）',
            ),
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: 'Windows 上打字或点击鼠标即可让助手暂停。拖拽、快捷键和粘贴时也会检查接管。已发出的输入无法撤回。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.nativeTakeover === true,
                onChange: (e) => onToggleConfig({ nativeTakeover: e.target.checked }),
              }),
              '键鼠优先接管（Windows 实验）',
            ),
            cfg.actionCheckpoints === true ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '界面切换动作执行成功后结束本轮旧回复，新一轮可在采到新画面后立即开始。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.checkpointStopStream === true,
                onChange: (e) => onToggleConfig({ checkpointStopStream: e.target.checked }),
              }),
              '切换后停止旧回复（实验）',
            ) : null,
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '同一轮有动作时先查看下一张画面再报告完成。步数用尽且结果未确认时会如实报告。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.verifyCompletionEvidence === true,
                onChange: (e) => onToggleConfig({ verifyCompletionEvidence: e.target.checked }),
              }),
              '重新观察后确认完成（实验）',
            ),
            cfg.actionCheckpoints === true ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: 'Windows 可用。用缩小的画面提示何时采屏，最后仍用完整画面确认。实际速度取决于采屏开销。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.checkpointFastProbe === true,
                onChange: (e) => onToggleConfig({ checkpointFastProbe: e.target.checked }),
              }),
              '等待时轻量探测（实验）',
            ) : null,
            h('label', null, '连续无进展熔断步数',
              h('input', {
                type: 'number', min: 2, max: 30, value: cfg.maxStuckSteps || 6,
                onChange: (e) => onToggleConfig({ maxStuckSteps: Number(e.target.value) }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', null, '物理鼠标抢占阈值(px)',
              h('input', {
                type: 'number', min: 40, max: 400, value: cfg.mousePreemptPx || 150,
                onChange: (e) => onToggleConfig({ mousePreemptPx: Number(e.target.value) }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', null, '语音 VAD 灵敏度阈值',
              h('input', {
                type: 'number', step: '0.003', min: 0.005, max: 0.15, value: cfg.voiceVadThreshold || 0.022,
                onChange: (e) => {
                  const v = Number(e.target.value)
                  voiceController.setThreshold(v)
                  onToggleConfig({ voiceVadThreshold: v })
                },
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', { style: { gridColumn: 'span 2' } }, '可选自定义本地 ASR HTTP URL（留空默认用 DSH 内置 SenseVoiceSmall）',
              h('input', {
                type: 'text', placeholder: '例如 http://127.0.0.1:8000/v1/audio/transcriptions',
                value: cfg.voiceAsrUrl || '',
                onChange: (e) => onToggleConfig({ voiceAsrUrl: e.target.value }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '转写完成后，「停止操作」或「停止任务」可直接停止当前任务，无需等待语义模型。只匹配独立短句。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceFastStop === true,
                onChange: (e) => onToggleConfig({ voiceFastStop: e.target.checked }),
              }),
              '语音快速停止（实验）',
            ),
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '改口后跳过旧指令中尚未发送的动作，重新查看画面。已发出的输入会等待确认。配合「等待时允许接管」可打断长等待。每步最多额外调用两次主模型。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceMicroTurn === true,
                onChange: (e) => onToggleConfig({ voiceMicroTurn: e.target.checked }),
              }),
              '语音纠偏微回合（实验）',
            ),
            cfg.voiceMicroTurn === true ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '收到完整音频后暂停新动作，等听懂再看新画面。噪音和回声也会触发重新推理。识别失败或超过 8 秒会暂停，已发出的动作无法撤回。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceInputHold === true,
                onChange: (e) => onToggleConfig({ voiceInputHold: e.target.checked }),
              }),
              '语音识别期间暂停新动作（实验）',
            ) : null,
            cfg.voiceMicroTurn === true && cfg.voiceInputHold === true ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '收到开口通知后暂停新动作，包含录音和句尾停顿。通知丢失时可能要等到录音上传。噪声也可能触发。暂停后关麦或超过 32 秒未收到音频，需要手动继续。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceOnsetHold === true,
                onChange: (e) => onToggleConfig({ voiceOnsetHold: e.target.checked }),
              }),
              '检测到开口就暂停新动作（实验）',
            ) : null,
            cfg.voiceMicroTurn && cfg.voiceInputHold && cfg.voiceOnsetHold ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '连续两帧较强声音会让待发动作等约 180 到 340 毫秒。有稳定音高时等约 260 到 460 毫秒，提示音也可能触发。确认开口后会暂停并重新看屏幕。提前松开拖拽中的鼠标需单独开启。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceEarlyGuard === true,
                onChange: (e) => onToggleConfig({ voiceEarlyGuard: e.target.checked }),
              }),
              '听到明显声音时先等一下（实验）',
            ) : null,
            cfg.nativeTakeover && cfg.voiceMicroTurn && cfg.voiceInputHold && cfg.voiceOnsetHold && cfg.voiceEarlyGuard ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '仅限 Windows，请在任务开始前开启。连续两帧强音符合语音特征时，会尝试提前松开鼠标，单帧预通知不会触发。松开鼠标可能把物件放在当前位置。无关人声也可能触发暂停，等你核对画面后手动继续。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceDragBrake === true,
                onChange: (e) => onToggleConfig({ voiceDragBrake: e.target.checked }),
              }),
              '听到强音就松开拖拽中的鼠标（Windows 实验）',
            ) : null,
            cfg.nativeTakeover && cfg.voiceMicroTurn && cfg.voiceInputHold && cfg.voiceOnsetHold && cfg.voiceEarlyGuard && cfg.voiceDragBrake ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '仅限 Windows。强音通知在 40 毫秒内未收到成功响应时，用原编号重发一次。仍有可能因无关人声提前松开鼠标、放下物件。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceDragBrakeRetry === true,
                onChange: (e) => onToggleConfig({ voiceDragBrakeRetry: e.target.checked }),
              }),
              '拖拽暂停通知未送达时重试一次（Windows 实验）',
            ) : null,
            cfg.nativeTakeover && cfg.voiceMicroTurn && cfg.voiceInputHold && cfg.voiceOnsetHold && cfg.voiceFastDirection ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '仅限 Windows。拖拽因语音提前松开后，不猜测识别出的方向。请查看画面并手动选择实际要去的方向，再继续任务。物件可能已在途中放下。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceDragConfirm === true,
                onChange: (e) => onToggleConfig({ voiceDragConfirm: e.target.checked }),
              }),
              '拖拽被语音打断后手动核对方向（Windows 实验）',
            ) : null,
            cfg.voiceMicroTurn && cfg.voiceInputHold && cfg.voiceOnsetHold && cfg.voiceEarlyGuard ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: cfg.dexterEnabled ? 'default' : 'pointer' },
              title: '任务开始前开启。声音由弱转强时，先让待发动作等最多 100 毫秒。若继续听到强音，转入常规等待。提示音也可能触发。使用 Dexter 时停用。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceCandidatePreview === true,
                disabled: !!cfg.dexterEnabled,
                onChange: (e) => onToggleConfig({ voiceCandidatePreview: e.target.checked }),
              }),
              cfg.dexterEnabled ? '提前一帧等待插话（Dexter 下停用）' : '提前一帧等待插话（实验）',
            ) : null,
            cfg.voiceMicroTurn && cfg.voiceInputHold && cfg.voiceOnsetHold && cfg.voiceEarlyGuard ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '在任务开始前开启。停顿前后都有稳定音高时，可合并判断开口并上传含停顿的录音。合并后若转写为空或被判为无关，会暂停并等待确认。两段提示音也可能误触发。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceSplitOnset === true,
                onChange: (e) => onToggleConfig({ voiceSplitOnset: e.target.checked }),
              }),
              '合并短暂停顿的录音，未听清时暂停（实验）',
            ) : null,
            cfg.voiceMicroTurn === true ? h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '运行中识别「改到右边」「再改到上边」等方向短句。仅合并录音可修正「改改到右边」这类开头重复。跳过语义判断，仍让主模型看新画面决定动作。问句、长句和审批继续使用原流程。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceFastDirection === true,
                onChange: (e) => onToggleConfig({ voiceFastDirection: e.target.checked }),
              }),
              '方向短句快速纠偏（实验）',
            ) : null,
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
              title: '停顿 300 毫秒后在本地采屏，继续说话即撤销。确认完整指令后复核画面，过期或变化时重拍。',
            },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceTurnPrefetch === true,
                onChange: (e) => onToggleConfig({ voiceTurnPrefetch: e.target.checked }),
              }),
              '语音句尾预采首帧（Windows 实验）',
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', alignSelf: 'end', paddingBottom: 6 } },
              h('input', {
                type: 'checkbox',
                checked: cfg.voiceTtsEnabled !== false,
                onChange: (e) => {
                  voiceController.setTtsEnabled(e.target.checked)
                  onToggleConfig({ voiceTtsEnabled: e.target.checked })
                },
              }),
              '🔊 全双工语音播报 (TTS + 防回声打断)',
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', alignSelf: 'end', paddingBottom: 6 } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(cfg.dexterEnabled),
                onChange: (e) => onToggleConfig({ dexterEnabled: e.target.checked }),
              }),
              '🧠 Dexter-1 0.8B 本地小脑控鼠 (134ms)',
            ),
            h('label', { style: { gridColumn: 'span 2' } }, 'Dexter-1 WebSocket 地址 (vla_protocol v106)',
              h('div', { style: { display: 'flex', gap: 6, marginTop: 3 } },
                h('input', {
                  type: 'text', placeholder: 'ws://127.0.0.1:8765/ws',
                  value: cfg.dexterWsUrl || 'ws://127.0.0.1:8765/ws',
                  onChange: (e) => onToggleConfig({ dexterWsUrl: e.target.value }),
                  style: { flex: 1, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit' },
                }),
                h('button', {
                  onClick: async () => {
                    setMsg('正在探测 Dexter-1 WebSocket 服务...')
                    const r = await api('/dexter/status')
                    setMsg(r?.ok ? `✅ Dexter-1 已就绪 (${r.model}, ${r.controlHz}Hz, ${r.connectMs}ms)` : `⚠️ Dexter-1 未连接：${r?.error || '请先启动 dexter-server'}`)
                  },
                  style: { padding: '5px 10px', borderRadius: 6, border: '1px solid #38bdf8', background: 'transparent', color: '#38bdf8', cursor: 'pointer', fontSize: 11, fontWeight: 600 },
                }, '测试连通'),
              ),
            ),
          ) : null,

          msg ? h('div', { style: { marginTop: 8, fontSize: 12, color: '#0284c7' } }, msg) : null,
        ),

        // 实时毫秒级延迟遥测仪表盘
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 10, marginBottom: 14 } },
          [
            ['采屏 + UIA', m ? `${m.captureMs} ms` : (bench ? `${bench.steadyAvgMs} ms` : '--')],
            ['首字 TTFT', m ? `${m.ttftMs} ms` : '--'],
            ['LLM 总耗时', m ? `${m.llmMs} ms` : '--'],
            ['原生执行', m ? `${m.execMs} ms` : '--'],
            ['思考输出', m ? `${m.reasoningChars} 字` : 'OFF (0)'],
          ].map(([k, v]) => h('div', {
            key: k,
            style: {
              border: '1px solid var(--border-color, #e2e8f0)', borderRadius: 10, padding: '10px 12px',
              background: 'var(--bg-secondary, #0f172a08)',
            },
          },
            h('div', { style: { fontSize: 11, opacity: 0.65 } }, k),
            h('div', { style: { fontSize: 16, fontWeight: 800, marginTop: 2, fontVariantNumeric: 'tabular-nums' } }, v),
          )),
        ),

        !progress && snap?.voiceCorrection ? h('div', {
          role: 'status', style: { fontSize: 12, marginBottom: 12, fontVariantNumeric: 'tabular-nums' },
          title: '从最近一次确认改口开始计时，包含等待已有输入结束的时间。动作返回表示执行接口已响应，仍需检查画面。',
        }, [
          snap.correctionFeedback || '最近一次语音纠偏',
          snap.voiceCorrection.frameMs != null ? `画面更新 ${snap.voiceCorrection.frameMs} ms` : '',
          !snap.correctionFeedback && snap.voiceCorrection.actionMs != null ? `首个动作返回 ${snap.voiceCorrection.actionMs} ms` : '',
        ].filter(Boolean).join(' · ')) : null,

        // 执行结果与实时轨迹
        snap?.summary && snap.status !== 'paused_takeover' ? h('div', { style: { ...cardStyle, padding: '10px 14px', fontSize: 13 } },
          h('strong', null, '最近结果：'),
          `${snap.summary}（${snap.step} 步 / ${snap.totalActions} 动作 / ${snap.elapsedMs}ms）`,
        ) : null,

        // 抓帧预览
        preview ? h('div', { style: cardStyle },
          h('div', { style: { fontSize: 12, fontWeight: 700, marginBottom: 8 } },
            `📸 瞬时抓帧：${preview.foreground?.process || '?'} 「${preview.foreground?.title || ''}」 · ${preview.width}x${preview.height} (${(preview.bytes / 1024).toFixed(1)}KB) · 采屏 ${preview.timingMs?.captureEncode}ms / UIA ${preview.timingMs?.uia}ms (${preview.elements?.length || 0} 控件)`
          ),
          h('img', {
            src: preview.previewDataUrl,
            style: { width: '100%', maxHeight: 280, objectFit: 'contain', borderRadius: 8, border: '1px solid #cbd5e1' },
          }),
        ) : null,

        // 动作时间线日志
        h('div', { style: cardStyle },
          h('div', { style: { fontSize: 12, fontWeight: 700, marginBottom: 8 } }, '实时微指令轨迹（最新 20 条）'),
          h('div', { style: { maxHeight: 220, overflowY: 'auto', fontFamily: 'monospace', fontSize: 11, lineHeight: 1.6 } },
            (snap?.history || []).length === 0
              ? h('div', { style: { opacity: 0.55 } }, '暂无运行记录。输入指令或点击上方「本地采屏测速」即可验证延迟。')
              : (snap.history.slice(-20).reverse()).map((item, idx) =>
                  h('div', { key: `${item.ts}-${idx}`, style: { borderBottom: '1px solid #e2e8f022', padding: '2px 0' } },
                    `[${new Date(item.ts).toTimeString().slice(0, 8)}] [${item.kind}] ` +
                    (item.kind === 'approval_required'
                      ? `${item.label || '高危确认'}: ${item.actionText || ''} (${item.reason || ''})`
                      : item.kind === 'action_checkpoint'
                        ? `第 ${item.step} 轮 · ${item.key || item.action} · 下一轮重新观察`
                      : item.kind === 'checkpoint_observation'
                        ? `本地采屏 ${item.samples} 次${item.probes ? `，轻量探测 ${item.probes} 次` : ''} · ${item.ms}ms · ${item.outcome === 'stable' ? '观察到变化并趋稳' : '切换结果待确认'}`
                      : typeof item.action === 'string' && item.action
                        ? `${item.action} (${item.ms ?? 0}ms)`
                        : item.kind === 'step_done' ? `Step ${item.step}: cap=${item.captureMs}ms ttft=${item.ttftMs}ms exec=${item.execMs}ms total=${item.stepTotalMs}ms [${(item.actions || []).join(', ')}]`
                        : item.reason || item.error || item.goal || JSON.stringify(item))
                  )
                ),
          ),
        ),
      )
    }

    /* ============================================================
     * 左下角 Remote 旁边的一键直达按钮（sidebar.footer.action）+ 居中模态面板
     * ============================================================ */
    function SkydiveBoltIcon(props) {
      return h('svg', {
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { width: props?.wide ? 16 : 18, height: props?.wide ? 16 : 18, flex: '0 0 auto' },
      }, h('polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }))
    }

    function SkydiveSidebarAction(props) {
      const wide = Boolean(props?.wide)
      const [open, setOpen] = useState(false)
      const [running, setRunning] = useState(false)
      const [petActive, setPetActive] = useState(() => petUiBus.isActive())

      useEffect(() => {
        petUiBus.bindOpenConsole(() => setOpen(true))
        const offPet = petUiBus.subscribe((a) => setPetActive(a))
        let es = null
        try {
          es = new EventSource(API + '/events')
          const onEv = (e) => {
            try {
              const s = JSON.parse(e.data)?.data
              if (s) setRunning(s.status === 'running' || s.status === 'awaiting_approval')
            } catch {}
          }
          es.addEventListener('snapshot', onEv)
          es.addEventListener('state', onEv)
        } catch {}
        return () => {
          try { offPet?.() } catch {}
          try { es?.close() } catch {}
        }
      }, [])

      useEffect(() => {
        if (!open) return
        const onKey = (e) => {
          if (e.key === 'Escape') setOpen(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const modal = open ? h('div', {
        onClick: (e) => { if (e.target === e.currentTarget) setOpen(false) },
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 2147482000,
          background: 'rgba(0, 0, 0, 0.52)',
          backdropFilter: 'blur(3px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 20,
          WebkitAppRegion: 'no-drag',
        },
      },
        h('div', {
          style: {
            width: 'min(880px, 96vw)',
            maxHeight: 'min(820px, calc(100vh - 48px))',
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dsw-alias-bg-layer-1, #18181b)',
            color: 'var(--dsw-alias-label-primary, #f4f4f5)',
            border: '1px solid var(--dsw-alias-border-l2, #27272a)',
            borderRadius: 14,
            boxShadow: '0 24px 64px rgba(0,0,0,0.55)',
            overflow: 'hidden',
          },
        },
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 18px',
              borderBottom: '1px solid var(--dsw-alias-border-l2, #27272a)',
            },
          },
            h('div', { style: { fontWeight: 800, fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 } },
              '⚡ Skydive 极速桌面操控',
              h('span', {
                style: {
                  fontSize: 11, fontWeight: 700, padding: '2px 7px', borderRadius: 999,
                  background: '#16653433', color: '#4ade80',
                },
              }, '禁思考 OFF'),
            ),
            h('button', {
              type: 'button',
              onClick: () => setOpen(false),
              'aria-label': '关闭 Skydive 面板',
              style: {
                width: 32, height: 32, border: 0, borderRadius: 8,
                background: 'transparent', color: 'inherit', fontSize: 20, cursor: 'pointer',
              },
            }, '×'),
          ),
          h('div', { style: { overflowY: 'auto', padding: '14px 18px' } },
            h(SkydiveConsoleSection, { onStarted: () => setOpen(false) }),
          ),
        ),
      ) : null

      const portalNode = modal && ReactDOM?.createPortal && typeof document !== 'undefined'
        ? ReactDOM.createPortal(modal, document.body)
        : modal

      return h(React.Fragment, null,
        h('div', {
          style: {
            boxSizing: 'border-box',
            flex: wide ? '0 1 auto' : 'none',
            width: wide ? 'fit-content' : 36,
            minWidth: 36,
            maxWidth: '100%',
            height: 36,
            display: 'block',
          },
        },
          h('button', {
            type: 'button',
            onClick: () => petUiBus.wake({ toggle: true, autoListen: true }),
            onContextMenu: (e) => { e.preventDefault(); setOpen((v) => !v) },
            title: '左键唤醒鲸鱼娘语音桌宠（直接开口指挥，不弹大窗） · 右键打开控制台面板',
            'aria-label': 'Skydive',
            style: {
              boxSizing: 'border-box',
              width: wide ? 'auto' : 36,
              height: 36,
              minHeight: 36,
              border: 0,
              borderRadius: wide ? 8 : '50%',
              padding: wide ? '0 8px' : 0,
              background: (open || petActive) ? 'var(--dsw-alias-interactive-bg-hover, rgba(56,189,248,0.14))' : 'transparent',
              color: running ? '#10b981' : (petActive ? '#38bdf8' : 'var(--dsw-alias-label-primary, inherit)'),
              display: 'flex',
              alignItems: 'center',
              justifyContent: wide ? 'flex-start' : 'center',
              gap: wide ? 6 : 0,
              font: 'inherit',
              fontSize: 14,
              lineHeight: '20px',
              cursor: 'pointer',
            },
          },
            h(SkydiveBoltIcon, { wide }),
            wide ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, petActive ? 'Skydive 语音中' : 'Skydive') : null,
          ),
        ),
        portalNode,
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(() => {
        const disposePet = mountPetCompanion()
        const disposeSidebar = ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            { name: 'sidebar.footer.action', id: `${NS}-sidebar`, order: -10 },
            SkydiveSidebarAction,
          ),
          'dsh-skydive: sidebar footer action',
        )
        const disposeSlot = ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: NS, order: 8, label: () => '⚡ Skydive' },
            SkydiveConsoleSection,
          ),
          'dsh-skydive: settings section',
        )
        return () => {
          try { disposePet?.() } catch {}
          try { disposeSidebar?.() } catch {}
          try { disposeSlot?.() } catch {}
        }
      }, 'dsh-skydive: client ui')
    }

    exports.apply = apply
    exports.inject = inject
    exports.SkydiveConsoleSection = SkydiveConsoleSection
    exports.SkydiveSidebarAction = SkydiveSidebarAction
    return module.exports
  },
})
