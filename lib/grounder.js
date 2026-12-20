/**
 * grounder.js —— System-1 精准视觉定位适配层（双通道零依赖）
 *
 * 通道 A（零额外模型，开箱即用）：Stage-2 原生 1:1 正方形局部裁切精定位（Crop-Zoom Grounding）
 *   - 先由大脑输出粗坐标 (x, y)，原生端 <8ms 裁出 512×512 1:1 原生像素块
 *   - 既保留 4K/2.5K 屏幕小图标的 1:1 清晰度，又以 1:1 正方形消除 16:9 视觉编码器纵向压缩偏置
 *   - 纯几何投影反算回全屏 0..1000 坐标，零人工拍脑袋缩放系数
 *
 * 通道 B（可选本地专训 Grounding 模型）：兼容 OpenAI / Ollama / vLLM / LM Studio
 *   - 一键挂载本地 UI-TARS-1.5 / Qwen2.5-VL-3B/7B / OS-Atlas / GTA1 等专用定位模型
 *   - 兼容 `c x y`、`(x, y)`、`[x, y]`、`click(x, y)`、`<point>x y</point>`、`{"x":..,"y":..}` 及 `0..1` / `0..1000` / 像素坐标
 */

import { parseCommandLine } from './protocol.js'

const clampNorm = (v) => {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(1000, n))
}

/**
 * 计算以粗坐标为中心的 1:1 原生正方形裁剪框（严格限幅在屏幕内）
 */
export function computeSquareCropRect(centerNormX, centerNormY, monitorW, monitorH, cropPx = 512) {
  const w = Math.max(1, Math.round(Number(monitorW) || 1920))
  const h = Math.max(1, Math.round(Number(monitorH) || 1080))
  const sz = Math.max(160, Math.min(1024, Math.round(Number(cropPx) || 512)))
  const cw = Math.min(sz, w)
  const ch = Math.min(sz, h)
  const cx = (Math.max(0, Math.min(1000, Number(centerNormX) || 500)) / 1000) * Math.max(1, w - 1)
  const cy = (Math.max(0, Math.min(1000, Number(centerNormY) || 500)) / 1000) * Math.max(1, h - 1)
  const left = Math.max(0, Math.min(w - cw, Math.round(cx - cw / 2)))
  const top = Math.max(0, Math.min(h - ch, Math.round(cy - ch / 2)))
  return { left, top, width: cw, height: ch }
}

/**
 * 将局部裁剪图内的 0..1000 归一化坐标精确映射回全屏 0..1000 坐标
 */
export function mapCropNormToScreenNorm(cropNormX, cropNormY, cropRect, monitorW, monitorH) {
  const cx = Math.max(0, Math.min(1000, Number(cropNormX)))
  const cy = Math.max(0, Math.min(1000, Number(cropNormY)))
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null
  const w = Math.max(1, Number(monitorW) || 1920)
  const h = Math.max(1, Number(monitorH) || 1080)
  const px = cropRect.left + (cx / 1000) * Math.max(1, cropRect.width - 1)
  const py = cropRect.top + (cy / 1000) * Math.max(1, cropRect.height - 1)
  return {
    x: clampNorm((px / Math.max(1, w - 1)) * 1000),
    y: clampNorm((py / Math.max(1, h - 1)) * 1000),
  }
}

/**
 * 通用解析多种 GUI Grounding 模型输出格式，统一归一化到 0..1000
 */
