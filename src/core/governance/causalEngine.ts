export interface ContextSnapshot {
  contextVersion: number
  workspaceKey: string
  gitHead?: string
  fileFingerprints: Record<string, string>
  updatedAt: number
  updatedBySession?: string
  reason?: string
}

export type CausalStepStatus = 'valid' | 'intent_invalidated' | 'context_stale' | 'rescoped' | 'rolled_back'
export type CausalOperation = 'edit' | 'schema_change' | 'email_send' | 'external_send' | 'git_push'

export interface ExecutionStep {
  stepId: string
  sessionKey: string
  workspaceKey: string
  summary: string
  contractId: string
  contractVersion: number
  contextVersion: number
  touchedPaths: string[]
  preconditionPaths: string[]
  operation?: CausalOperation
  baseCommit?: string
  completedHead?: string
  createdAt: number
  status: CausalStepStatus
  causalReason?: string
  invalidatedByContractVersion?: number
  invalidatedByContextVersion?: number
  resolvedAt?: number
  resolutionNote?: string
  rescopedForContractVersion?: number
  rescopedForContextVersion?: number
}

export { rescopeExecutionStep, sweepCausalConsistency } from '../../../daemon/governance/causalEngine.mjs'
