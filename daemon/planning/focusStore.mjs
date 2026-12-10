import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { defaultDataDir } from '../secrets.mjs'
import { planningError, readPlanningJson, serialPlanningWork, writePlanningJson } from './persistence.mjs'

const breakSec = 300
const iso = instant => new Date(instant).toISOString()

function idle(focusDurationSec = 1500, suppressNonUrgentAlerts = false, targetRounds = 4, completedRounds = 0) {
  return { phase:'idle', durationSec:focusDurationSec, remainingSec:focusDurationSec, focusDurationSec,
    completedRounds, targetRounds, label:'', suppressNonUrgentAlerts, pausedPhase:null, endsAt:null }
}

function duration(value) {
  if (!Number.isInteger(value) || value < 1 || value > 3600) throw planningError('Choose a focus duration between 1 second and 60 minutes.')
  return value
}

function rounds(value) {
  if (!Number.isInteger(value) || value < 1 || value > 4) throw planningError('Choose between one and four rounds.')
  return value
}

function inputText(value, limit) {
  if (value == null) return undefined
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) {
    throw planningError('Invalid focus label or linked item.')
  }
  return value.trim() || undefined
}

function suppression(value) {
  if (typeof value !== 'boolean') throw planningError('Choose whether to dim non-urgent Focus alerts.')
  return value
}

function remaining(state, at) {
  return state.endsAt ? Math.max(0, Math.ceil((Date.parse(state.endsAt) - at) / 1000)) : state.remainingSec
}

function focusPhase(state, at) {
  return { ...state, phase:'focus', durationSec:state.focusDurationSec, remainingSec:state.focusDurationSec,
    roundStartedAt:iso(at), endsAt:iso(at + state.focusDurationSec * 1000) }
}

function newRecord(state, instant, completed) {
  const seconds = completed ? state.durationSec : Math.max(0, state.durationSec - remaining(state, instant))
  if (!seconds) return null
  const record = { id:state.sessionId + ':' + (state.completedRounds + 1), startedAt:state.roundStartedAt,
    endedAt:iso(instant), durationMin:Number((seconds / 60).toFixed(2)), courseCode:state.courseCode,
    label:state.label, completed, linkedBlockId:state.linkedBlockId, linkedTodoId:state.linkedTodoId }
  return { record, elapsedMs: seconds * 1000 }
}

