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
    el.r, el.n, Math.round(el.x / 8), Math.round(el.y / 8), Boolean(el.modal), Boolean(el.expanded),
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

export function checkpointPixelsChanged(before, after) {
  if (Number(after.changedPixels) >= 12) return true
  return Boolean(after.hash && before.hash !== after.hash && Number(after.hammingDiff) >= 3)
}
