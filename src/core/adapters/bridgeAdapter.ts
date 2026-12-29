import type { AttentionLedgerQuery, GovernanceEvent, LedgerPage } from '../attention/attentionLedger'
import { isAttentionContract, type AttentionContractPatch } from '../attention/attentionContract'
import type { DecisionCard, IntentScope } from '../attention/decisionEngine'
import type { IntentContract } from '../attention/intentContract'
import type { SourceAdapterSink } from './multiSourceAggregator'
import type { FocusCommand, FocusState } from '../focusState'
import { isCausalDeskSnapshot } from '../governance/causalDeskState'
import type { AbortOptions, AdjustmentResult, AdjustmentTarget, AgentSlot, DeskAdapter, LogEntry } from '../types'
import { bridgeHttpOrigin } from '../../ui/phase7Client'
import { ReconnectingSocket } from './reconnectingSocket'
import { confirmDesk, installDeskPublisher } from '../../platform/deskPublisher'
import { validCapabilities, type VeyraAction, type VeyraOutcome, type VeyraTarget } from '../../../bridge/veyraSchema.mjs'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function slotIndex(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 4
}

function leaseSummary(frame: Record<string, unknown>) {
  const { queuedCount, activeProviders } = frame
  if (typeof queuedCount !== 'number' || !Number.isSafeInteger(queuedCount) || queuedCount < 0 ||
      !Array.isArray(activeProviders) || !activeProviders.every(p => typeof p === 'string' && p.trim() && p.length <= 128)) return
  return { queuedCount, activeProviders: [...new Set<string>(activeProviders)] }
}

function isIntentScope(value: unknown): value is IntentScope {
  return record(value) && typeof value.summary === 'string' &&
    ['allowedPaths', 'forbiddenPaths'].every(key => value[key] === undefined ||
      Array.isArray(value[key]) && value[key].every((path: unknown) => typeof path === 'string')) &&
    ['allowSchemaChange', 'allowExternalSend', 'allowGitPush'].every(key => value[key] === undefined || typeof value[key] === 'boolean')
}

const timestamp = (value: unknown) => typeof value === 'number' && Number.isFinite(new Date(value).getTime())
const version = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function isContract(value: unknown): value is IntentContract {
  return record(value) && isIntentScope(value) && typeof value.id === 'string' && typeof value.sessionKey === 'string' &&
    version(value.version) && timestamp(value.createdAt) && timestamp(value.updatedAt) &&
    strings(value.allowedPaths) && strings(value.forbiddenPaths) &&
    ['allowSchemaChange', 'allowExternalSend', 'allowGitPush'].every(key => typeof value[key] === 'boolean') &&
    Array.isArray(value.history) && value.history.every(item => record(item) && version(item.version) &&
      typeof item.summary === 'string' && strings(item.changedFields) && timestamp(item.updatedAt))
}

const intentStatuses = ['aligned', 'uncertain', 'scope_conflict', 'high_risk']
const eventTypes = ['approval_requested', 'decision_approved', 'decision_adjusted', 'decision_aborted',
  'contract_amended', 'shield_deferred', 'task_completed', 'task_started', 'task_progress', 'task_failed',
  'causal_invalidated', 'context_drifted', 'causal_rescoped', 'causal_rolled_back']

function isLedgerEvent(value: unknown): value is GovernanceEvent {
  return record(value) && typeof value.type === 'string' && eventTypes.includes(value.type) && timestamp(value.timestamp) &&
    ['id', 'sessionKey', 'approvalId', 'guidance', 'status', 'summary', 'projectLabel', 'projectId', 'provider', 'actor']
      .every(field => value[field] === undefined || typeof value[field] === 'string') &&
    ['dispatchedToThread', 'whileAway'].every(field => value[field] === undefined || typeof value[field] === 'boolean') &&
    (value.source === undefined || value.source === 'bridge' || value.source === 't3' || value.source === 'mock') &&
    (value.intentStatus === undefined || intentStatuses.includes(String(value.intentStatus))) &&
    (value.cursor === undefined || typeof value.cursor === 'string' || Number.isSafeInteger(value.cursor)) &&
    (value.contractVersion === undefined || version(value.contractVersion))
}

