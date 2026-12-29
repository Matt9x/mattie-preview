import type { AttentionContract, AttentionPosture } from '../core/attention/attentionContract'
import { canSurfaceApproval, holdsAttention, isCriticalIntent } from '../core/attention/attentionStatus'
import { displayedFocusPhase, type FocusState } from '../core/focusState'
import type { AgentSlot } from '../core/types'

export type PeripheralCat = 'IDLE' | 'THINK' | 'FOCUS' | 'BREAK' | 'HOLD'
export type PeripheralLight = 'idle' | 'active' | 'delivered' | 'critical'

export interface PeripheralState {
  posture: AttentionPosture
  cat: PeripheralCat
  lights: readonly PeripheralLight[]
  overflow: number
  headline: string
  breakthrough: boolean
  focusEndsAt?: number
  focusRemainingSec?: number
}

export const peripheralPostures = {
  deep_work: { label: 'Deep Work', key: 'DW', next: 'co_pilot' },
  co_pilot: { label: 'Co-Pilot', key: 'CP', next: 'away' },
  away: { label: 'Away', key: 'AW', next: 'deep_work' },
} as const

export const standbyPeripheralState: PeripheralState = {
  posture: 'co_pilot', cat: 'IDLE', lights: ['idle', 'idle', 'idle', 'idle'],
  overflow: 0, headline: 'Co-Pilot · Standing by', breakthrough: false,
}

export const selectStageFrameLoop = (isStageHibernated: boolean) => isStageHibernated ? 'never' : 'always'

interface PeripheralInput {
  slots: readonly AgentSlot[]
  logicalSessions: readonly AgentSlot[]
  contract: AttentionContract
  focus: FocusState
  now: number
  reunionOpen: boolean
}

export function resolvePeripheralState({ slots, logicalSessions, contract, focus, now, reunionOpen }: PeripheralInput): PeripheralState {
  const sessions = logicalSessions.length ? logicalSessions : slots
  const requests = sessions.filter(slot => canSurfaceApproval(slot, focus, now, contract) &&
    (!reunionOpen || isCriticalIntent(slot.pendingApproval?.decisionCard?.intentStatus)))
  const interventions = requests.filter(slot => holdsAttention(slot, focus, now, contract))
  const critical = new Set(requests.filter(slot => isCriticalIntent(slot.pendingApproval?.decisionCard?.intentStatus)).map(slot => slot.id))
  const active = sessions.filter(slot => slot.status !== 'IDLE' && slot.status !== 'COMPLETED').length
  const lights = Array.from({ length: 4 }, (_, index): PeripheralLight => {
    const slot = slots[index]
    if (!slot || slot.status === 'IDLE' || slot.verificationState === 'ready_unverified') return 'idle'
    if (slot.status === 'COMPLETED') return 'delivered'
    return critical.has(slot.id) ? 'critical' : 'active'
  })
  const base = { posture: contract.posture, lights, overflow: Math.max(0, logicalSessions.length - 4) }

  if (interventions.length) {
    const first = interventions[0]
    const card = first.pendingApproval?.decisionCard
    const label = card?.intentStatus === 'scope_conflict' ? 'conflict' : card?.intentStatus === 'high_risk' ? 'risk' : 'decision'
    const project = (card?.projectLabel || first.name).replace(/\s+/g, ' ').trim().slice(0, 52)
    const headline = interventions.length === 1 && project ? '1 ' + label + ' · ' + project : interventions.length + ' decisions'
    return { ...base, cat: 'HOLD', headline, breakthrough: true }
  }

  const phase = displayedFocusPhase(focus)
  const cat = phase === 'focus' ? 'FOCUS' : phase === 'break' ? 'BREAK' : active ? 'THINK' : 'IDLE'
  const headline = reunionOpen ? 'Reunion · Ready for handoff' : phase === 'focus' ? 'Focus' : phase === 'break' ? 'Break' : requests.length
    ? requests.length + (requests.length === 1 ? ' decision waiting' : ' decisions waiting')
    : peripheralPostures[contract.posture].label + ' · ' + (active ? active + ' active' : 'Standing by')
  const endsAt = focus.endsAt === null ? NaN : Date.parse(focus.endsAt)
  return { ...base, cat, headline, breakthrough: false, ...(!reunionOpen && phase && {
    focusEndsAt: Number.isFinite(endsAt) ? endsAt : undefined, focusRemainingSec: focus.remainingSec,
  }) }
}
