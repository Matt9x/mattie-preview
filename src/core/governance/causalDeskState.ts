import type { DecisionCard } from '../attention/decisionEngine'
import type { CausalStepStatus, ContextSnapshot, ExecutionStep } from './causalEngine'

export interface CausalDeskSnapshot {
  steps: ExecutionStep[]
  snapshots: ContextSnapshot[]
}

export interface CausalRollbackReceipt {
  stepId: string
  approvalId: string
  slotId: string | null
  decisionCard: DecisionCard
}

export const emptyCausalDesk: CausalDeskSnapshot = { steps: [], snapshots: [] }

const statuses: readonly CausalStepStatus[] = ['valid', 'intent_invalidated', 'context_stale', 'rescoped', 'rolled_back']
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isNumber = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isPaths = (value: unknown) => Array.isArray(value) && value.every(path => typeof path === 'string')

export const needsCausalReview = (step: ExecutionStep) => step.status === 'intent_invalidated' || step.status === 'context_stale'

export function latestWorkspaceContext(snapshots: readonly ContextSnapshot[], workspaceKey: string) {
  return snapshots.reduce<ContextSnapshot | undefined>((latest, snapshot) => snapshot.workspaceKey === workspaceKey &&
    (!latest || snapshot.contextVersion > latest.contextVersion) ? snapshot : latest, undefined)
}

export function isCausalDeskSnapshot(value: unknown): value is CausalDeskSnapshot {
  return isRecord(value) && Array.isArray(value.steps) && Array.isArray(value.snapshots) &&
    value.steps.every(step => isRecord(step) && ['stepId', 'sessionKey', 'workspaceKey', 'summary', 'contractId']
      .every(key => typeof step[key] === 'string') && ['createdAt', 'contractVersion', 'contextVersion'].every(key => isNumber(step[key])) &&
      ['invalidatedByContractVersion', 'invalidatedByContextVersion', 'resolvedAt'].every(key => step[key] === undefined || isNumber(step[key])) &&
      ['causalReason', 'resolutionNote'].every(key => step[key] === undefined || typeof step[key] === 'string') &&
      statuses.includes(step.status as CausalStepStatus) && isPaths(step.touchedPaths) && isPaths(step.preconditionPaths)) &&
    value.snapshots.every(snapshot => isRecord(snapshot) && typeof snapshot.workspaceKey === 'string' &&
      isNumber(snapshot.contextVersion) && isNumber(snapshot.updatedAt) && isRecord(snapshot.fileFingerprints) &&
      Object.values(snapshot.fileFingerprints).every(fingerprint => typeof fingerprint === 'string'))
}
