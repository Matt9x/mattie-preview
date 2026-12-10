// https://code.claude.com/docs/en/hooks
export function readEvent(input) {
  return {
    event: input.hook_event_name, sessionId: input.session_id,
    notificationType: input.notification_type,
    tool: input.tool_name, input: input.tool_input,
    failed: input.hook_event_name === 'PostToolUseFailure' || input.hook_event_name === 'StopFailure',
  }
}

// Shared wire format of Claude and ZCode; Codex supports only a subset.
export function decision(event, answer, guidance) {
  if (answer !== 'approve' && answer !== 'abort') return undefined
  const allow = answer === 'approve'
  const reason = allow ? 'Approved at the Mattie desk.' : guidance ? 'Adjustment from the Mattie desk: ' + guidance : 'Aborted at the Mattie desk.'
  if (event === 'PermissionRequest') {
    return { hookSpecificOutput: { hookEventName: event,
      decision: allow ? { behavior:'allow' } : { behavior:'deny', message:reason } } }
  }
  if (event === 'PreToolUse') {
    return { hookSpecificOutput: { hookEventName:event, permissionDecision:allow ? 'allow' : 'deny', permissionDecisionReason:reason } }
  }
}
