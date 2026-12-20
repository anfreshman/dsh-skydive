/**
 * grounder.js —— System-1 精准视觉定位适配层（双通道零依赖）
 *
 * 通道 A（零额外模型，开箱即用）：分辨率自适应两级渐进 Crop-Zoom（Adaptive Progressive Crop-Zoom）
 *   - 按显示器物理分辨率自动计算 Stage-2（28% 屏宽，4K/5K 下缩放到 768px 保持清晰度与速度）
 *     与 Stage-3（14% 屏宽，2× 放大至 512×512 锁定极小图标/滑块/按钮），全程零魔改常量
 *   - 纯几何逆投影回全屏 0..1000 坐标，带防飘移跳变限幅，避免裁掉全局表头后产生误跳
 *
 * 通道 B（可选本地专训 Grounding 模型）：兼容 llama-server / Ollama / vLLM / LM Studio
 *   - 一键挂载本地 UI-Venus-2-9B / UI-Venus-1.5-8B / UI-TARS-1.5 / Qwen3.5-VL / GTA1 等专用定位模型
 *   - 原生支持 UI-Venus-2 官方 user-only `[x,y]` / `[-1,-1]` 拒答协议（自动关闭思考 `enable_thinking: false`）
 *   - 提供纯几何加权 Medoid（weightedMedoid）与防混点聚类（clusterProposals），支持异构双脑融合
 */

import { parseCommandLine } from './protocol.js'

const clampNorm = (v) => {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(1000, n))
}

/**
 * 按显示器物理分辨率自适应计算两级渐进裁剪尺寸（兼容 720p / 1080p / 2.5K / 4K / 5K / 6K）
 */
export function computeAdaptiveCropSizes(monitorW, monitorH, overrideMidPx = 0) {
  const w = Math.max(1, Math.round(Number(monitorW) || 1920))
  const h = Math.max(1, Math.round(Number(monitorH) || 1080))
  const maxDim = Math.max(w, h)
  const midCropPx = overrideMidPx > 0
    ? Math.max(256, Math.min(1440, Math.round(overrideMidPx)))
    : Math.max(512, Math.min(1280, Math.round(0.28 * maxDim)))
  const midResizeTo = midCropPx > 768 ? 768 : 0
  const tightCropPx = Math.max(256, Math.min(512, Math.round(0.14 * maxDim)))
  const tightResizeTo = tightCropPx < 512 ? 512 : 0
  return { midCropPx, midResizeTo, tightCropPx, tightResizeTo }
}

/**
 * 计算以粗坐标为中心的 1:1 原生正方形裁剪框（严格限幅在屏幕内）
 */
export function computeSquareCropRect(centerNormX, centerNormY, monitorW, monitorH, cropPx = 512) {
  const w = Math.max(1, Math.round(Number(monitorW) || 1920))
  const h = Math.max(1, Math.round(Number(monitorH) || 1080))
  const sz = Math.max(160, Math.min(1440, Math.round(Number(cropPx) || 512)))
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
 * 空间加权 Medoid + 内点加权平均（自动剔除单模型离群跳点）
 */
export function weightedMedoid(points, inlierRadius = 20) {
  const valid = (points || []).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
  if (!valid.length) return null
  if (valid.length === 1) return { x: valid[0].x, y: valid[0].y }
  if (valid.length === 2) {
    const w0 = valid[0].w ?? 1
    const w1 = valid[1].w ?? 1
    const ws = w0 + w1 || 1
    return { x: (valid[0].x * w0 + valid[1].x * w1) / ws, y: (valid[0].y * w0 + valid[1].y * w1) / ws }
  }
  let best = 0
  let bestCost = Infinity
  for (let i = 0; i < valid.length; i++) {
    let cost = 0
    for (let j = 0; j < valid.length; j++) {
      if (i !== j) cost += (valid[j].w ?? 1) * Math.hypot(valid[i].x - valid[j].x, valid[i].y - valid[j].y)
    }
    if (cost < bestCost) {
      bestCost = cost
      best = i
    }
  }
  const med = valid[best]
  const inliers = valid.filter((p) => Math.hypot(p.x - med.x, p.y - med.y) <= inlierRadius)
  const ws = inliers.reduce((s, p) => s + (p.w ?? 1), 0) || 1
  return {
    x: inliers.reduce((s, p) => s + p.x * (p.w ?? 1), 0) / ws,
    y: inliers.reduce((s, p) => s + p.y * (p.w ?? 1), 0) / ws,
  }
}

/**
 * 严格邻域聚类：绝不把超过 radius 的两个独立按钮平均到中间空地上
 */
export function clusterProposals(proposals, radius = 40) {
  const clusters = []
  for (const p of proposals || []) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue
    const pw = p.w ?? 1
    let placed = false
    for (const cl of clusters) {
      if (Math.hypot(p.x - cl.cx, p.y - cl.cy) <= radius) {
        cl.members.push(p)
        const tw = cl.members.reduce((s, m) => s + (m.w ?? 1), 0) || 1
        cl.cx = cl.members.reduce((s, m) => s + m.x * (m.w ?? 1), 0) / tw
        cl.cy = cl.members.reduce((s, m) => s + m.y * (m.w ?? 1), 0) / tw
        cl.totalW = tw
        placed = true
        break
      }
    }
    if (!placed) {
      clusters.push({ cx: p.x, cy: p.y, totalW: pw, members: [p] })
    }
  }
  clusters.sort((a, b) => b.totalW - a.totalW)
  return clusters
}