export function parseGroundingPoint(rawText, { imgW = 1000, imgH = 1000, coordMode = 'auto' } = {}) {
  const s = String(rawText || '').trim()
  if (!s) return null

  const toNorm = (rx, ry) => {
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null
    if (coordMode === 'pixel' || (coordMode === 'auto' && (rx > 1000 || ry > 1000))) {
      return {
        x: clampNorm((rx / Math.max(1, imgW - 1)) * 1000),
        y: clampNorm((ry / Math.max(1, imgH - 1)) * 1000),
      }
    }
    if (coordMode === 'unit' || (coordMode === 'auto' && rx >= 0 && rx <= 1 && ry >= 0 && ry <= 1 && (String(rx).includes('.') || String(ry).includes('.')))) {
      return {
        x: clampNorm(rx * 1000),
        y: clampNorm(ry * 1000),
      }
    }
    return { x: clampNorm(rx), y: clampNorm(ry) }
  }

  // 1. Skydive DSL 行 (`c 420 610`)
  for (const line of s.split(/\r?\n/)) {
    const act = parseCommandLine(line)
    if (act && typeof act.x === 'number' && typeof act.y === 'number') {
      return { x: act.x, y: act.y }
    }
  }

  // 2. JSON 对象 (`{"x": 420, "y": 610}` 或 `{"point": [420, 610]}` 或 `{"bbox_2d": [x1,y1,x2,y2]}`)
  const jsonStart = s.indexOf('{')
  const jsonEnd = s.lastIndexOf('}')
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const obj = JSON.parse(s.slice(jsonStart, jsonEnd + 1))
      if (typeof obj.x === 'number' && typeof obj.y === 'number') return toNorm(obj.x, obj.y)
      if (Array.isArray(obj.point) && obj.point.length >= 2) return toNorm(Number(obj.point[0]), Number(obj.point[1]))
      if (Array.isArray(obj.coordinate) && obj.coordinate.length >= 2) return toNorm(Number(obj.coordinate[0]), Number(obj.coordinate[1]))
      if (Array.isArray(obj.bbox_2d) && obj.bbox_2d.length >= 4) {
        return toNorm((Number(obj.bbox_2d[0]) + Number(obj.bbox_2d[2])) / 2, (Number(obj.bbox_2d[1]) + Number(obj.bbox_2d[3])) / 2)
      }
    } catch { /* fallback to regex */ }
  }

  // 3. UI-TARS / Qwen2.5-VL / OS-Atlas 常见点语法：`<point>x y</point>`、`click(x, y)`、`(x, y)`、`[x, y]`
  const tagMatch = s.match(/<point>\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*<\/point>/i)
  if (tagMatch) return toNorm(Number(tagMatch[1]), Number(tagMatch[2]))

  const boxMatch = s.match(/\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/)
  if (boxMatch) {
    return toNorm((Number(boxMatch[1]) + Number(boxMatch[3])) / 2, (Number(boxMatch[2]) + Number(boxMatch[4])) / 2)
  }

  const pairMatch = s.match(/(?:point|click|tap|start_box|coordinate)?\s*[\(\[]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[\)\]]/i)
  if (pairMatch) return toNorm(Number(pairMatch[1]), Number(pairMatch[2]))

  return null
}

/**
 * 调用本地 / 外部 OpenAI-compatible 专用 Grounding 模型（Ollama / vLLM / UI-TARS / Qwen2.5-VL）
 */
export async function groundWithExternalModel({
  baseUrl,
  apiKey = '',
  model,
  jpegBase64,
  instruction,
  imgW = 1000,
  imgH = 1000,
  coordMode = 'auto',
  signal,
  fetchImpl = fetch,
}) {
  if (!baseUrl) throw new Error('System-1 Grounder 缺少 grounderBaseUrl')
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const coordHint = coordMode === 'pixel'
    ? `pixel integers x in 0..${imgW - 1}, y in 0..${imgH - 1}`
    : 'normalized integers x y in 0..1000 (0,0=top-left, 1000,1000=bottom-right)'

  const body = {
    model: model || 'ui-tars',
    temperature: 0,
    max_tokens: 64,
    stream: false,
    thinking: { type: 'disabled' },
    enable_thinking: false,
    messages: [
      {
        role: 'system',
        content: `You are a precision GUI grounding model. Given a screenshot and a target description, output ONLY the target center coordinate as \`c x y\` using ${coordHint}. No explanation.`,
      },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
          { type: 'text', text: `Target: ${instruction}` },
        ],
      },
    ],
  }
  const headers = { 'content-type': 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`

  const t0 = performance.now()
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  })
  const ms = +(performance.now() - t0).toFixed(1)
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    return { ok: false, error: `Grounder HTTP ${res.status}: ${errText.slice(0, 180)}`, ms }
  }
  const data = await res.json()
  const rawText = String(data?.choices?.[0]?.message?.content ?? '').trim()
  const pt = parseGroundingPoint(rawText, { imgW, imgH, coordMode })
  if (!pt) {
    return { ok: false, error: 'grounder_unparseable', rawText: rawText.slice(0, 120), ms }
  }
  return { ok: true, x: pt.x, y: pt.y, rawText: rawText.slice(0, 120), ms, provider: 'external-grounder' }
}

export const CROP_ZOOM_SYSTEM_PROMPT = `You are Skydive, a precision GUI grounding engine inspecting a 1:1 native zoomed crop.
Coordinates are normalized integers x y in 0..1000 relative to THIS cropped image (0,0 = top-left of crop, 1000,1000 = bottom-right of crop).
Output ONLY one single click command line: \`c x y\` (no prose, no markdown).`
