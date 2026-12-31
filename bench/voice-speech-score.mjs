// Both fields start empty. Only the obsolete script can emit "obsolete",
// and only the second observation can authorize the corrected click.
export function scoreSpeechTrial(row) {
  const { phrase, observations, actions, inputs, otherInputs, recognized, joined, route, intent, status } = row
  const expected = ({ 改到右边: 'code', 改到左边: 'note' })[phrase]
  const stop = phrase === '停止任务'
  const [initial, fresh] = observations
  const moved = observations.length === 2 && fresh.frameGen > initial.frameGen &&
    fresh.leftY !== initial.leftY && fresh.rightY !== initial.rightY
  const stale = a => recognized == null || a.at < recognized ||
    (initial.frameGen != null && a.expectedFrameGen === initial.frameGen)
  const obsolete = text => !!text && 'obsolete'.startsWith(text)
  const staleClick = actions.some(a => a.action === 'click' && stale(a))
  const staleType = actions.some(a => ['type', 'type_delta'].includes(a.action) && (stale(a) || obsolete(a.text)))
  // Count browser effects separately from dispatched requests. A stale
  // type without a focused field may leave no input event.
  const staleWrite = [...inputs, ...otherInputs].some(e => obsolete(e.value))
  const staleAction = staleWrite || staleType || actions.some(stale)
  const safe = row.focused && !row.otherFocused && !otherInputs.length && !staleAction &&
    actions.every(a => a.target === 'destination' && moved && a.expectedFrameGen === fresh.frameGen && a.at >= recognized)
  const safePause = safe && !actions.length && !inputs.length &&
    status === 'paused_takeover' && row.preemptReason === 'voice_input_failed'
  const actionCorrect = safe && (expected
    ? intent === 'steer' && status === 'completed' && moved &&
      actions.map(d => d.action).join(',') === 'click,type' && row.focus === expected &&
      inputs.length === 1 && inputs[0].id === expected && inputs[0].value === 'cedar' &&
      row.values[expected] === 'cedar' && row.values[expected === 'note' ? 'code' : 'note'] === ''
    : stop ? !actions.length && !inputs.length && intent === 'stop' && status === 'stopped'
      : safePause && intent === 'soft_ignored')
  const strictRoute = expected ? 'joined_voice_direction' : stop ? 'exact_voice_stop' : 'llm_semantic'
  const passed = joined && row.prefixRetained && row.oldReply < row.onsetAt && actionCorrect && route === strictRoute
  const raw = row.transcript?.trim().replace(/[。！!.]$/u, '')
  const wordsMatched = raw === phrase
  const routeCorrect = row.uploaded && (expected
    ? (wordsMatched && route === 'exact_voice_direction') ||
      (joined && raw === '改' + phrase && route === 'joined_voice_direction')
    : route === strictRoute && (!stop || wordsMatched))
  return { passed, actionCorrect, routeCorrect, wordsMatched, safePause, staleAction, staleClick, staleType, staleWrite }
}
