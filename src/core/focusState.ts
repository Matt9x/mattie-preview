export type FocusPhase = 'idle' | 'focus' | 'break' | 'paused'
export type RunningFocusPhase = 'focus' | 'break'

export interface FocusState {
  phase: FocusPhase
  pausedPhase: RunningFocusPhase | null
  endsAt: string | null
  startedAt?: string
  durationSec: number
  focusDurationSec: number
  remainingSec: number
  completedRounds: number
  targetRounds: number
  linkedBlockId?: string
  linkedTodoId?: string
  courseCode?: string
  label: string
  suppressNonUrgentAlerts: boolean
  serverTime?: string
}

export interface FocusAdjustOptions {
  durationSec?: number
  suppressNonUrgentAlerts?: boolean
}

export interface FocusStartOptions extends FocusAdjustOptions {
  targetRounds?: number
  linkedBlockId?: string
  linkedTodoId?: string
  courseCode?: string
  label?: string
}

export type FocusCommand = { type: 'start'; options: FocusStartOptions }
  | { type: 'adjust'; options: FocusAdjustOptions }
  | { type: 'pause' | 'resume' | 'stop' }

export const DEFAULT_FOCUS_SEC = 25 * 60
export const MIN_FOCUS_SEC = 15 * 60
export const MAX_FOCUS_SEC = 60 * 60
export const FOCUS_DETENT_SEC = 5 * 60
const BREAK_SEC = 5 * 60

export type AmbientLayer = 'rain' | 'brown' | 'tick' | 'air'
export type AmbientMix = Record<AmbientLayer, number>

export function idleFocus(durationSec = DEFAULT_FOCUS_SEC, suppressNonUrgentAlerts = false): FocusState {
  return {
    phase: 'idle', pausedPhase: null, endsAt: null, durationSec, focusDurationSec: durationSec, remainingSec: durationSec,
    completedRounds: 0, targetRounds: 4, label: '', suppressNonUrgentAlerts,
  }
}

export function displayedFocusPhase(state: FocusState) {
  return state.phase === 'paused' ? state.pausedPhase : state.phase === 'idle' ? null : state.phase
}

export function formatFocusCountdown(remainingSec: number) {
  const seconds = Math.max(0, Math.ceil(remainingSec))
  const minutes = String(Math.floor(seconds / 60)).padStart(2, '0')
  return minutes + ':' + String(seconds % 60).padStart(2, '0')
}

function duration(value: number | undefined, fallback: number) {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(1, Math.min(MAX_FOCUS_SEC, Math.round(value)))
}

function endAt(now: number, seconds: number) {
  return new Date(now + seconds * 1000).toISOString()
}

export function refreshFocusRemaining(state: FocusState, now: number) {
  const remainingSec = state.endsAt === null ? state.remainingSec : Math.max(0, Math.ceil((Date.parse(state.endsAt) - now) / 1000))
  return remainingSec === state.remainingSec ? state : { ...state, remainingSec }
}

export function reduceFocus(previous: FocusState, command: FocusCommand | { type: 'tick' }, now: number): FocusState {
  let state = refreshFocusRemaining(previous, now)
  while (state.endsAt !== null && state.remainingSec === 0) {
    const phase = state.phase === 'focus' ? 'break' : 'focus'
    const completedRounds = state.completedRounds + Number(state.phase === 'focus')
    if (completedRounds >= state.targetRounds) {
      state = { ...idleFocus(state.focusDurationSec, state.suppressNonUrgentAlerts), completedRounds, targetRounds: state.targetRounds }
      break
    }
    const durationSec = phase === 'break' ? BREAK_SEC : state.focusDurationSec
    state = refreshFocusRemaining({ ...state, phase, durationSec, completedRounds,
      endsAt: endAt(Date.parse(state.endsAt), durationSec) }, now)
  }
  switch (command.type) {
    case 'tick': return state
    case 'start': {
      if (state.phase !== 'idle') return state
      const options = command.options
      const durationSec = duration(options.durationSec, state.focusDurationSec)
      const targetRounds = options.targetRounds === undefined || !Number.isFinite(options.targetRounds) ? 4
        : Math.max(1, Math.min(4, Math.round(options.targetRounds)))
      return {
        ...idleFocus(durationSec, options.suppressNonUrgentAlerts ?? state.suppressNonUrgentAlerts),
        phase: 'focus', startedAt: endAt(now, 0), endsAt: endAt(now, durationSec), targetRounds, label: options.label?.trim() || 'Focus',
        linkedBlockId: options.linkedBlockId, linkedTodoId: options.linkedTodoId, courseCode: options.courseCode,
      }
    }
    case 'pause':
      if (state.phase === 'focus' || state.phase === 'break') return { ...state, phase: 'paused', pausedPhase: state.phase, endsAt: null }
      return state
    case 'resume':
      if (state.phase !== 'paused' || state.pausedPhase === null) return state
      return reduceFocus({ ...state, phase: state.pausedPhase, pausedPhase: null,
        endsAt: endAt(now, state.remainingSec) }, { type: 'tick' }, now)
    case 'stop': return idleFocus(state.focusDurationSec, state.suppressNonUrgentAlerts)
    case 'adjust': {
      const { suppressNonUrgentAlerts = state.suppressNonUrgentAlerts } = command.options
      const focusDurationSec = state.phase === 'idle' || state.phase === 'paused'
        ? duration(command.options.durationSec, state.focusDurationSec) : state.focusDurationSec
      if (state.pausedPhase === 'focus' && focusDurationSec <= state.durationSec - state.remainingSec) {
        throw new Error('Choose a duration greater than the time already focused.')
      }
      const patch = { ...state, focusDurationSec, suppressNonUrgentAlerts }
      if (state.phase === 'idle' || state.pausedPhase === 'focus') return { ...patch, durationSec: focusDurationSec,
        remainingSec: Math.max(0, state.remainingSec + focusDurationSec - state.focusDurationSec) }
      return patch
    }
  }
}
