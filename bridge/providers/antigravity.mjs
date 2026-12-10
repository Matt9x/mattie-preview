// https://antigravity.google/docs/hooks — allow delegates to the next hook or
// default policy. auto_approve and permission overrides have different effects.
export function readEvent(input) {
  return { event:input.hookEventName, sessionId:input.conversationId,
    tool:input.toolCall?.name, input:input.toolCall?.args,
    failed: typeof input.error === 'string' && input.error.trim().length > 0 }
}

export function decision(event, answer, guidance) {
  if (event !== 'PreToolUse') return undefined
  if (answer === 'approve') return { decision:'allow' }
  if (answer === 'abort') return { decision:'deny', reason:guidance ? 'Adjustment from the Mattie desk: ' + guidance : 'Aborted at the Mattie desk.' }
}
