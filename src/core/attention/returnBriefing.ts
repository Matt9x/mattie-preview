import type { AgentSlot, SlotIndex } from '../types'
import type { AttentionContract } from './attentionContract'
import type { LogicalSession } from './attentionScheduler'
import { breaksAttentionShield, shieldsAttention } from './attentionStatus'
import type { FocusState } from '../focusState'

type WorkStatus = 'completed' | 'running' | 'needs_decision'
type BriefingStatus = WorkStatus | 'resolved'
type AttentionStatus = BriefingStatus | 'deferred_by_focus'

export interface AttentionEvent {
  id: string
  sessionKey?: string
  projectId: string
  projectLabel: string
  provider: string
  summary: string
  timestamp: number
  status: AttentionStatus
  deferredStatus?: WorkStatus
  slotIndex?: SlotIndex
  approvalId?: string
  unread: boolean
  whileAway?: boolean
}

export interface BriefingRow {
  id?: string
  projectId: string
  projectLabel: string
  provider: string
  summary: string
  status: BriefingStatus
  slotIndex?: SlotIndex
  timestamp: number
}

export interface PatrolSummary {
  id: string
  projectLabel: string
  summary: string
}

export const BRIEFING_AWAY_MINUTES = [5, 10, 20, 30] as const
export const LEDGER_LIMIT = 1_000
const priority: Record<BriefingStatus, number> = { needs_decision: 0, completed: 1, resolved: 2, running: 3 }

function compactLine(value: string) {
  const line = value.split(/\r?\n/).find(part => part.trim())?.replace(/\s+/g, ' ').trim() ?? ''
  return line.length > 116 ? line.slice(0, 115) + '…' : line
}

function slotStatus(slot: AgentSlot): WorkStatus | undefined {
  if (slot.readOnly) return
  if (slot.status === 'COMPLETED') return 'completed'
  if (slot.status === 'NEEDS_APPROVAL' && slot.pendingApproval) return 'needs_decision'
  if (slot.status === 'THINKING' || slot.status === 'CODING' || slot.status === 'TOOL_EXEC') return 'running'
}

function slotRow(slot: AgentSlot, status: WorkStatus, timestamp: number): BriefingRow {
  return {
    projectId: slot.id,
    projectLabel: compactLine(slot.name),
    provider: slot.provider,
    summary: compactLine(slot.pendingApproval?.summary || slot.lastLog || slot.taskLabel),
    status, slotIndex: 'physicalSlotIndex' in slot ? (slot as LogicalSession).physicalSlotIndex : slot.slotIndex, timestamp,
  }
}

export function appendAttentionEvent(ledger: AttentionEvent[], event: AttentionEvent) {
  return [...ledger.slice(1 - LEDGER_LIMIT), event]
}

export function recordSlotAttention(
  ledger: AttentionEvent[], previous: AgentSlot[], slots: AgentSlot[], focus: FocusState | boolean, awaySince: number | null, now: number,
  contract?: AttentionContract,
) {
  const focusState = typeof focus === 'boolean' ? undefined : focus
  const shielded = contract ? shieldsAttention(focusState, contract) : typeof focus === 'boolean' ? focus : shieldsAttention(focus)
  const before = new Map(previous.map(slot => [slot.id, slot]))
  let next = ledger
  let eventIds: Set<string> | undefined
  const away = awaySince !== null || contract?.posture === 'away' || contract?.previousPostureBeforeFocus === 'away'
  for (const slot of slots) {
    const status = slotStatus(slot)
    if (!status) continue
    const prior = before.get(slot.id)
    if (prior && slotStatus(prior) === status && prior.pendingApproval?.id === slot.pendingApproval?.id) {
      const runningUpdate = status === 'running' && (
        prior.status !== slot.status || prior.lastLog !== slot.lastLog || prior.progress !== slot.progress
      )
      const recordRunningUpdate = runningUpdate && ((contract && shielded) || (awaySince !== null && !next.some(event =>
        event.projectId === slot.id && event.whileAway && event.timestamp >= awaySince)))
      if (!recordRunningUpdate) continue
    }
    const deferred = shielded && (status === 'completed' || (status === 'running' && Boolean(contract)) || (status === 'needs_decision' &&
      ((!contract && typeof focus === 'boolean') || !breaksAttentionShield(slot, focusState, now, contract))))
    const row = slotRow(slot, status, now)
    eventIds ??= new Set(ledger.map(event => event.id))
    const prefix = slot.id + ':' + now + ':' + status
    let id = prefix
    for (let suffix = 2; eventIds.has(id); suffix++) id = prefix + ':' + suffix
    eventIds.add(id)
    next = appendAttentionEvent(next, {
      ...row, id, approvalId: slot.pendingApproval?.id,
      ...(slot.source && { sessionKey: slot.source + ':' + (slot.upstreamSlotId ?? slot.id) }),
      status: deferred ? 'deferred_by_focus' : status,
      ...(deferred && { deferredStatus: status }),
      unread: status === 'needs_decision' || away || deferred, whileAway: away,
    })
  }
  return next
}

