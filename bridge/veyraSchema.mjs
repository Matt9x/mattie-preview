// Pure wire checks shared by the loopback peer and the desk. No transport or credentials.
export const taskStates = Object.freeze({
  queued: ['THINKING', 'queued'],
  waiting: ['THINKING', 'waiting_event'],
  running: ['CODING', 'running'],
  reviewing: ['THINKING', 'reviewing'],
  awaiting: ['NEEDS_APPROVAL', 'awaiting_decision'],
  paused: ['IDLE', 'paused'],
  taken_over: ['IDLE', 'taken_over'],
  ready: ['COMPLETED', 'ready_unverified'],
  verified: ['COMPLETED', 'verified'],
  blocked: ['IDLE', 'blocked'],
  failed: ['IDLE', 'failed'],
  canceled: ['IDLE', 'canceled'],
})

export const posture = value => ['co_pilot', 'deep_work', 'away'].includes(value)
export const index = value => Number.isInteger(value) && value >= 0 && value < 4
export const count = value => Number.isSafeInteger(value) && value >= 0
export const positive = value => count(value) && value > 0
const matches = (value, regex) => typeof value === 'string' && regex.test(value)
export const veyraOrigin = value => matches(value, /^veyra:[0-9a-f]{16}$/)
export const taskId = value => matches(value, /^[0-9a-f]{12}$/)
const ref = value => matches(value, /^[a-zA-Z0-9_-]{4,64}$/)
export const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const unique = (items, key) => new Set(items.map(item => item[key])).size === items.length
export const READ = 'projection.read'
export const DECIDE = 'projection.decide'
export const POSTURE = 'projection.posture'
export const REMOTE = 'projection.remote'
export const allCapabilities = [DECIDE, POSTURE, READ, REMOTE]
export function validCapabilities(list) {
  return Array.isArray(list) && list.includes(READ) && list.every((item, i) =>
    allCapabilities.includes(item) && (!i || item > list[i-1]))
}
export const approvalRef = value => matches(value, /^[A-Za-z0-9_-]{8,64}$/)
export const commandId = value => matches(value, /^[A-Za-z0-9_-]{16,64}$/)
export const decisionId = value => matches(value, /^[0-9a-f]{16}$/)
export const safeLine = (s, max) => typeof s === 'string' && Boolean(s.trim()) && Array.from(s).length <= max &&
  !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s)
export const utc = s => matches(s, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,19) === s.slice(0,19)
const actions = (list, allowed) => Array.isArray(list) && list.length > 0 &&
  new Set(list).size === list.length && list.every(item => allowed.includes(item))

export function validVeyraDecision(d) {
  return exact(d, ['decisionId','title','expiresAt','allowedActions','destinationsCount','reviewRequired','hasFileCheck']) &&
    decisionId(d.decisionId) && safeLine(d.title, 80) && utc(d.expiresAt) && actions(d.allowedActions,['approve','reject']) &&
    (d.allowedActions.length === 1 || d.allowedActions[0] === 'approve') && count(d.destinationsCount) &&
    d.destinationsCount <= 24 && typeof d.reviewRequired === 'boolean' && typeof d.hasFileCheck === 'boolean'
}

export function validMattieDecision(d) {
  if (!exact(d, ['approvalRef','remoteAllowed','blockedReason','allowedActions','headline','intentStatus','expiresAt']) ||
      !safeLine(d.headline,120) || !utc(d.expiresAt) ||
      !['aligned','uncertain','scope_conflict','high_risk'].includes(d.intentStatus)) return false
  if (d.remoteAllowed === true) return approvalRef(d.approvalRef) && d.blockedReason === null &&
    actions(d.allowedActions,['approve','abort','abort_with_guidance'])
  return d.remoteAllowed === false && d.approvalRef === null && Array.isArray(d.allowedActions) && !d.allowedActions.length &&
    ['causal_rollback','fleet_managed','desk_only','local_only','queued','policy_denied'].includes(d.blockedReason)
}

const envelope = ['type', 'protocol', 'direction', 'origin', 'epoch', 'seq', 'observedAt', 'availability']

