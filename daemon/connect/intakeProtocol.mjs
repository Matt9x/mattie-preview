import { createHash } from 'node:crypto'
import { isCausalRelativePath } from '../governance/causalRollback.mjs'

export const intakeEventPath = '/api/intake/event'
export const connectDetectPath = '/api/connect/detect'
export const connectPingPath = '/api/connect/test-ping'

export const intakeLifecycle = Object.freeze({
  started: { status: 'THINKING', audit: 'task_started' },
  progress: { status: 'CODING', audit: 'task_progress' },
  completed: { status: 'COMPLETED', audit: 'task_completed' },
  failed: { status: 'IDLE', audit: 'task_failed' },
})

const fields = new Set(['source', 'sessionId', 'project', 'provider', 'type', 'summary', 'paths', 'command', 'intentScope'])
const completionFields = new Set([...fields, 'workspaceKey', 'stepId', 'contractVersion', 'contextVersion', 'touchedPaths',
  'preconditionPaths', 'baseCommit', 'operation'])
const contextFields = new Set(['source', 'sessionId', 'project', 'provider', 'type', 'summary', 'workspaceKey',
  'contextVersion', 'gitHead', 'fileFingerprints', 'reason'])
const operations = new Set(['edit', 'schema_change', 'email_send', 'external_send', 'git_push'])
const scopeFields = new Set(['summary', 'allowedPaths', 'forbiddenPaths', 'allowSchemaChange', 'allowExternalSend', 'allowGitPush'])
const limit = { project: 128, provider: 64, summary: 512, command: 2048 }

function check(valid, message) {
  if (!valid) throw Object.assign(new Error(message), { status: 400 })
}

function object(value, keys, name) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected ' + name + ' to be an object.')
  check(Object.keys(value).every(key => keys.has(key)), 'Unknown field in ' + name + '.')
}

function line(value, name, maxLength, allowWhitespace = false) {
  const controls = allowWhitespace ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f\u0085\u2028\u2029]/
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength && !controls.test(value),
    'Invalid ' + name + ' (1–' + maxLength + ' characters).')
  return value.trim()
}

function paths(value, name, maximum, maxLength) {
  check(Array.isArray(value) && value.length <= maximum, 'Invalid ' + name + ' (up to ' + maximum + ' paths).')
  return value.map(path => line(path, name + ' entry', maxLength))
}

function causalPaths(value, name) {
  check(Array.isArray(value) && value.length <= 32 && value.every(isCausalRelativePath), 'Invalid ' + name + ' relative paths.')
  return [...new Set(value)]
}

function causalVersion(value, name, minimum = 0) {
  check(Number.isSafeInteger(value) && value >= minimum, 'Invalid ' + name + '.')
  return value
}

function causalIdentifier(value, name) {
  check(typeof value === 'string' && /^[a-z\d][\w.:-]{0,127}$/i.test(value), 'Invalid ' + name + '.')
  return value
}

function intentScope(value) {
  object(value, scopeFields, 'intentScope')
  const scope = { summary: line(value.summary, 'intentScope.summary', 300) }
  for (const name of ['allowedPaths', 'forbiddenPaths']) {
    if (value[name] !== undefined) scope[name] = paths(value[name], 'intentScope.' + name, 64, 300)
  }
  for (const name of ['allowSchemaChange', 'allowExternalSend', 'allowGitPush']) {
    if (value[name] === undefined) continue
    check(typeof value[name] === 'boolean', 'Invalid intentScope.' + name + '.')
    scope[name] = value[name]
  }
  return scope
}

export function readIntakeEvent(value) {
  object(value, value?.type === 'completed' ? completionFields : value?.type === 'context_updated' ? contextFields : fields, 'event')
  const { source, sessionId, type } = value
  check(typeof source === 'string' && /^[a-z\d][\w.-]{0,47}$/i.test(source), 'Invalid source identifier.')
  check(typeof sessionId === 'string' && /^[a-z\d][\w.@:/-]{0,127}$/i.test(sessionId), 'Invalid sessionId.')
  check(typeof type === 'string' && (Object.hasOwn(intakeLifecycle, type) || type === 'approval_requested' || type === 'context_updated'), 'Unknown event type.')
  const event = { source, sessionId, type }
  for (const name of ['project', 'provider', 'summary']) event[name] = line(value[name], name, limit[name])
  if (value.paths !== undefined) event.paths = paths(value.paths, 'paths', 32, 240)
  if (value.command !== undefined) event.command = line(value.command, 'command', limit.command, true)
  if (value.intentScope !== undefined) event.intentScope = intentScope(value.intentScope)
  check(type !== 'approval_requested' || event.command, 'command is required for approval_requested.')
  if (value.workspaceKey !== undefined) event.workspaceKey = causalIdentifier(value.workspaceKey, 'workspaceKey')
  if (type === 'completed') {
    if (value.stepId !== undefined) event.stepId = causalIdentifier(value.stepId, 'stepId')
    if (value.contractVersion !== undefined) event.contractVersion = causalVersion(value.contractVersion, 'contractVersion')
    if (value.contextVersion !== undefined) event.contextVersion = causalVersion(value.contextVersion, 'contextVersion')
    if (value.touchedPaths !== undefined) event.touchedPaths = causalPaths(value.touchedPaths, 'touchedPaths')
    if (value.preconditionPaths !== undefined) event.preconditionPaths = causalPaths(value.preconditionPaths, 'preconditionPaths')
    if (value.baseCommit !== undefined) {
      check(typeof value.baseCommit === 'string' && /^(?![-.])[\w./~^@-]{1,160}$/.test(value.baseCommit), 'Invalid baseCommit.')
      event.baseCommit = value.baseCommit
    }
    if (value.operation !== undefined) {
      check(operations.has(value.operation), 'Unknown completed operation.')
      event.operation = value.operation
    }
  }
  if (type === 'context_updated') {
    check(event.workspaceKey, 'workspaceKey is required for context_updated.')
    if (value.contextVersion !== undefined) event.contextVersion = causalVersion(value.contextVersion, 'contextVersion', 1)
    if (value.gitHead !== undefined) {
      check(typeof value.gitHead === 'string' && /^[a-f\d]{7,64}$/i.test(value.gitHead), 'Invalid gitHead.')
      event.gitHead = value.gitHead.toLowerCase()
    }
    if (value.reason !== undefined) event.reason = line(value.reason, 'reason', 200)
    check(value.fileFingerprints && typeof value.fileFingerprints === 'object' && !Array.isArray(value.fileFingerprints), 'Expected a fileFingerprints object.')
    const fingerprints = Object.entries(value.fileFingerprints)
    check(fingerprints.length <= 128 && fingerprints.every(([name, fingerprint]) => isCausalRelativePath(name) &&
      typeof fingerprint === 'string' && /^[\w.+:/=-]{1,160}$/.test(fingerprint)), 'Invalid fileFingerprints.')
    event.fileFingerprints = Object.fromEntries(fingerprints)
  }
  return event
}

export function intakeSessionId({ source, provider, sessionId }) {
  const digest = createHash('sha256').update(JSON.stringify([source, provider, sessionId])).digest('hex')
  return 'intake-' + digest.slice(0, 24)
}
