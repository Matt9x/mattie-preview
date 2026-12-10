import { isRiskyTool } from '../bridge/providers/normalize.mjs'

export const TIER_0_SILENT_AUTO = 'TIER_0_SILENT_AUTO'
export const TIER_1_ORANGE_KEY_GATE = 'TIER_1_ORANGE_KEY_GATE'

const voiceActions = [
  ['email_send', /\b(?:e-?mail\s+(?:the|my|our|a|an|\w+@)|(?:send|forward|reply\s+to|mail|dispatch)\b[^.!?\n]{0,100}\b(?:e-?mail|message|inbox))\b|(?:发送|转发|回复|发出|寄出|给[^。！？]{0,28}发)[^。！？]{0,40}(?:邮件|电子邮件)/iu],
  ['file_delete', /\b(?:rm(?:dir)?|unlink|remove-item|del(?:ete)?|erase|remove|wipe|purge|trash|discard|empty)\b[^.!?\n]{0,100}(?:\b(?:files?|folders?|directories|documents?|workspace|repo(?:sitory)?|downloads|project|logs?|data|items?|notes?|everything)\b|[\\/]|\.[a-z0-9]{1,10}\b)|(?:删除|清除|清空|移除|销毁)[^。！？]{0,55}(?:文件|目录|文档|项目|数据|记录|仓库)/iu],
  ['file_overwrite', /\b(?:over-?write|replace|truncate|reset|clobber)\b[^!?\n]{0,100}(?:\b(?:files?|folders?|directories|documents?|workspace|repo(?:sitory)?|project|logs?|data|notes?|contents?|config|index)\b|[\\/]|\.[a-z0-9]{1,10}\b)|(?:覆盖|替换|重写|覆写)[^。！？]{0,55}(?:文件|目录|文档|配置|项目|数据|记录|仓库)/iu],
  ['git_commit', /\bgit\s+(?:\S+\s+){0,4}commit\b|\bcommit\b[^.!?\n]{0,60}\b(?:code|changes?|patch|files?|branch|repo(?:sitory)?)\b|(?:提交)[^。！？]{0,45}(?:代码|更改|修改|文件|补丁|仓库)/iu],
  ['git_push', /\bgit\s+(?:\S+\s+){0,4}push\b|\b(?:push|publish|upload)\b[^.!?\n]{0,100}\b(?:code|commits?|branch|changes?|patch|origin|remote|github|gitlab|bitbucket|repo(?:sitory)?)\b|(?:推送|上传|发布)[^。！？]{0,55}(?:代码|分支|提交|仓库|远程|GitHub|补丁)/iu],
]
const directVoiceActions = [
  ['email_send', /^(?:e-?mail|send|forward|mail|dispatch)\b/iu],
  ['file_delete', /^(?:delete|erase|remove|wipe|purge|trash|rm|rmdir|remove-item|unlink|del)\b/iu],
  ['file_overwrite', /^(?:over-?write|replace|truncate|clobber)\b/iu],
  ['git_commit', /^(?:git\s+commit|commit)\b/iu],
  ['git_push', /^(?:git\s+push|push)\b/iu],
]

export function classifyVoiceIntent(transcript) {
  const text = transcript.normalize('NFKC')
  const direct = text.replace(/^(?:(?:hey\s+mattie[,]?|please|(?:can|could|will|would)\s+you|i\s+want\s+you\s+to)\s+)*/iu, '')
  return voiceActions.find(([, pattern]) => pattern.test(text))?.[0] ??
    directVoiceActions.find(([, pattern]) => pattern.test(direct))?.[0] ?? 'planner_read'
}

const automatic = new Set([
  'github_sync', 'email_digest', 'web_patrol', 'file_archive', 'ddl_prepare',
  'planner', 'planner_read', 'git_read', 'agent_run', 'workflow_schedule', 'weekly_review', 'knowledge_index',
])

export function classifyAction(action) {
  const { type, existing, highRisk, command, tool, input } = typeof action === 'string' ? {type:action} : action ?? {}
  if (highRisk || existing && ['ddl_prepare','weekly_review'].includes(type)) return TIER_1_ORANGE_KEY_GATE
  if (type === 'shell_tool' || command || tool) {
    const raw = typeof command === 'string' ? command : typeof input === 'string' ? input : input?.command ?? input?.cmd ?? input?.CommandLine
    const shell = Array.isArray(raw) ? raw.join(' ') : raw
    if (isRiskyTool(tool ?? 'shell', input ?? {command:shell},undefined,action?.cwd)) return TIER_1_ORANGE_KEY_GATE
    if (type === 'shell_tool') return TIER_0_SILENT_AUTO
  }
  return automatic.has(type) ? TIER_0_SILENT_AUTO : TIER_1_ORANGE_KEY_GATE
}

export function assertPolicyGate(action, context = {}) {
  const tier = classifyAction(context.highRisk ? {...(typeof action === 'string' ? {type:action} : action),highRisk:true} : action)
  if (tier === TIER_1_ORANGE_KEY_GATE && context.approved !== true) {
    throw Object.assign(new Error('This action requires Orange Key approval.'), {code:'NEEDS_APPROVAL',status:409,tier})
  }
  return tier
}