function snapshot(value, direction, fields) {
  return exact(value, [...envelope, ...fields]) && value.type === 'projection.snapshot' && value.protocol === 3 &&
    value.direction === direction && positive(value.epoch) && positive(value.seq) &&
    matches(value.observedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/) &&
    Number.isFinite(Date.parse(value.observedAt)) &&
    new Date(value.observedAt).toISOString().slice(0, 19) === value.observedAt.slice(0, 19)
}

const failures = [null, 'blocked_policy', 'budget_exceeded', 'review_rejected', 'provider_error', 'timeout', 'internal', 'user_canceled']
const kinds = ['extract', 'engineering', 'experiment', 'research', 'office', 'computer', 'other']
const taskFields = ['taskId', 'revision', 'taskStatus', 'animationStatus', 'verificationState', 'verificationScope',
  'needsDecision', 'paused', 'readOnly', 'failureCategory', 'taskKind', 'displayAlias', 'stepCount', 'budget']

function validTask(t, decide, observedAt) {
  if (t?.readOnly === false) {
    if (!decide || t.taskStatus !== 'awaiting' || !validVeyraDecision(t.decision) ||
        Date.parse(t.decision.expiresAt) <= Date.parse(observedAt) || !exact(t, [...taskFields,'decision'])) return false
  } else if (!exact(t, taskFields) || t.readOnly !== true) return false
  if (!taskId(t.taskId) || !positive(t.revision) ||
      typeof t.taskStatus !== 'string' || !Object.hasOwn(taskStates, t.taskStatus)) return false
  const [animation, state] = taskStates[t.taskStatus]
  const b = t.budget
  return t.animationStatus === animation && t.verificationState === state &&
    t.verificationScope === (state === 'verified' ? 'file_checks_v1' : 'none') &&
    t.needsDecision === (state === 'awaiting_decision') && t.paused === (state === 'paused' || state === 'taken_over') &&
    failures.includes(t.failureCategory) && kinds.includes(t.taskKind) && count(t.stepCount) && t.stepCount <= 8 &&
    typeof t.displayAlias === 'string' && t.displayAlias.length > 0 && Array.from(t.displayAlias).length <= 40 &&
    exact(b, ['currency', 'estimate', 'spent', 'limit', 'accounting']) && b.currency === 'micro_usd' &&
    count(b.estimate) && count(b.spent) && count(b.limit) && ['measured', 'upper_bound'].includes(b.accounting)
}

export function isVeyraSnapshot(value, caps = [READ]) {
  return snapshot(value, 'veyra_to_mattie', ['mode', 'tasks']) && veyraOrigin(value.origin) &&
    ['demo', 'live'].includes(value.mode) && ['online', 'unavailable'].includes(value.availability) &&
    Array.isArray(value.tasks) && value.tasks.length <= 24 && value.tasks.every(t => validTask(t, caps.includes(DECIDE), value.observedAt)) && unique(value.tasks, 'taskId')
}

function slot(value) {
  if (value === null) return true
  if (value?.kind === 'veyra_ref') return exact(value, ['kind', 'origin', 'taskId']) &&
    veyraOrigin(value.origin) && taskId(value.taskId)
  if (!['bridge', 't3'].includes(value?.source)) return false
  return value.kind === 'session' ? exact(value, ['kind', 'source', 'sessionRef']) && ref(value.sessionRef) :
    value.kind === 'restricted' && exact(value, ['kind', 'source', 'reason']) && value.reason === 'source_unauthorized'
}

const providers = ['claude', 'codex', 'zcode', 'dsh', 'antigravity', 'local', 'mock', 't3', 'other']
const statuses = ['IDLE', 'THINKING', 'CODING', 'TOOL_EXEC', 'NEEDS_APPROVAL', 'COMPLETED']
const sessionFields = ['sessionRef', 'providerKind', 'status', 'bridgeIndex', 'paused', 'needsDecision']
function session(value, decide) {
  const fields = value?.decision === undefined ? sessionFields : [...sessionFields, 'decision']
  if (fields !== sessionFields && (!decide || value.status !== 'NEEDS_APPROVAL' || value.needsDecision !== true ||
      !validMattieDecision(value.decision) ||
      (value.decision.remoteAllowed && (value.bridgeIndex === null || value.runRef !== undefined)))) return false
  return (exact(value, fields) || (exact(value, [...fields, 'runRef', 'turn']) &&
    ref(value.runRef) && positive(value.turn))) && ref(value.sessionRef) &&
    providers.includes(value.providerKind) && statuses.includes(value.status) &&
    (value.bridgeIndex === null || index(value.bridgeIndex)) && typeof value.paused === 'boolean' &&
    typeof value.needsDecision === 'boolean'
}

