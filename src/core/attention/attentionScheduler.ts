import type { AgentSlot, SlotIndex } from '../types'
import type { FocusState } from '../focusState'
import type { AttentionContract } from './attentionContract'
import { approvalIsUrgent, breaksAttentionShield, isCriticalIntent, shieldsAttention } from './attentionStatus'

export { shouldBreakThroughShield } from './attentionStatus'

export const physicalIndices: readonly SlotIndex[] = [0, 1, 2, 3]
type Candidate = AgentSlot & { pinnedSlotIndex?: SlotIndex }
export interface LogicalSession extends Candidate {
  attentionScore: number
  attentionReason: string
  physicalSlotIndex?: SlotIndex
}
export interface SlotAssignment { sessionId: string; assignedAt: number }
export interface AttentionContext {
  now: number
  focus?: FocusState
  contract?: AttentionContract
  hysteresisMargin?: number
  minimumDwellMs?: number
}

function priority(session: Candidate, { now, focus, contract }: AttentionContext) {
  if (session.readOnly) {
    const busy = !['IDLE', 'COMPLETED'].includes(session.status)
    return { score: session.veyra?.task.needsDecision ? 240 : busy ? 125 : 60,
      reason: session.taskLabel + ' · Read only', urgent: false }
  }
  const request = session.pendingApproval
  const intent = request?.decisionCard?.intentStatus
  const shielded = shieldsAttention(focus, contract)
  if (session.status !== 'NEEDS_APPROVAL') {
    const working = session.status !== 'COMPLETED' && session.status !== 'IDLE'
    return { score: working ? (shielded ? 130 : 200) : session.status === 'COMPLETED' ? 80 : 0,
      reason: working ? (shielded ? 'Shielded routine work' : 'Work in progress') : session.status === 'COMPLETED' ? 'Task delivered' : 'Idle',
      urgent: false }
  }
  const expiresAt = request?.expiresAt ?? request?.decisionCard?.expiresAt
  const began = request?.requestedAt ?? request?.decisionCard?.timestamp ?? now
  const wait = Math.max(0, now - began)
  const remaining = expiresAt === undefined ? Infinity : Math.max(0, expiresAt - now)
  const critical = isCriticalIntent(intent)
  const hold = !request || request.deskOnly === true
  const urgency = Math.min(70, wait / 5_000) + Math.max(0, 90_000 - remaining) / 2_000
  // Leave more than the maximum 115 urgency points between HOLD and critical approvals.
  const score = (intent === 'high_risk' ? 950 : intent === 'scope_conflict' ? 800 : hold ? 680 :
    intent === 'aligned' ? (shielded ? 280 : 350) : 520) + urgency
  let reason = intent === 'high_risk' ? 'High-risk approval' : intent === 'scope_conflict' ? 'Intent conflict' :
    hold ? 'On hold' : intent === 'aligned' ? 'Aligned approval' : 'Unverified approval'
  if (remaining <= 90_000) reason += ' · expires in ' + Math.ceil(remaining / 1_000) + 's'
  if (wait >= 300_000) reason += ' · blocked ≥5m'
  const urgent = (hold || critical || approvalIsUrgent(began, expiresAt, now)) &&
    (!contract || breaksAttentionShield(session, focus, now, contract))
  return { score, reason, urgent }
}

export function schedulePhysicalSlots(
  logicalSessions: readonly Candidate[],
  previousSlotAssignment: readonly (SlotAssignment | null)[],
  context: AttentionContext,
) {
  const { now, hysteresisMargin = 40, minimumDwellMs = 8_000 } = context
  const ranked = logicalSessions.map(session => ({ session, ...priority(session, context) }))
    .sort((a, b) => b.score - a.score || (a.session.id < b.session.id ? -1 : a.session.id === b.session.id ? 0 : 1))
  const byId = new Map(ranked.map(item => [item.session.id, item]))
  const location = new Map<string, SlotIndex>()
  const locked = new Set<SlotIndex>()
  const assignment = physicalIndices.map((): SlotAssignment | null => null)
  const place = (index: SlotIndex, sessionId: string) => {
    const previous = previousSlotAssignment[index]
    const displaced = assignment[index]
    if (displaced) location.delete(displaced.sessionId)
    assignment[index] = previous?.sessionId === sessionId ? previous : { sessionId, assignedAt: now }
    location.set(sessionId, index)
  }
  for (const { session } of ranked) {
    const index = session.pinnedSlotIndex
    if (index === undefined || locked.has(index)) continue
    locked.add(index)
    place(index, session.id)
  }
  for (const index of physicalIndices) {
    const previous = previousSlotAssignment[index]
    if (previous && !assignment[index] && byId.has(previous.sessionId) && !location.has(previous.sessionId)) place(index, previous.sessionId)
  }
  for (const { session, score, urgent } of ranked) {
    if (location.has(session.id)) continue
    const free = !assignment[session.slotIndex] ? session.slotIndex : physicalIndices.find(index => !assignment[index])
    if (free !== undefined) {
      place(free, session.id)
      continue
    }
    let weakest: SlotIndex | undefined
    for (const index of physicalIndices) {
      const entry = assignment[index]!
      const owner = byId.get(entry.sessionId)!
      if (locked.has(index) || score <= owner.score) continue
      if (!urgent && (now - entry.assignedAt < minimumDwellMs || score - owner.score < hysteresisMargin)) continue
      if (weakest === undefined || owner.score <= byId.get(assignment[weakest]!.sessionId)!.score) weakest = index
    }
    if (weakest !== undefined) place(weakest, session.id)
  }
  const sessions: LogicalSession[] = ranked.map(({ session, score, reason }) => ({
    ...session, attentionScore: score, attentionReason: reason, physicalSlotIndex: location.get(session.id),
  }))
  return { assignment, sessions }
}
