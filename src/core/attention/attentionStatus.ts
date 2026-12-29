import type { AgentSlot } from '../types'
import type { FocusState } from '../focusState'
import type { AttentionContract } from './attentionContract'
import { approvalIsUrgent, shieldsAttention, shouldBreakThroughShield } from '../../../daemon/attention/attentionPolicy.mjs'

export { approvalIsUrgent, isCriticalIntent, shieldsAttention, shouldBreakThroughShield } from '../../../daemon/attention/attentionPolicy.mjs'

export function blocksAttention(slot: AgentSlot) {
  if (slot.readOnly || slot.status !== 'NEEDS_APPROVAL') return false
  const request = slot.pendingApproval
  // Legacy sources may publish a hold before publishing assessment metadata.
  return request?.deskOnly === true || request?.decisionCard?.intentStatus !== 'aligned'
}

export function breaksAttentionShield(slot: AgentSlot, focus: FocusState | undefined, now: number, contract?: AttentionContract) {
  if (slot.readOnly || slot.status !== 'NEEDS_APPROVAL') return false
  const approval = slot.pendingApproval
  const card = approval?.decisionCard
  if (contract) return shouldBreakThroughShield({ intentStatus: card?.intentStatus,
    timestamp: approval?.requestedAt ?? card?.timestamp ?? now, expiresAt: approval?.expiresAt ?? card?.expiresAt },
  focus, now, contract)
  if (!approval || approval.deskOnly) return true
  return shouldBreakThroughShield(card, focus, now) ||
    approvalIsUrgent(approval.requestedAt ?? card?.timestamp ?? now, approval.expiresAt ?? card?.expiresAt, now)
}

export function holdsAttention(slot: AgentSlot, focus: FocusState, now: number, contract?: AttentionContract) {
  return shieldsAttention(focus, contract) ? breaksAttentionShield(slot, focus, now, contract) : blocksAttention(slot)
}

export function canSurfaceApproval(slot: AgentSlot, focus: FocusState, now: number, contract?: AttentionContract) {
  return slot.status === 'NEEDS_APPROVAL' && Boolean(slot.pendingApproval) &&
    (contract ? breaksAttentionShield(slot, focus, now, contract) : !shieldsAttention(focus) || breaksAttentionShield(slot, focus, now))
}