function isDiff(value: unknown) {
  return record(value) && typeof value.path === 'string' && Array.isArray(value.lines) &&
    value.lines.every(line => typeof line === 'string')
}

function isDecisionCard(value: unknown): value is DecisionCard {
  return record(value) && ['id', 'provider', 'projectLabel', 'headline', 'rationale', 'impact', 'evidence',
    'intentReason', 'recommendation', 'rawCommand'].every(key => typeof value[key] === 'string') &&
    timestamp(value.timestamp) && intentStatuses.includes(String(value.intentStatus)) &&
    ['approve', 'inspect', 'adjust', 'abort'].includes(String(value.recommendedAction)) &&
    (value.contractVersion === undefined || value.contractVersion === 0 || version(value.contractVersion)) &&
    (value.reevaluatedFromVersion === undefined || version(value.reevaluatedFromVersion)) &&
    (value.expiresAt === undefined || timestamp(value.expiresAt)) &&
    (value.diffPreview === undefined || isDiff(value.diffPreview))
}

function normalizeSlot(slot: AgentSlot): AgentSlot {
  const approval = slot.pendingApproval
  const card = isDecisionCard(approval?.decisionCard) ? approval.decisionCard : undefined
  return { ...slot, intentScope: isIntentScope(slot.intentScope) ? slot.intentScope : undefined,
    intentContract: isContract(slot.intentContract) ? slot.intentContract : undefined,
    pendingApproval: approval && { ...approval, requestedAt: approval.requestedAt ?? card?.timestamp,
      diff: approval.diff ?? card?.diffPreview, decisionCard: card?.contractVersion || approval.causalStepId ? card : undefined } }
}

const statuses = new Set(['IDLE', 'THINKING', 'CODING', 'TOOL_EXEC', 'NEEDS_APPROVAL', 'COMPLETED'])

function isSlot(value: unknown): value is AgentSlot {
  if (!record(value) || !slotIndex(value.slotIndex) || typeof value.id !== 'string' || !value.id ||
      typeof value.name !== 'string' || typeof value.provider !== 'string' || typeof value.taskLabel !== 'string' ||
      typeof value.lastLog !== 'string' || typeof value.status !== 'string' || !statuses.has(value.status) ||
      typeof value.progress !== 'number' || !Number.isFinite(value.progress) || value.progress < 0 || value.progress > 1) return false
  const { diff, pendingApproval } = value
  if (diff !== undefined && !isDiff(diff)) return false
  return pendingApproval === undefined || (record(pendingApproval) && typeof pendingApproval.id === 'string' &&
    typeof pendingApproval.command === 'string' && typeof pendingApproval.summary === 'string' &&
    (pendingApproval.deskOnly === undefined || typeof pendingApproval.deskOnly === 'boolean') &&
    (pendingApproval.causalStepId === undefined || typeof pendingApproval.causalStepId === 'string') &&
    (pendingApproval.requestedAt === undefined || timestamp(pendingApproval.requestedAt)) &&
    (pendingApproval.expiresAt === undefined || timestamp(pendingApproval.expiresAt)) &&
    (pendingApproval.paths === undefined || strings(pendingApproval.paths)) &&
    (pendingApproval.diff === undefined || isDiff(pendingApproval.diff)))
}

function isEntry(value: unknown): value is LogEntry {
  return record(value) && typeof value.id === 'string' && slotIndex(value.slotIndex) &&
    timestamp(value.time) && typeof value.message === 'string' &&
    (value.sessionId === undefined || typeof value.sessionId === 'string')
}

