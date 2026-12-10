import type { IntentScope } from './decisionEngine'

export interface IntentContract {
  id: string
  sessionKey: string
  version: number
  summary: string
  allowedPaths: string[]
  forbiddenPaths: string[]
  allowSchemaChange: boolean
  allowExternalSend: boolean
  allowGitPush: boolean
  createdAt: number
  updatedAt: number
  history: Array<{
    version: number
    summary: string
    changedFields: string[]
    updatedAt: number
  }>
}

const defaults = {
  summary: 'Continue the current task within its workspace',
  allowedPaths: [] as string[],
  forbiddenPaths: [] as string[],
  allowSchemaChange: false,
  allowExternalSend: false,
  allowGitPush: false,
}
const fields = Object.keys(defaults) as Array<keyof typeof defaults>
const paths = (values: string[]) => [...new Set(values.map(value => value.trim().slice(0, 300)).filter(Boolean))].slice(0, 64)

export function amendLocalContract(sessionKey: string, current: IntentContract | undefined, scope: IntentScope, now: number): IntentContract {
  const before = current ?? defaults
  const values = {
    summary: (scope.summary || before.summary).trim().slice(0, 300) || before.summary,
    allowedPaths: paths(scope.allowedPaths ?? before.allowedPaths),
    forbiddenPaths: paths(scope.forbiddenPaths ?? before.forbiddenPaths),
    allowSchemaChange: scope.allowSchemaChange ?? before.allowSchemaChange,
    allowExternalSend: scope.allowExternalSend ?? before.allowExternalSend,
    allowGitPush: scope.allowGitPush ?? before.allowGitPush,
  }
  const changedFields = fields.filter(field => JSON.stringify(values[field]) !== JSON.stringify(before[field]))
  const version = (current?.version ?? 0) + 1
  return {
    ...values, sessionKey, id: current?.id ?? sessionKey, version, createdAt: current?.createdAt ?? now, updatedAt: now,
    history: [...(current?.history ?? []), { version, summary: values.summary, changedFields, updatedAt: now }],
  }
}