function run(value) {
  return exact(value, ['fleetRef', 'runRef', 'phase', 'turn', 'maxTurns', 'pendingCount']) &&
    ref(value.fleetRef) && ref(value.runRef) && ['waiting', 'running', 'comparing'].includes(value.phase) &&
    positive(value.maxTurns) && value.maxTurns <= 4 && count(value.turn) && value.turn <= value.maxTurns &&
    count(value.pendingCount) && value.pendingCount <= value.maxTurns
}

export const remoteId = value => matches(value,/^[a-f0-9]{16}$/)
export const camera = value => ['overview','terminal','deck'].includes(value)
export const cursor = point => exact(point,['x','y']) && count(point.x) && point.x <= 1000 && count(point.y) && point.y <= 1000
export const validRemoteLabel = value => safeLine(value,50) &&
  !/(?:\b(?:sk-|gh[pousr]_|github_pat_|ibk_|AKIA|AIza|xox[baprs]-)[a-z\d_-]{6,}|\bbearer\s+\S+|-----BEGIN [^-]*PRIVATE KEY-----|(?:api[_ -]?key|password|token|secret)\s*[:=]\s*\S)/i.test(value)

const remoteFields = ['type','protocol','direction','kind','commandId','origin','op','ownerDeviceId']
export function validRemoteCommand(frame) {
  if (frame?.type !== 'projection.command' || frame.protocol !== 3 || frame.kind !== 'mattie_remote' ||
      frame.direction !== 'veyra_to_mattie' || !commandId(frame.commandId) ||
      !matches(frame.origin,/^mattie:[a-f0-9]{16}$/) || !matches(frame.ownerDeviceId,/^[a-f0-9]{12}$/)) return false
  if (frame.op === 'request') return exact(frame,[...remoteFields,'deviceLabel']) && validRemoteLabel(frame.deviceLabel)
  if (!remoteId(frame.sessionId)) return false
  if (frame.op === 'end') return exact(frame,[...remoteFields,'sessionId','reason']) &&
    ['phone_ended','device_revoked'].includes(frame.reason)
  if (frame.op !== 'input' || !positive(frame.seq)) return false
  const fields = [...remoteFields,'sessionId','seq','key']
  switch(frame.key) {
    case 'next': case 'previous': case 'ping': return exact(frame,fields)
    case 'select_slot': return exact(frame,[...fields,'slotIndex']) && index(frame.slotIndex)
    case 'focus': return exact(frame,[...fields,'target']) && camera(frame.target)
    case 'move': case 'tap': return exact(frame,[...fields,'x','y']) && cursor({x:frame.x,y:frame.y})
    default: return false
  }
}

export function validRemoteState(frame) {
  if (!exact(frame,['type','state','sessionId','endedSessionId','deviceLabel','verificationCode','remainingSeconds','restoreCameraFocus']) ||
      frame.type !== 'desk.remote.state' || typeof frame.restoreCameraFocus !== 'boolean') return false
  if (frame.state === 'idle') return frame.sessionId === null && remoteId(frame.endedSessionId) &&
    frame.verificationCode === null && frame.deviceLabel === null && frame.remainingSeconds === 0
  return ['pending','active'].includes(frame.state) && remoteId(frame.sessionId) && frame.endedSessionId === null &&
    frame.verificationCode === frame.sessionId.slice(-4).toUpperCase() && validRemoteLabel(frame.deviceLabel) &&
    !frame.restoreCameraFocus && positive(frame.remainingSeconds) && frame.remainingSeconds <= (frame.state === 'pending' ? 45 : 600)
}

