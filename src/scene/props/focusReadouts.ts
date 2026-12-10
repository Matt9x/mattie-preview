import { displayedFocusPhase, type FocusState } from '../../core/focusState'
import type { AgentSlot } from '../../core/types'

export function isDeckPauseTarget(slot: AgentSlot) {
  return slot.status !== 'IDLE' && slot.status !== 'COMPLETED'
}

export type DeckRound = 'complete' | 'current' | 'dim'

export function resolveDeckRounds(focus: FocusState, slots: AgentSlot[]): DeckRound[] | null {
  if (focus.phase === 'idle' || slots.some(isDeckPauseTarget)) return null
  const current = displayedFocusPhase(focus) === 'focus' ? focus.completedRounds : -1
  return [0, 1, 2, 3].map(index => index < focus.completedRounds ? 'complete'
    : index === current ? 'current' : 'dim')
}
