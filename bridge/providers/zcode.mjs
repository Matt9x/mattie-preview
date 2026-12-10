// https://zcode.z.ai/en/docs/hooks — both input naming styles are supported.
import { readEvent as readSnakeCase } from './claude.mjs'
export { decision } from './claude.mjs'

export function readEvent(input) {
  return readSnakeCase({
    hook_event_name: input.hook_event_name ?? input.hookEventName,
    session_id: input.session_id ?? input.sessionId,
    tool_name: input.tool_name ?? input.toolName,
    tool_input: input.tool_input ?? input.toolInput,
  })
}
