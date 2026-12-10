import type { AgentSlot } from '../types'
import type { AttentionContract } from './attentionContract'
import type { DecisionCard } from './decisionEngine'

export type CalmPhase = 'ambient' | 'intervention' | 'reunion'
type CameraTarget = 'ambient' | 'intervention'

export interface CalmChoreography {
  phase: CalmPhase
  whisperTone: 'calm' | 'intervention' | 'reunion'
  whisperHeadline: string
  whisperStats: string
  cameraTarget: CameraTarget
  focusDimFactor: number
  elapsedContext?: string
}

interface ChoreographyInput {
  contract: AttentionContract
  slots: readonly (AgentSlot | null)[]
  logicalSessions: readonly AgentSlot[]
  activeDecisionCard?: Pick<DecisionCard, 'intentStatus'> | null
  reunionOpen: boolean
  inspectorOpen: boolean
  shieldedCount: number
  elapsedMs: number
  decisionCount?: number
  reunionReason?: 'focus' | 'away'
}

const ambientHeadlines: Record<AttentionContract['posture'], string> = {
  deep_work: "You're free to focus",
  co_pilot: 'Agents running quietly',
  away: 'Standing by while away',
}

function formatElapsed(elapsedMs: number) {
  const minutes = Math.floor(elapsedMs / 60_000)
  if (minutes === 0) return '<1m'
  if (minutes < 60) return minutes + 'm'
  const hours = Math.floor(minutes / 60)
  return hours + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '')
}

export function resolveCalmChoreography({ contract, slots, logicalSessions, activeDecisionCard, reunionOpen,
  inspectorOpen, shieldedCount, elapsedMs, decisionCount, reunionReason }: ChoreographyInput): CalmChoreography {
  const sessions = logicalSessions.length ? logicalSessions : slots
  const active = sessions.reduce((count, session) => count + Number(Boolean(session &&
    session.status !== 'IDLE' && session.status !== 'COMPLETED')), 0)
  const whisperStats = [active ? active + ' active' : '', shieldedCount ? shieldedCount + ' shielded' : '']
    .filter(Boolean).join(' · ')

  if (reunionOpen) {
    const away = reunionReason === 'away' || (!reunionReason && contract.posture === 'away')
    const elapsedContext = elapsedMs > 0 ? (away ? 'While you were away' : 'While you focused') +
      ' · ' + formatElapsed(elapsedMs) : undefined
    return { phase: 'reunion', whisperTone: 'reunion', whisperHeadline: 'Ready for handoff', whisperStats,
      cameraTarget: 'ambient', focusDimFactor: 0.08, elapsedContext }
  }

  const waiting = Math.max(activeDecisionCard ? 1 : 0, decisionCount ?? 0)
  if (waiting > 0) {
    const conflict = activeDecisionCard?.intentStatus === 'scope_conflict'
    const whisperHeadline = waiting === 1 ? (conflict ? '1 conflict needs your call' : '1 decision waiting')
      : waiting + ' decisions waiting'
    return { phase: 'intervention', whisperTone: 'intervention', whisperHeadline, whisperStats,
      cameraTarget: contract.cameraGlideOnIntervention && !inspectorOpen ? 'intervention' : 'ambient', focusDimFactor: 0.15 }
  }

  return { phase: 'ambient', whisperTone: 'calm', whisperHeadline: ambientHeadlines[contract.posture], whisperStats,
    cameraTarget: 'ambient', focusDimFactor: 0 }
}

interface CalmCameraGlide {
  phase: CalmPhase
  target: CameraTarget | null
  returnToAmbient: boolean
}

type CameraEvent = { type: 'phase'; phase: CalmPhase; cameraTarget: CameraTarget;
  blocked: boolean; prefersReducedMotion: boolean; orbiting?: boolean } | { type: 'orbit-start' } | { type: 'finished' }

export const initialCalmCameraGlide: CalmCameraGlide = { phase: 'ambient', target: null, returnToAmbient: false }

export function reduceCalmCameraGlide(state: CalmCameraGlide, event: CameraEvent): CalmCameraGlide {
  if (event.type === 'orbit-start') return { ...state, target: null, returnToAmbient: state.phase === 'intervention' && state.returnToAmbient }
  if (event.type === 'finished') return { ...state, target: null, returnToAmbient: state.target === 'intervention' }
  const allowed = !event.blocked && !event.prefersReducedMotion && !event.orbiting
  if (event.phase === 'intervention') {
    if (allowed && event.cameraTarget === 'intervention') {
      return state.phase === event.phase ? state : { phase: event.phase, target: 'intervention', returnToAmbient: true }
    }
    return { ...state, phase: event.phase, target: null }
  }
  const returnToAmbient = state.returnToAmbient && !event.orbiting
  return { phase: event.phase, target: allowed && returnToAmbient ? 'ambient' : null, returnToAmbient }
}