export function recordPatrolAttention(
  ledger: AttentionEvent[], report: PatrolSummary, shielded: boolean, away: boolean, now: number,
) {
  const id = 'patrol:' + report.id
  if (ledger.some(event => event.id === id)) return ledger
  return appendAttentionEvent(ledger, {
    id, projectId: id, projectLabel: compactLine(report.projectLabel), provider: 'Mattie',
    summary: compactLine(report.summary || report.projectLabel), timestamp: now,
    status: shielded ? 'deferred_by_focus' : 'completed', deferredStatus: shielded ? 'completed' : undefined,
    unread: away || shielded, whileAway: away,
  })
}

export function briefingUnreadCount(ledger: AttentionEvent[], slots: AgentSlot[], shielded: boolean) {
  const current = new Map(slots.map(slot => [slot.id, slot.pendingApproval?.id]))
  const unread = new Set<string>()
  for (const event of ledger) {
    if (!event.unread) continue
    if (event.status === 'deferred_by_focus' && shielded) continue
    if ((event.status === 'needs_decision' || event.deferredStatus === 'needs_decision') &&
      current.get(event.projectId) !== event.approvalId) continue
    unread.add(event.projectId)
  }
  return unread.size
}

export function reunionBadgeTone(unread: number, decisionCount: number, reunionOpen: boolean) {
  return reunionOpen || unread === 0 ? null : decisionCount > 0 ? 'decision' : 'neutral'
}

export function buildReturnBriefing(ledger: AttentionEvent[], slots: AgentSlot[], sinceTimestamp: number) {
  const history = new Map<string, AttentionEvent>()
  const resolutions = new Map<string, BriefingRow>()
  for (const event of ledger) {
    if (event.timestamp < sinceTimestamp) continue
    if (event.status === 'resolved') {
      const { id, projectId, projectLabel, provider, summary, timestamp } = event
      const key = JSON.stringify([event.sessionKey ?? projectId, event.approvalId ?? id])
      resolutions.set(key, { id, projectId, projectLabel, provider, summary, timestamp, status: 'resolved' })
    } else {
      history.set(event.projectId, event)
    }
  }
  const groups = new Map<string, BriefingRow>()
  for (const [id, event] of history) {
    if (event.status === 'completed' || (event.status === 'deferred_by_focus' &&
      (event.deferredStatus === 'completed' || event.deferredStatus === undefined))) {
      const { projectId, projectLabel, provider, summary, timestamp } = event
      groups.set(id, { projectId, projectLabel, provider, summary, timestamp, status: 'completed' })
    }
  }
  for (const slot of slots) {
    const status = slotStatus(slot)
    const event = history.get(slot.id)
    if (!status || (status === 'completed' && !event && sinceTimestamp > 0)) continue
    groups.set(slot.id, slotRow(slot, status, event?.timestamp ?? 0))
  }
  const sorted = [...groups.values(), ...resolutions.values()].sort((a, b) =>
    priority[a.status] - priority[b.status] || b.timestamp - a.timestamp)
  const completedCount = sorted.filter(row => row.status === 'completed').length
  const runningCount = sorted.filter(row => row.status === 'running').length
  const decisionCount = sorted.filter(row => row.status === 'needs_decision').length
  const decisionLabel = decisionCount === 1 ? 'decision' : 'decisions'
  const completedLabel = completedCount === 1 ? 'task finished' : 'tasks finished'
  const activity = decisionCount
    ? 'You have ' + decisionCount + ' ' + decisionLabel + ' to review' + (decisionCount === 1 ? ' for ' + sorted[0].projectLabel : '') + '.'
    : completedCount ? 'All clear. ' + completedCount + ' ' + completedLabel + ' with no decisions waiting.'
    : runningCount ? 'Work is underway. No decisions are waiting.' : ''
  const resolvedCount = resolutions.size
  const outcome = resolvedCount ? resolvedCount + (resolvedCount === 1 ? ' decision was' : ' decisions were') +
    ' resolved while you were away.' : ''
  const synthesis = [activity, outcome].filter(Boolean).join(' ') || 'No recent activity or decisions to review.'
  return { completedCount, runningCount, decisionCount, rows: sorted.slice(0, 6), synthesis }
}