function isFocusState(value: unknown): value is FocusState {
  if (!record(value) || typeof value.label !== 'string' || typeof value.suppressNonUrgentAlerts !== 'boolean') return false
  const { phase, pausedPhase, endsAt, startedAt, serverTime } = value
  const timestamp = (date: unknown) => typeof date === 'string' && Number.isFinite(Date.parse(date))
  if (phase !== 'idle' && phase !== 'focus' && phase !== 'break' && phase !== 'paused') return false
  if (phase === 'paused' ? pausedPhase !== 'focus' && pausedPhase !== 'break' : pausedPhase !== null) return false
  if (phase === 'focus' || phase === 'break' ? !timestamp(endsAt) : endsAt !== null) return false
  if (serverTime !== undefined && !timestamp(serverTime)) return false
  if (startedAt !== undefined && !timestamp(startedAt)) return false
  return ['durationSec', 'focusDurationSec', 'remainingSec', 'completedRounds', 'targetRounds'].every(key =>
    typeof value[key] === 'number' && Number.isSafeInteger(value[key]) && value[key] >= 0)
    && typeof value.targetRounds === 'number' && value.targetRounds >= 1 && value.targetRounds <= 4
    && typeof value.completedRounds === 'number' && value.completedRounds <= value.targetRounds
    && typeof value.durationSec === 'number' && value.durationSec > 0 && value.durationSec <= 3600
    && typeof value.focusDurationSec === 'number' && value.focusDurationSec > 0 && value.focusDurationSec <= 3600
    && typeof value.remainingSec === 'number' && value.remainingSec <= value.durationSec
    && ['linkedBlockId', 'linkedTodoId', 'courseCode'].every(key => value[key] == null || typeof value[key] === 'string')
}

interface BridgeResponse { status: number; body?: unknown }
interface BridgeRequest {
  responseType: 'workbench.response' | 'control.response'
  resolve(response: BridgeResponse): void
  timer: ReturnType<typeof setTimeout>
}

const commandError = (response: BridgeResponse, fallback: string) =>
  record(response.body) && typeof response.body.error === 'string' ? response.body.error : fallback
const ok = (status: number) => status >= 200 && status < 300

export class BridgeAdapter implements DeskAdapter {
  private readonly transport: ReconnectingSocket
  private readonly origin: string | undefined
  private focusRequests = new AbortController()
  private focusQueue = Promise.resolve<unknown>(undefined)
  private focusSubscribed = false
  private attentionSubscribed = false
  private attentionAvailable = false
  private synchronized = false
  private slots: AgentSlot[] = []
  private logicalSlots?: Map<string, AgentSlot>
  private logs: LogEntry[] = []
  private paused = new Set<string>()
  private scopeRequest = 0
  private sequence = 0
  private requests = new Map<string, BridgeRequest>()
  private connectionError: string | undefined
  private designation?: Promise<boolean>
  private stopPublishing?: ReturnType<typeof installDeskPublisher>
  private projectionPending = new Map<string, (status: VeyraOutcome) => void>()

  constructor(private readonly endpoint: string, private readonly sink: SourceAdapterSink,
    private readonly confirmWindow = confirmDesk) {
    this.origin = bridgeHttpOrigin(endpoint)
    this.transport = new ReconnectingSocket({
      endpoint, waitForReady: true, onMessage: frame => this.receive(frame),
      onStatus: (status, error) => { this.connectionError = error; this.sink.report(status, error) },
      onClose: () => {
        this.detachDesk()
        this.synchronized = false
        this.focusSubscribed = false
        this.attentionSubscribed = false
        this.attentionAvailable = false
        this.logicalSlots = undefined
        for (const request of this.requests.values()) {
          clearTimeout(request.timer)
          request.resolve({ status: 503 })
        }
        this.requests.clear()
        this.focusRequests.abort()
        this.focusRequests = new AbortController()
        this.sink.leases({ queuedCount: 0, activeProviders: [] })
      },
      heartbeat: () => { this.transport.send({ type: 'ping' }) },
    })
  }

  connect() { this.transport.connect() }
  disconnect() { this.transport.disconnect() }

