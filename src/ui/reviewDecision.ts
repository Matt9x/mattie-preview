import type { AgentSlot, SlotIndex } from '../core/types'

export type ReviewDecisionTarget = { sessionId: string; approvalId: string } | { slotIndex: SlotIndex }

export function reviewDecision(slot: AgentSlot) {
  if (!slot.pendingApproval) return
  window.dispatchEvent(new CustomEvent<ReviewDecisionTarget>('mattie:review-decision', {
    detail: { sessionId: slot.id, approvalId: slot.pendingApproval.id },
  }))
}
