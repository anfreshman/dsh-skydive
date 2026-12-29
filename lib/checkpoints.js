const CONTROL_ROLES = new Set(['button', 'combobox', 'hyperlink', 'menuitem', 'tabitem'])

// Select the smallest actual control under the point. A nearby centre is
// insufficient evidence: an edit can sit immediately beside a button.
function hitTest(elements, x, y) {
  let hit = null
  let area = Infinity
  for (const el of elements || []) {
    if (!el || ![el.x, el.y, el.w, el.h].every(Number.isFinite) || el.w <= 0 || el.h <= 0) continue
    if (Math.abs(x - el.x) > el.w / 2 || Math.abs(y - el.y) > el.h / 2) continue
    const size = el.w * el.h
    if (size < area) {
      hit = el
      area = size
    }
  }
  return hit
}

export function isCheckpointClick(action, elements, numberedControl) {
  if (String(action.button || '').toLowerCase() === 'right') return true
  const target = action.x === undefined || action.y === undefined
    ? numberedControl
    : hitTest(elements, action.x, action.y)
  return CONTROL_ROLES.has(String(target?.r || '').toLowerCase())
}

export function checkpointFingerprint(cap) {
  const fg = cap.foreground || {}
  const vd = cap.virtualDesktop || {}
  const monitor = cap.monitor || {}
  const context = JSON.stringify([fg.handle, fg.pid, fg.process, fg.title, vd.index, monitor.left, monitor.top])
  const dialogs = JSON.stringify((cap.dialogTexts || []).filter(Boolean).slice().sort())
  // Exclude field values, focus and capture-local control IDs. Typing earlier
  // in a batch and sampling order changes don't prove navigation succeeded.
  const controls = new Set((cap.elements || []).slice(0, 100).filter(Boolean).map((el) => JSON.stringify([
    el.r, el.n, Math.round(el.x / 8), Math.round(el.y / 8),
    Math.round(el.w / 8), Math.round(el.h / 8), Boolean(el.modal), Boolean(el.expanded),
  ])))
  return { context, dialogs, controls }
}

export function checkpointStructureChanged(before, after) {
  if (before.context !== after.context || before.dialogs !== after.dialogs) return true
  if (before.controls.size === 0 || after.controls.size === 0) return false
  let added = 0
  let removed = 0
  for (const el of after.controls) if (!before.controls.has(el)) added++
  for (const el of before.controls) if (!after.controls.has(el)) removed++
  // UIA enumeration has a budget, so one extra or missing control is weak
  // evidence. Require a replacement or multiple additions/removals.
  return added + removed >= 2
}

export function checkpointControlsMatch(before, after) {
  return before.controls.size === after.controls.size && [...before.controls].every(el => after.controls.has(el))
}

export function checkpointPixelsChanged(before, after) {
  if (Number(after.changedPixels) >= 12) return true
  return Boolean(after.hash && before.hash !== after.hash && Number(after.hammingDiff) >= 3)
}

export function checkpointIsBusy(cap) {
  return cap.busy === true || (cap.elements || []).some(el =>
    /^(ax)?progress(indicator|bar)$/i.test(String(el?.r || '').replaceAll(' ', '')) && el.determinate !== true)
}

export function isCheckpointProbe(hash) {
  return typeof hash === 'string' && /^[0-9a-f]{16}$/i.test(hash)
}

export function checkpointProbeChanged(before, after) {
  if (!isCheckpointProbe(before) || !isCheckpointProbe(after)) return false
  let bits = BigInt('0x' + before) ^ BigInt('0x' + after)
  for (let difference = 0; bits !== 0n; difference++, bits &= bits - 1n) {
    if (difference === 2) return true
  }
  return false
}

export function checkpointChangeIsOutsideControls(before, after, target) {
  if (!target) return false
  const raw = after.diffBox
  const box = Array.isArray(raw) ? raw : raw && [raw.x1, raw.y1, raw.x2, raw.y2]
  if (box?.length !== 4 || !box.every(n => Number.isFinite(n) && n >= 0 && n <= 1000) ||
      box[0] > box[2] || box[1] > box[3]) return false
  const identity = el => JSON.stringify([el.r, el.n, el.x, el.y, el.w, el.h, !!el.modal, !!el.expanded])
  const oldControls = new Map((before.elements || []).filter(Boolean).map(el => [identity(el), el]))
  const newControls = new Map((after.elements || []).filter(Boolean).map(el => [identity(el), el]))
  const changed = [...oldControls].filter(([k]) => !newControls.has(k))
    .concat([...newControls].filter(([k]) => !oldControls.has(k))).map(([, el]) => el)
  if (changed.length === 0) return false
  changed.push({ ...target, w: 0, h: 0 })
  const padding = 32
  return changed.every(({ x, y, w, h }) => [x, y, w, h].every(Number.isFinite) && w >= 0 && h >= 0 && (
    box[2] < x - w / 2 - padding || box[0] > x + w / 2 + padding ||
    box[3] < y - h / 2 - padding || box[1] > y + h / 2 + padding
  ))
}