export function validViewportInput(frame) {
  if (frame?.type !== 'desk.remote.input' || !remoteId(frame.sessionId) || !positive(frame.seq)) return false
  const fields = ['type','sessionId','seq','key']
  switch(frame.key) {
    case 'next': case 'previous': case 'select_slot':
      return exact(frame,[...fields,'activeSlotIndex']) && index(frame.activeSlotIndex)
    case 'focus': return exact(frame,[...fields,'cameraFocus']) && camera(frame.cameraFocus)
    case 'move': return exact(frame,[...fields,'cursor']) && cursor(frame.cursor)
    case 'tap': {
      if (!cursor(frame.cursor)) return false
      const base = [...fields,'cursor','cameraFocus']
      return frame.cameraFocus === 'overview' ? exact(frame,base) : frame.cameraFocus === 'terminal' &&
        exact(frame,[...base,'activeSlotIndex']) && frame.activeSlotIndex === Math.min(3,Math.floor(frame.cursor.x/250))
    }
    default: return false
  }
}

function validRemoteView(r,d) {
  if (!exact(r,['state','sessionId','ownerDeviceId','seq','remainingSeconds','cameraFocus','activeSlotIndex','cursor']) ||
      r.activeSlotIndex !== d.activeSlotIndex || !count(r.seq) || !count(r.remainingSeconds)) return false
  if (!d.deskOnline) {
    if (r.state !== 'desk_offline' || r.cameraFocus !== null) return false
  } else if (!camera(r.cameraFocus) || !index(r.activeSlotIndex) ||
      (d.stageVisible ? !['idle','pending','active'].includes(r.state) : r.state !== 'stage_hidden')) return false
  if (r.state === 'active' || r.state === 'pending') {
    if (!remoteId(r.sessionId) || !matches(r.ownerDeviceId,/^[a-f0-9]{12}$/) || r.remainingSeconds < 1) return false
    return r.state === 'active' ? r.remainingSeconds <= 600 && cursor(r.cursor) :
      r.remainingSeconds <= 45 && r.seq === 0 && r.cursor === null
  }
  return r.ownerDeviceId === null && r.sessionId === null && r.seq === 0 && r.remainingSeconds === 0 && r.cursor === null
}

export function isMattieSnapshot(value, caps = [READ]) {
  const fields = ['desk','sessions','fleet']
  if (caps.includes(REMOTE)) fields.push('remote')
  if (!snapshot(value, 'mattie_to_veyra', fields) ||
      !matches(value.origin, /^mattie:[0-9a-f]{16}$/) ||
      !['online', 'stage_hidden', 'desk_offline'].includes(value.availability)) return false
  const { desk: d, sessions, fleet } = value
  if (!exact(d, ['deskOnline', 'stageVisible', 'configuredPosture', 'effectivePosture', 'activeSlotIndex', 'slots']) ||
      d.deskOnline !== (value.availability !== 'desk_offline') || d.stageVisible !== (value.availability === 'online') ||
      !posture(d.configuredPosture) || !Array.isArray(d.slots) || d.slots.length !== 4 || !d.slots.every(slot)) return false
  if (d.deskOnline) {
    if (!(d.effectivePosture === null || posture(d.effectivePosture)) ||
        !(d.activeSlotIndex === null || index(d.activeSlotIndex))) return false
  } else if (d.effectivePosture !== null || d.activeSlotIndex !== null || d.slots.some(Boolean)) return false
  if (caps.includes(REMOTE) && !validRemoteView(value.remote,d)) return false
  return Array.isArray(sessions) && sessions.length <= 68 && sessions.every(s => session(s, caps.includes(DECIDE))) && unique(sessions, 'sessionRef') &&
    unique(sessions.filter(s => s.bridgeIndex !== null), 'bridgeIndex') &&
    exact(fleet, ['state', 'runs']) && ['uninitialized', 'unavailable', 'idle', 'active'].includes(fleet.state) &&
    Array.isArray(fleet.runs) && fleet.runs.length <= 16 && (fleet.state === 'active') === (fleet.runs.length > 0) &&
    fleet.runs.every(run) && unique(fleet.runs, 'runRef')
}

export function newerThan(frame, previous) {
  return !previous || frame.epoch > previous.epoch || (frame.epoch === previous.epoch && frame.seq > previous.seq)
}
