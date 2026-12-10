import type { DataSourceMode } from '../types'
import type { DecisionCard } from './decisionEngine'
import type { AttentionEvent } from './returnBriefing'

export type GovernanceEventType = 'approval_requested' | 'decision_approved' | 'decision_adjusted' |
  'decision_aborted' | 'contract_amended' | 'shield_deferred' | 'task_completed' | 'task_started' | 'task_progress' | 'task_failed' |
  'causal_invalidated' | 'context_drifted' | 'causal_rescoped' | 'causal_rolled_back'

export interface GovernanceEvent {
  type: GovernanceEventType
  timestamp: number
  id?: string
  cursor?: number | string
  sessionKey?: string
  source?: DataSourceMode
  approvalId?: string
  guidance?: string
  dispatchedToThread?: boolean
  status?: string
  summary?: string
  projectLabel?: string
  projectId?: string
  provider?: string
  whileAway?: boolean
  intentStatus?: DecisionCard['intentStatus']
  actor?: string
  contractVersion?: number
}

export interface AttentionLedgerQuery { since?: number; cursor?: number | string; limit?: number }
export interface LedgerPage { events: GovernanceEvent[]; nextCursor?: number | string | null }

export interface QueuedGovernance { endpoint: string; event: GovernanceEvent & { id: string } }
const outboxKey = 'mattie.attention.outbox'

export function readAttentionOutbox(): QueuedGovernance[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(outboxKey) ?? '[]')
    return Array.isArray(entries) ? entries.filter(entry => typeof entry?.endpoint === 'string' &&
      typeof entry.event?.id === 'string' && typeof entry.event.type === 'string' &&
      Number.isSafeInteger(entry.event.timestamp)).slice(-1_000) : []
  } catch { return [] }
}

export function saveAttentionOutbox(entries: Iterable<QueuedGovernance>) {
  try {
    const outbox = [...entries]
    if (outbox.length) localStorage.setItem(outboxKey, JSON.stringify(outbox))
    else localStorage.removeItem(outboxKey)
  } catch { /* Use the current session while storage is unavailable. */ }
}

export function briefingEvents(entries: GovernanceEvent[], acknowledgedAt: number): AttentionEvent[] {
  return entries.flatMap((entry): AttentionEvent[] => {
    if (!entry.id || (!entry.projectId && !entry.sessionKey)) return []
    const awayResolution = entry.whileAway && (entry.type === 'decision_approved' || entry.type === 'decision_aborted' ||
      entry.type === 'decision_adjusted')
    const status = entry.type === 'task_completed' ? 'completed' : entry.type === 'shield_deferred' ?
      'deferred_by_focus' : entry.type === 'approval_requested' ? 'needs_decision' : awayResolution ? 'resolved' : null
    if (!status) return []
    const projectId = entry.projectId ?? entry.sessionKey!
    const outcome = entry.type === 'decision_approved' ? 'Approved' : entry.type === 'decision_adjusted' ? 'Returned for changes' :
      entry.status === 'timeout' ? 'Timed out' : 'Aborted'
    const summary = status === 'resolved' ? [outcome, entry.summary].filter(Boolean).join(' · ') : entry.summary ?? ''
    return [{
      id: entry.id, projectId, sessionKey: entry.sessionKey, projectLabel: entry.projectLabel ?? projectId,
      provider: entry.provider ?? entry.source ?? 'Mattie',
      summary, timestamp: entry.timestamp, approvalId: entry.approvalId, status,
      deferredStatus: status === 'deferred_by_focus' ? (entry.approvalId ? 'needs_decision' :
        entry.status === 'running' ? 'running' : 'completed') : undefined,
      unread: entry.timestamp > acknowledgedAt, whileAway: entry.whileAway,
    }]
  })
}
