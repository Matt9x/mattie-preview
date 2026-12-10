// https://developers.openai.com/codex/hooks
// openai/codex rust-v0.169.0, hooks/src/engine/output_parser.rs:
// a bare PreToolUse permissionDecision:allow is unsupported. continue:true
// resumes normal processing with the host's sandbox/approval policy intact.
import { decision as standardDecision, readEvent as readStandard } from './claude.mjs'

export function readEvent(raw) {
  const event = readStandard(raw)
  const result = raw.tool_response
  if (event.event === 'PostToolUse') {
    const exitCode = result?.exit_code ?? result?.exitCode ?? result?.metadata?.exit_code
    event.failed = result?.isError === true || (Number.isInteger(exitCode) && exitCode !== 0)
    // Codex can send the rendered Bash result as a string, including this header.
    if (typeof result === 'string') event.failed = /^(?:Process exited with code|Exit code:) [1-9]\d*\b/im.test(result.slice(0,512))
  }
  return event
}

export function decision(event, answer, guidance) {
  if (event === 'PreToolUse' && answer === 'approve') return { continue:true }
  return standardDecision(event, answer, guidance)
}