/**
 * 构造 UI-Venus-2 / Qwen3.5-VL 官方极简定位提示词（支持 [-1,-1] 拒答）
 */
export function buildUiVenusPrompt(instruction) {
  let inst = String(instruction || '').trim()
  if (inst.endsWith('.')) inst = inst.slice(0, -1)
  return (
    `Output the center point of the position corresponding to the following instruction: \n` +
    `${inst}. \n\n` +
    `The output should just be the coordinates of a point, in the format [x,y]. ` +
    `Additionally, if the task is infeasible (e.g., the task is not related to the image), ` +
    `the output should be [-1,-1].`
  )
}

/**
 * 通用解析多种 GUI Grounding 模型输出格式，统一归一化到 0..1000
 * 当模型显式返回 `[-1, -1]` 或 `OUT` 时返回 `{ infeasible: true }`
 */
export function parseGroundingPoint(rawText, { imgW = 1000, imgH = 1000, coordMode = 'auto', detectInfeasible = false } = {}) {
  const s = String(rawText || '').trim()
  if (!s) return null

  if (/\[\s*-1\s*,\s*-1(?:\s*,\s*-1\s*,\s*-1)?\s*\]/.test(s) || (detectInfeasible && /^\s*OUT\b/i.test(s))) {
    return detectInfeasible ? { infeasible: true } : null
  }

  const toNorm = (rx, ry) => {
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null
    if (rx < 0 || ry < 0) return detectInfeasible ? { infeasible: true } : null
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

  // 3. UI-Venus / UI-TARS / Qwen3.5-VL / Qwen2.5-VL / OS-Atlas 常见点与框语法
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
 * 调用本地 / 外部 OpenAI-compatible 专用 Grounding 模型（llama-server / Ollama / vLLM / UI-Venus-2 / UI-TARS / Qwen-VL）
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
  format = 'auto', // 'auto' | 'ui-venus' | 'skydive'
  signal,
  fetchImpl = fetch,
}) {
  if (!baseUrl) throw new Error('System-1 Grounder 缺少 grounderBaseUrl')
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const resolvedModel = model || 'UI-Venus-2-9B'
  const useUiVenus = format === 'ui-venus' || (format === 'auto' && /venus|qwen3\.?5/i.test(resolvedModel))

  let messages
  if (useUiVenus) {
    // UI-Venus-2 / Qwen3.5 官方协议：无 system 消息，纯 user 图文，直接输出 [x,y] 或 [-1,-1]
    messages = [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
        { type: 'text', text: buildUiVenusPrompt(instruction) },
      ],
    }]
  } else {
    const coordHint = coordMode === 'pixel'
      ? `pixel integers x in 0..${imgW - 1}, y in 0..${imgH - 1}`
      : 'normalized integers x y in 0..1000 (0,0=top-left, 1000,1000=bottom-right)'
    messages = [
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
    ]
  }

  const body = {
    model: resolvedModel,
    temperature: 0,
    top_p: 1.0,
    max_tokens: 48,
    stream: false,
    thinking: { type: 'disabled' },
    enable_thinking: false,
    chat_template_kwargs: { enable_thinking: false },
    messages,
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
  const pt = parseGroundingPoint(rawText, { imgW, imgH, coordMode, detectInfeasible: true })
  if (pt?.infeasible) {
    return { ok: false, infeasible: true, error: 'grounder_infeasible', rawText: rawText.slice(0, 120), ms, provider: useUiVenus ? 'ui-venus-local' : 'external-grounder' }
  }
  if (!pt) {
    return { ok: false, error: 'grounder_unparseable', rawText: rawText.slice(0, 120), ms }
  }
  return { ok: true, x: pt.x, y: pt.y, rawText: rawText.slice(0, 120), ms, provider: useUiVenus ? 'ui-venus-local' : 'external-grounder' }
}

export const CROP_ZOOM_SYSTEM_PROMPT = `You are Skydive, a precision GUI grounding engine inspecting a native zoomed square crop.
Coordinates are normalized integers x y in 0..1000 relative to THIS cropped square image (0,0 = top-left of crop, 1000,1000 = bottom-right of crop).
Pay careful attention to exact sub-parts if requested (e.g., slider bar vs nearby +/- button, corner of a cell, specific icon vs neighbor).
Output ONLY one single click command line: \`c x y\` (no prose, no markdown).`