export async function createFocusStore({
  dataDir = defaultDataDir(), now = Date.now, onChange = () => {}, resolveLink = () => ({}),
  containsSecret = () => false, sanitize = value => value, onCompletedRounds,
} = {}) {
  await mkdir(dataDir, { recursive:true, mode:0o700 })
  const sessionFile = path.join(dataDir, 'focus-session.json')
  const historyFile = path.join(dataDir, 'focus-history.json')
  let history = await readPlanningJson(historyFile, [], value => Array.isArray(value) && value.every(row => row && typeof row.id === 'string'))
  let state = await readPlanningJson(sessionFile, idle(), value => value &&
    ['idle','focus','break','paused'].includes(value.phase) && Number.isInteger(value.focusDurationSec) &&
    Number.isInteger(value.durationSec) && Number.isInteger(value.remainingSec) &&
    Number.isInteger(value.completedRounds) && Number.isInteger(value.targetRounds) &&
    (['idle','paused'].includes(value.phase) || Number.isFinite(Date.parse(value.endsAt))))
  const queue = serialPlanningWork()

  function getState(at = now()) {
    const { sessionId, roundStartedAt, ...visible } = state
    return { ...visible, remainingSec:remaining(state, at), serverTime:iso(at) }
  }

  async function commit(next, records = []) {
    if (next === state) return
    const fresh = records.filter(entry => entry && !history.some(row => row.id === entry.record.id))
    if (fresh.length) {
      const updated = [...history, ...fresh.map(entry => entry.record)]
      await writePlanningJson(historyFile, updated)
      history = updated
    }
    await writePlanningJson(sessionFile, next)
    state = next
    const completedMs = fresh.reduce((total, entry) => total + (entry.record.completed ? entry.elapsedMs : 0), 0)
    if (completedMs && onCompletedRounds) {
      try { void Promise.resolve(onCompletedRounds(completedMs)).catch(() => {}) }
      catch { /* A local usage observer cannot change the Focus result. */ }
    }
    try { await onChange(getState()) } catch { /* Observer failures cannot roll back a stored transition. */ }
  }

  async function advance(at) {
    let next = state
    const records = []
    while (next.endsAt && Date.parse(next.endsAt) <= at) {
      const end = Date.parse(next.endsAt)
      if (next.phase === 'break') {
        next = focusPhase(next, end)
      } else {
        records.push(newRecord(next,end,true))
        const completed = next.completedRounds + 1
        next = completed >= next.targetRounds
          ? idle(next.focusDurationSec, next.suppressNonUrgentAlerts, next.targetRounds, completed)
          : { ...next, phase:'break', completedRounds:completed, durationSec:breakSec, remainingSec:breakSec,
            endsAt:iso(end + breakSec * 1000) }
      }
    }
    await commit(next, records)
  }

  function action(change) {
    return queue.run(async () => {
      const at = now()
      await advance(at)
      const { next, records } = await change(state, at)
      await commit(next, records)
      return getState()
    })
  }

  const store = {
    getState,
    getHistory: () => structuredClone(history),
    settle: queue.settle,
    tick: () => queue.run(async () => { await advance(now()); return getState() }),
    start(input = {}) {
      return action(async (prior, at) => {
        if (!input || typeof input !== 'object' || Array.isArray(input) || containsSecret(JSON.stringify(input))) {
          throw planningError('Provide valid focus settings and keep credentials in the Secrets Vault.')
        }
        if (prior.phase !== 'idle') throw planningError('Stop the current focus session before starting another.', 409)
        const linkedBlockId = inputText(input.linkedBlockId, 160)
        const requestedTodo = inputText(input.linkedTodoId, 160)
        const link = await resolveLink({ linkedBlockId, linkedTodoId:requestedTodo })
        const focusDurationSec = duration(input.durationSec ?? prior.focusDurationSec)
        const targetRounds = rounds(input.targetRounds ?? 4)
        const dim = suppression(input.suppressNonUrgentAlerts ?? prior.suppressNonUrgentAlerts)
        const label = sanitize(inputText(input.label, 250) ?? link.title ?? 'Focus')
        const courseCode = sanitize(inputText(input.courseCode, 160) ?? link.courseCode)
        return { next:focusPhase({ ...idle(focusDurationSec, dim, targetRounds), startedAt:iso(at), label, courseCode,
          linkedBlockId, linkedTodoId:requestedTodo ?? link.todoId, sessionId:randomUUID() }, at) }
      })
    },
    pause() {
      return action((prior, at) => ({ next:!prior.endsAt ? prior : { ...prior, phase:'paused', pausedPhase:prior.phase,
        remainingSec:remaining(prior, at), endsAt:null } }))
    },
    resume() {
      return action((prior, at) => ({ next:prior.phase !== 'paused' ? prior : { ...prior, phase:prior.pausedPhase,
        pausedPhase:null, endsAt:iso(at + prior.remainingSec * 1000) } }))
    },
    stop() {
      return action((prior, at) => ({ next:prior.phase === 'idle' && !prior.completedRounds ? prior :
        idle(prior.focusDurationSec, prior.suppressNonUrgentAlerts),
      records:prior.phase === 'focus' || prior.pausedPhase === 'focus' ? [newRecord(prior, at, false)] : [] }))
    },
    adjust(input = {}) {
      return action((prior) => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw planningError('Invalid focus adjustment.')
        let next = prior
        if (input.durationSec !== undefined) {
          if (prior.phase !== 'idle' && prior.phase !== 'paused') throw planningError('Pause Focus before changing its duration.', 409)
          const focusDurationSec = duration(input.durationSec)
          next = { ...next, focusDurationSec }
          if (prior.pausedPhase !== 'break') {
            const elapsed = prior.phase === 'idle' ? 0 : prior.durationSec - prior.remainingSec
            if (focusDurationSec <= elapsed) throw planningError('Choose a duration greater than the time already focused.')
            Object.assign(next, {durationSec:focusDurationSec, remainingSec:focusDurationSec - elapsed})
          }
        }
        if (input.suppressNonUrgentAlerts !== undefined) next = { ...next,
          suppressNonUrgentAlerts:suppression(input.suppressNonUrgentAlerts) }
        return { next }
      })
    },
  }
  // The next scheduler tick reconciles a persisted deadline if the app was closed.
  return store
}
