import type { FocusCommand, FocusState } from './focusState'
import type { DecisionApproval, DecisionCard, IntentScope } from './attention/decisionEngine'
import type { AttentionLedgerQuery, GovernanceEvent, LedgerPage } from './attention/attentionLedger'
import type { IntentContract } from './attention/intentContract'
import type { AttentionContract, AttentionContractPatch } from './attention/attentionContract'
import type { CausalDeskSnapshot, CausalRollbackReceipt } from './governance/causalDeskState'
import type { VeyraTask } from '../../bridge/veyraSchema.mjs'

export type LiveSource = 'bridge' | 't3'
export type DataSourceMode = 'mock' | LiveSource
export type ActiveSources = Record<LiveSource, boolean>
export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'
export type SourceConnections = Record<LiveSource, { status: ConnectionStatus; error: string | null }>
export type ReportConnection = (status: ConnectionStatus, error?: string) => void
export interface ConnectionSettings {
  bridgeUrl: string
  t3Url: string
  t3Token: string
}

export type AgentStatus = 'IDLE' | 'THINKING' | 'CODING' | 'TOOL_EXEC' | 'NEEDS_APPROVAL' | 'COMPLETED'
export type LightingPreset = 'morning' | 'afternoon' | 'night' | 'live' | 'dusk' | 'midnight'
export type InspectorMode = 'beauty' | 'clay' | 'wireframe' | 'normals'
export type CameraFocus = 'overview' | 'terminal' | 'deck'
export type SlotIndex = 0 | 1 | 2 | 3

export interface PendingApproval {
  id: string
  command: string
  summary: string
  deskOnly?: boolean
  causalStepId?: string
  action?: DecisionApproval['action']
  paths?: string[]
  diff?: DiffPreview
  requestedAt?: number
  expiresAt?: number
  decisionCard?: DecisionCard
}

export interface DiffPreview {
  path: string
  lines: string[]
}

export interface CommandOutput {
  id: string
  command: string
  text: string
  truncated: boolean
  running: boolean
  exitCode: number | null
}

export interface AgentSlot {
  id: string
  slotIndex: SlotIndex
  name: string
  provider: string
  status: AgentStatus
  taskLabel: string
  /** Fraction of the task completed, from zero to one. */
  progress: number
  lastLog: string
  diff?: DiffPreview
  commandOutput?: CommandOutput
  pendingApproval?: PendingApproval
  source?: DataSourceMode | 'veyra'
  projectionRef?: string
  readOnly?: true
  verificationState?: VeyraTask['verificationState']
  veyra?: { origin: string; mode: 'demo' | 'live'; task: VeyraTask }
  sourceLabel?: string
  upstreamSlotId?: string
  upstreamApprovalId?: string
  intentScope?: IntentScope
  intentContract?: IntentContract
  adjustmentNote?: string
}

export interface AbortOptions {
  approvalId?: string
  guidance?: string
  actor?: string
}

export interface AdjustmentTarget {
  sessionId?: string
  actor?: string
}

export interface AdjustmentResult {
  status: 'dispatched' | 'forwarded' | 'disconnected' | 'read_only' | 'stale' | 'busy' | 'rejected' | 'unconfirmed'
  dispatchedToThread: boolean
  message?: string
}

export interface DeskAdapter {
  focusCommand?(command: FocusCommand): Promise<FocusState>
  getAttentionContracts?(): Promise<IntentContract[]>
  getHumanAttentionContract?(): Promise<AttentionContract>
  putHumanAttentionContract?(patch: AttentionContractPatch): Promise<AttentionContract>
  putAttentionContract?(sessionKey: string, scope: IntentScope): Promise<{ contract: IntentContract; reevaluated: DecisionCard[] }>
  getAttentionLedger?(query?: AttentionLedgerQuery): Promise<LedgerPage>
  appendAttentionLedger?(event: GovernanceEvent): Promise<GovernanceEvent>
  getCausalState?(): Promise<CausalDeskSnapshot>
  rescopeCausalStep?(stepId: string, note: string): Promise<CausalDeskSnapshot>
  requestCausalRollback?(stepId: string): Promise<CausalRollbackReceipt>
  recordReunionRecovery?(durationMs: number): Promise<void>
  connect(): void
  disconnect(): void
  approve(approvalId: string, slotId?: string): void | Promise<boolean>
  approvePhysical?(approvalId: string, slotId?: string): void | Promise<boolean>
  adjust?(approvalId: string, guidance: string): void
  adjustDecision?(approvalId: string, guidance: string, target?: AdjustmentTarget): void | Promise<AdjustmentResult>
  setIntentScope?(slotId: string, scope: IntentScope): void
  pause(slotId: string): void
  abort(slotId: string, options?: AbortOptions): void | Promise<AdjustmentResult>
}

export type DeskEvent =
  | { type: 'session.started'; time?: number }
  | { type: 'session.ended' }
  | { type: 'slots.snapshot'; slots: AgentSlot[]; logs?: LogEntry[]; pausedSlotIds?: string[] }
  | { type: 'slot.updated'; slotIndex: SlotIndex; sessionId?: string; patch: Partial<Omit<AgentSlot, 'slotIndex'>>; entry?: LogEntry | null; paused?: boolean }
  | { type: 'slot.paused'; slotIndex: SlotIndex; paused: boolean }
  | { type: 'attention.contract'; contract: IntentContract; reevaluated: DecisionCard[] }
  | { type: 'attention.posture'; contract: AttentionContract }
  | { type: 'attention.ledger'; event: GovernanceEvent }
  | { type: 'governance.causal'; snapshot: CausalDeskSnapshot }

export interface LogEntry {
  id: string
  slotIndex: number
  sessionId?: string
  time: number
  message: string
}
