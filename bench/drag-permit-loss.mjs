// Deterministic timing model only. No desktop, microphone, network or timers.
// Run with node bench/drag-permit-loss.mjs. Times start at simulated left-down.
import { pathToFileURL } from 'node:url'

// Idealized continuous strong speech, 20 ms frames. Candidate retry +40 ms,
// onset retry +80 ms, then metadata sync +80 ms (silent transport timeout).
const notices = [['candidate', 40], ['retry', 80], ['onset', 140], ['onsetRetry', 220], ['sync', 300]]
const all = notices.map(([channel]) => channel)
const policies = ['notifications', 'up-only', 'both', 'before-entry']

// The native path rounds interpolated offsets to the nearest even integer on ties.
function offset(delta, step, steps) {
  const n = delta * (step / steps)
  const floor = Math.floor(n)
  return n - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(n)
}

// One pending challenge, scoped to one drag stage. A new request, a veto or
// cancellation invalidates the previous challenge. Times share a virtual clock.
export function permitCheck({ guardId, dragId, stage, sent, deadline }) {
  let pending = true
  return (reply, now) => {
    if (!pending) return false
    pending = false
    return reply?.guardId === guardId && reply.dragId === dragId && reply.stage === stage &&
      reply.sent === sent && reply.quiet === true && Number.isFinite(reply.start) &&
      reply.start >= sent && reply.end === reply.start + 20 &&
      reply.end <= now && now - reply.end <= 12 && now < deadline
  }
}

export function simulateDrag({ steps = 18, speechAt = 0, lost = [], policy = 'both',
  noticeMs = 4, roundTripMs = 8, timeoutMs = 52, offline = false, audioStalled = false,
  targetRadius = 4, distance = 360, framePhase = 0 }) {
  if (!policies.includes(policy) || !Number.isInteger(steps) || steps < 6 || steps > 24 ||
      ![noticeMs, roundTripMs, timeoutMs, targetRadius, framePhase].every(n => Number.isFinite(n) && n >= 0) ||
      !Number.isInteger(distance) || distance < 1 || distance > 900 || targetRadius >= distance || framePhase >= 20 ||
      !Array.isArray(lost) || lost.some(name => !all.includes(name)) ||
      !(Number.isFinite(speechAt) && speechAt >= 0 || speechAt === Infinity)) throw new RangeError('Invalid simulation settings')
  // First effective notice only. If earlier messages succeeded, retry/sync
  // would not be necessary. A missing response is modeled as silent loss.
  const first = offline || audioStalled ? null : notices.find(([channel]) => !lost.includes(channel))
  const cancelAt = first ? speechAt + first[1] + noticeMs : Infinity
  const inZone = step => distance - offset(distance, step, steps) <= targetRadius
  const checks = []
  let at = 0
  let moved = 0
  function finish(reason) {
    return { policy, steps, at, moved, x: 100 + offset(distance, moved, steps), targetRadius,
      inTarget: inZone(moved), anyReleaseCommit: true, midRoute: moved > 0 && !inZone(moved),
      falsePause: speechAt === Infinity && reason !== 'normal',
      completedLastMove: moved === steps, normalUp: reason === 'normal',
      cleanupUp: reason !== 'normal', reason, checks }
  }
  function wait(ms) {
    at += ms
    if (cancelAt > at) return true
    at = cancelAt
    return false
  }
  function gate(stage) {
    // Wait for a full 20 ms frame starting at or after request receipt. The
    // idealized continuous voice is audible in any frame overlapping speech.
    const sent = at
    const request = { guardId: 1, dragId: 1, stage, sent, deadline: sent + timeoutMs }
    const consume = permitCheck(request)
    const received = sent + roundTripMs / 2
    const start = framePhase + 20 * Math.ceil((received - framePhase) / 20)
    const end = start + 20
    const arrival = offline || audioStalled ? Infinity : end + roundTripMs / 2
    const reply = { ...request, start, end, quiet: speechAt >= end }
    const outcome = !wait(Math.min(arrival - sent, timeoutMs)) ? 'notice' :
      arrival >= request.deadline ? 'timeout' : consume(reply, at) ? 'allow' : reply.quiet ? 'stale' : 'veto'
    checks.push({ stage, sent, sampled: end <= at && !offline && !audioStalled ? end : null, at, outcome })
    return outcome === 'allow' ? null : finish(outcome)
  }
  // SkydiveNative.cs: 20 ms after DOWN, 8 ms after each move, 18 ms before UP.
  if (!wait(20)) return finish('notice')
  while (moved < steps) {
    if (policy === 'before-entry' && !inZone(moved) && inZone(moved + 1)) {
      const stopped = gate('entry')
      if (stopped) return stopped
    }
    if (moved === steps - 1 && policy === 'both') {
      const stopped = gate('last-move')
      if (stopped) return stopped
    }
    moved++
    if (!wait(8)) return finish('notice')
  }
  if (!wait(18)) return finish('notice')
  if (policy !== 'notifications') {
    const stopped = gate('mouse-up')
    if (stopped) return stopped
  }
  return finish('normal')
}

export function lossMatrix() {
  const cases = {
    quiet: { speechAt: Infinity },
    candidateLost: { lost: all.slice(0, 1) },
    candidatesLost: { lost: all.slice(0, 2) },
    syncOnly: { lost: all.slice(0, 4) },
    noticesLost: { lost: all },
    offline: { offline: true },
    quietOffline: { offline: true, speechAt: Infinity },
    quietStalled: { audioStalled: true, speechAt: Infinity },
    wide: { lost: all, targetRadius: 30 },
    short: { lost: all, targetRadius: 0, distance: 5 },
    lateSpeech: { lost: all, speechAt: 181 },
    afterLastSample: { lost: all, speechAt: 241 },
  }
  return Object.entries(cases).flatMap(([scenario, settings]) =>
    policies.map(policy => ({ scenario, ...simulateDrag({ ...settings, policy }) })))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({
    scope: 'Hypothetical client checks, idealized speech and transport. Cleanup UP can still drop at the current position. No OS or application outcomes measured. completedLastMove is step completion, not proof that an application accepted the drop.',
    units: 'ms from left-down', notices, rows: lossMatrix(),
  }, null, 2))
}
