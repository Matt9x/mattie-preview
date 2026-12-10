import { agentIds, agentProfiles, type AgentId } from './commsTypes'

export function extractMentions(text: string, members: readonly AgentId[] = agentIds): string[] {
  const allowed = new Set<string>([...members, 'all'])
  const matches = text.matchAll(/(?:^|[^\p{L}\p{N}_@.\-])@([a-z][a-z0-9_-]*)(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/giu)
  return [...new Set([...matches].map(match => match[1].toLowerCase()).filter(id => allowed.has(id)))]
}

export function matchMentions(query: string, members: readonly AgentId[], includeAll = true): string[] {
  const prefix = query.toLowerCase().replace(/^@/, '')
  const matches: string[] = members.filter(id => id.startsWith(prefix) || agentProfiles[id].name.toLowerCase().startsWith(prefix))
  if (includeAll && 'all'.startsWith(prefix)) matches.push('all')
  return matches
}

export function mentionAtCaret(text: string, caret: number) {
  const match = /(?:^|[^\p{L}\p{N}_@.\-])@([a-z0-9_-]*)$/iu.exec(text.slice(0, caret))
  if (!match) return null
  const start = caret - match[1].length - 1
  const end = caret + (/^[a-z0-9_-]*/i.exec(text.slice(caret))?.[0].length ?? 0)
  return { start, end, query: match[1] }
}