  focusCommand(command: FocusCommand): Promise<FocusState> {
    const { origin } = this
    if (!origin || !this.synchronized) return Promise.reject(new Error('Connect the Local Bridge to control this timer.'))
    const { signal } = this.focusRequests
    const request = this.focusQueue.then(async () => {
      const result = await fetch(origin + '/api/focus/' + command.type, {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify('options' in command ? command.options : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      })
      const body: unknown = await result.json().catch(() => null)
      if (!result.ok) throw new Error(record(body) && typeof body.error === 'string' ? body.error : 'Focus control failed.')
      const state = record(body) && 'state' in body ? body.state : body
      if (!isFocusState(state)) throw new Error('The bridge sent an invalid Focus timer state.')
      return state
    })
    this.focusQueue = request.catch(() => {})
    return request
  }

  approve(approvalId: string, slotId?: string) {
    const owner = this.approvalOwner(approvalId, slotId)
    if (!owner || owner.pendingApproval?.causalStepId) return
    const command = { type: 'approve', approvalId, slotId: owner.id }
    if (this.attentionAvailable) return this.request(command).then(response => ok(response.status))
    this.send(command)
  }

  approvePhysical(approvalId: string, slotId?: string) {
    const owner = this.approvalOwner(approvalId, slotId)
    if (!owner?.pendingApproval?.causalStepId) return
    return this.request({ type: 'approve', approvalId, slotId: owner.id, actor: 'desk-key' }).then(response => ok(response.status))
  }

  pause(slotId: string) {
    this.send({ type: 'pause', slotId })
  }

  adjustDecision(approvalId: string, guidance: string, options?: AdjustmentTarget): Promise<AdjustmentResult> {
    if (!this.synchronized) return Promise.resolve(this.controlFailure('disconnected'))
    const owner = this.approvalOwner(approvalId, options?.sessionId)
    if (!owner) return Promise.resolve(this.controlFailure('stale'))
    return this.abort(owner.id, { approvalId, guidance, actor: options?.actor })
  }

  async abort(slotId: string, options: AbortOptions = {}): Promise<AdjustmentResult> {
    if (!this.synchronized) return this.controlFailure('disconnected')
    const owner = this.logicalSlots?.get(slotId) ?? this.slots.find(slot => slot.id === slotId)
    if (!owner || (options.approvalId !== undefined && options.approvalId !== owner.pendingApproval?.id)) {
      return this.controlFailure('stale')
    }
    const command = { type: 'abort', slotId, approvalId: owner.pendingApproval?.id,
      guidance: options.guidance, actor: options.actor }
    if (!this.attentionAvailable) return this.send(command) ? this.controlFailure('unconfirmed') : this.controlFailure('disconnected')
    const response = await this.request(command)
    if (ok(response.status)) return { status: 'forwarded', dispatchedToThread: false }
    const statuses: Record<number, AdjustmentResult['status']> = {
      401: 'read_only', 403: 'read_only', 404: 'stale', 408: 'unconfirmed', 409: 'stale', 429: 'busy', 503: 'disconnected',
    }
    return this.controlFailure(statuses[response.status] ?? 'rejected', commandError(response, ''))
  }

  async getAttentionContracts(): Promise<IntentContract[]> {
    const body = await this.attentionRequest('GET', '/api/attention/contracts')
    if (!record(body) || !Array.isArray(body.contracts) || !body.contracts.every(isContract)) {
      throw new Error('The bridge returned invalid intent contracts.')
    }
    return body.contracts
  }

  async getHumanAttentionContract() {
    const body = await this.attentionRequest('GET', '/api/attention/contract')
    if (!record(body) || !isAttentionContract(body.contract)) throw new Error('The Local Bridge returned an invalid attention contract.')
    return body.contract
  }

  async putHumanAttentionContract(patch: AttentionContractPatch) {
    const body = await this.attentionRequest('PUT', '/api/attention/contract', patch)
    if (!record(body) || !isAttentionContract(body.contract)) throw new Error('The Local Bridge could not save an attention contract.')
    return body.contract
  }

  async putAttentionContract(sessionKey: string, scope: IntentScope) {
    const body = await this.attentionRequest('PUT', '/api/attention/contracts/' + encodeURIComponent(sessionKey), scope)
    if (!record(body) || !isContract(body.contract) || !Array.isArray(body.reevaluated) || !body.reevaluated.every(isDecisionCard)) {
      throw new Error('The bridge returned an invalid intent contract amendment.')
    }
    return { contract: body.contract, reevaluated: body.reevaluated }
  }

  async getAttentionLedger(query: AttentionLedgerQuery = {}): Promise<LedgerPage> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value))
    const suffix = params.size ? '?' + params.toString() : ''
    const body = await this.attentionRequest('GET', '/api/attention/ledger' + suffix)
    if (!record(body) || !Array.isArray(body.events) || !body.events.every(isLedgerEvent) ||
      (body.nextCursor != null && typeof body.nextCursor !== 'string' && typeof body.nextCursor !== 'number')) {
      throw new Error('The bridge returned an invalid attention ledger.')
    }
    return { events: body.events, nextCursor: body.nextCursor }
  }

  async appendAttentionLedger(event: GovernanceEvent): Promise<GovernanceEvent> {
    const body = await this.attentionRequest('POST', '/api/attention/ledger', event)
    if (!record(body) || !isLedgerEvent(body.event)) throw new Error('The bridge did not confirm the ledger entry.')
    return body.event
  }

  async getCausalState() {
    const body = await this.attentionRequest('GET', '/api/governance/causal')
    if (!isCausalDeskSnapshot(body)) throw new Error('The Local Bridge returned an invalid causal trail.')
    return body
  }

  async rescopeCausalStep(stepId: string, note: string) {
    const body = await this.attentionRequest('POST', '/api/governance/steps/' + encodeURIComponent(stepId) + '/rescope', { note })
    if (!isCausalDeskSnapshot(body)) throw new Error('The Local Bridge did not confirm the re-scope.')
    return body
  }

  async requestCausalRollback(stepId: string) {
    const body = await this.attentionRequest('POST', '/api/governance/steps/' + encodeURIComponent(stepId) + '/rollback-request', {})
    if (!record(body) || body.stepId !== stepId || typeof body.approvalId !== 'string' ||
        (body.slotId !== null && typeof body.slotId !== 'string') || !isDecisionCard(body.decisionCard)) {
      throw new Error('The Local Bridge did not return a rollback gate.')
    }
    return { stepId, approvalId: body.approvalId, slotId: body.slotId, decisionCard: body.decisionCard }
  }

  async recordReunionRecovery(durationMs: number) {
    await this.attentionRequest('POST', '/api/telemetry/reunion-recovered', { durationMs })
  }

  setIntentScope(slotId: string, intentScope: IntentScope) {
    this.send({ type: 'workbench.request', id: 'attention-scope-' + ++this.scopeRequest,
      method: 'PUT', path: '/api/attention/scope', body: { slotId, intentScope } })
  }

  private send(command: Record<string, unknown>) {
    if (this.synchronized) return this.transport.send(command)
    this.transport.notice('The bridge is offline or waiting for its slot snapshot.')
    return false
  }

  private approvalOwner(approvalId: string, slotId?: string) {
    const slots = [...(this.logicalSlots?.values() ?? this.slots)]
    const matches = slots.filter(slot => slot.pendingApproval?.id === approvalId && (slotId === undefined || slot.id === slotId))
    return matches.length === 1 ? matches[0] : undefined
  }

  private controlFailure(status: AdjustmentResult['status'], message?: string): AdjustmentResult {
    const fallback = status === 'disconnected' ? 'Local Bridge is offline.' : status === 'stale' ?
      'The Bridge approval or session is no longer available.' : status === 'unconfirmed' ?
        'Local Bridge did not confirm delivery.' : 'Local Bridge could not apply this decision.'
    return { status, dispatchedToThread: false, message: message || fallback }
  }

  private request(command: Record<string, unknown>): Promise<BridgeResponse> {
    return new Promise(resolve => {
      const id = 'mattie-attention-' + ++this.sequence
      const timer = setTimeout(() => {
        this.requests.delete(id)
        resolve({ status: 408 })
      }, 8000)
      const responseType = command.type === 'workbench.request' ? 'workbench.response' : 'control.response'
      this.requests.set(id, { responseType, resolve, timer })
      if (!this.send({ ...command, id })) {
        clearTimeout(timer)
        this.requests.delete(id)
        resolve({ status: 503 })
      }
    })
  }

  private async attentionRequest(method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown) {
    if (!this.synchronized || !this.attentionAvailable) throw new Error('Connect a Phase 11 Local Bridge to use persistent attention.')
    const response = await this.request({ type: 'workbench.request', method, path, body })
    if (!ok(response.status)) throw new Error(commandError(response, 'Local Bridge did not complete the attention request.'))
    return response.body
  }

  private acknowledge(frame: Record<string, unknown>) {
    if (typeof frame.id !== 'string' || typeof frame.status !== 'number') return false
    const pending = this.requests.get(frame.id)
    if (!pending || pending.responseType !== frame.type) return false
    clearTimeout(pending.timer)
    this.requests.delete(frame.id)
    pending.resolve({ status: frame.status, body: frame.body })
    return true
  }

  private publishInventory() {
    this.sink.event({ type: 'slots.snapshot', slots: this.logicalSlots ? [...this.logicalSlots.values()] : this.slots,
      logs: this.logs, pausedSlotIds: [...this.paused] })
  }

  decideVeyra(target: VeyraTarget, action: VeyraAction): Promise<VeyraOutcome> {
    if (!this.stopPublishing || !this.synchronized || this.projectionPending.size >= 4) {
      return Promise.resolve('unavailable')
    }
    const requestId = crypto.randomUUID()
    return new Promise(resolve => {
      const timer = setTimeout(() => complete('unconfirmed'), 8000)
      const complete = (status: VeyraOutcome) => {
        clearTimeout(timer)
        this.projectionPending.delete(requestId)
        resolve(status)
      }
      this.projectionPending.set(requestId,complete)
      if (!this.send({ type:'desk.veyra.decide', requestId, ...target, action })) complete('unconfirmed')
    })
  }

  private detachDesk() {
    for (const done of this.projectionPending.values()) done('unconfirmed')
    this.designation = undefined
    this.stopPublishing?.()
    this.stopPublishing = undefined
    this.sink.projection?.(null)
  }

  private receive(frame: unknown) {
    if (!record(frame)) return
    switch (frame.type) {
      case 'desk.veyra.decide.receipt':
        if (this.stopPublishing && typeof frame.requestId === 'string' &&
            ['applied','stale','forbidden','rejected','unavailable','unconfirmed'].includes(String(frame.status))) {
          this.projectionPending.get(frame.requestId)?.(frame.status as VeyraOutcome)
        }
        break
      case 'desk.detached':
        this.detachDesk()
        break
      case 'desk.remote.state':
      case 'desk.remote.input':
      case 'desk.designated':
      case 'desk.veyra': {
        const confirmation = this.designation
        if (!confirmation) break
        void confirmation.then(confirmed => {
          if (!confirmed || this.designation !== confirmation || !this.synchronized) return
          if (frame.type === 'desk.designated') {
            this.stopPublishing ??= installDeskPublisher(message => this.transport.send(message))
          } else if (frame.type === 'desk.remote.state' || frame.type === 'desk.remote.input') {
            this.stopPublishing?.receive(frame)
          } else if (this.stopPublishing) {
            if (frame.snapshot === null) this.sink.projection?.(null)
            else if (validCapabilities(frame.capabilities)) this.sink.projection?.(frame.snapshot, frame.capabilities)
          }
        })
        break
      }
      case 'snapshot': {
        const { slots, logs, pausedSlotIds } = frame
        const summary = leaseSummary(frame)
        if (!summary && ('queuedCount' in frame || 'activeProviders' in frame)) return
        if (!Array.isArray(slots) || slots.length !== 4 || !slots.every(isSlot) ||
            new Set(slots.map(slot => slot.slotIndex)).size !== 4 || new Set(slots.map(slot => slot.id)).size !== 4 ||
            !Array.isArray(logs) || !logs.every(isEntry) || !Array.isArray(pausedSlotIds) ||
            !pausedSlotIds.every(id => typeof id === 'string')) return
        this.synchronized = true
        // The initial handshake advertises capability. Later compatibility snapshots live on the same connection.
        this.attentionAvailable ||= Boolean(this.origin && frame.attentionAvailable === true)
        if (this.attentionAvailable && isAttentionContract(frame.humanAttentionContract)) {
          this.sink.event({ type: 'attention.posture', contract: frame.humanAttentionContract })
        }
        const priorSlots = this.slots
        this.slots = slots.map(normalizeSlot)
        if (this.logicalSlots) {
          for (const slot of priorSlots) {
            this.logicalSlots.delete(slot.id)
            this.paused.delete(slot.id)
          }
          for (const slot of this.slots) this.logicalSlots.set(slot.id, slot)
        } else this.paused.clear()
        for (const id of pausedSlotIds) this.paused.add(id)
        this.logs = logs.map(entry => ({ ...entry, sessionId: entry.sessionId ?? this.slots.find(slot => slot.slotIndex === entry.slotIndex)?.id }))
        this.publishInventory()
        this.sink.leases(summary ?? { queuedCount: 0, activeProviders: [] })
        this.transport.ready()
        if (this.attentionAvailable && !this.attentionSubscribed) {
          this.attentionSubscribed = this.transport.send({ type: 'attention.subscribe' })
          if (this.attentionSubscribed && typeof frame.deskChallenge === 'string') {
            this.designation = this.confirmWindow(this.endpoint, frame.deskChallenge)
          }
        }
        if (this.origin && frame.focusAvailable === true && !this.focusSubscribed) {
          this.focusSubscribed = this.transport.send({ type: 'focus.subscribe' })
        }
        break
      }
      case 'focus_state':
        if (this.focusSubscribed && isFocusState(frame.state)) this.sink.focus(frame.state)
        break
      case 'attention_sessions': {
        const { logicalSessions } = frame
        if (!this.attentionSubscribed || !Array.isArray(logicalSessions) || !logicalSessions.every(isSlot) ||
          new Set(logicalSessions.map(slot => slot.id)).size !== logicalSessions.length) return
        const slots = logicalSessions.map(normalizeSlot)
        const pausedSlotIds = logicalSessions.filter(slot => record(slot) && typeof slot.paused === 'boolean' ?
          slot.paused : this.paused.has(slot.id)).map(slot => slot.id)
        this.logicalSlots = new Map(slots.map(slot => [slot.id, slot]))
        this.paused = new Set(pausedSlotIds)
        this.publishInventory()
        break
      }
      case 'attention_contract':
        if (!this.attentionSubscribed) break
        if (isAttentionContract(frame.contract)) {
          this.sink.event({ type: 'attention.posture', contract: frame.contract })
        } else if (isContract(frame.contract) && Array.isArray(frame.reevaluated) && frame.reevaluated.every(isDecisionCard)) {
          this.sink.event({ type: 'attention.contract', contract: frame.contract, reevaluated: frame.reevaluated })
        }
        break
      case 'attention_ledger':
        if (this.attentionSubscribed && isLedgerEvent(frame.event)) this.sink.event({ type: 'attention.ledger', event: frame.event })
        break
      case 'causal_state':
        if (this.attentionSubscribed && isCausalDeskSnapshot(frame)) this.sink.event({ type: 'governance.causal', snapshot: frame })
        break
      case 'leases': {
        const summary = leaseSummary(frame)
        if (this.synchronized && summary) this.sink.leases(summary)
        break
      }
      case 'slot': {
        const { slot, paused, entry } = frame
        if (!this.synchronized || !isSlot(slot) || typeof paused !== 'boolean' ||
            (entry !== undefined && (!isEntry(entry) || entry.slotIndex !== slot.slotIndex))) return
        // Each frame contains the complete slot. Explicit undefined clears removed optional values.
        const normalized = normalizeSlot(slot)
        const previous = this.slots.find(current => current.slotIndex === slot.slotIndex)
        const replaced = previous && previous.id !== slot.id
        if (replaced) {
          this.logicalSlots?.delete(previous.id)
          this.paused.delete(previous.id)
          this.logs = this.logs.filter(entry => entry.sessionId !== previous.id)
        }
        this.slots = this.slots.map(current => current.slotIndex === slot.slotIndex ? normalized : current)
        this.logicalSlots?.set(slot.id, normalized)
        if (paused) this.paused.add(slot.id)
        else this.paused.delete(slot.id)
        const log = entry && { ...entry, sessionId: entry.sessionId ?? slot.id }
        if (log) this.logs = [...this.logs.slice(-119), log]
        if (replaced) this.publishInventory()
        else this.sink.event({ type: 'slot.updated', slotIndex: slot.slotIndex, sessionId: slot.id, paused,
          patch: { ...normalized, diff: slot.diff }, entry: log ?? null })
        if (this.connectionError) this.transport.ready()
        break
      }
      case 'workbench.response':
        if (this.acknowledge(frame)) break
        if (typeof frame.id === 'string' && frame.id.startsWith('attention-scope-') &&
            (typeof frame.status !== 'number' || frame.status < 200 || frame.status >= 300)) {
          this.transport.notice('The bridge could not save the scope. It is still available on this desk.')
        }
        break
      case 'control.response':
        this.acknowledge(frame)
        break
      case 'error':
        if (typeof frame.message === 'string') this.transport.notice(frame.message)
        break
    }
  }
}
