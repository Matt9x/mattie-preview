import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readPlanningJson, serialPlanningWork, writePlanningJson } from '../planning/persistence.mjs'
import { defaultDataDir } from '../secrets.mjs'

const sampleLimit = 200
const minuteMs = 60_000
const counters = Object.freeze({
  shielded: 'shieldedEventsCount',
  contract_amended: 'contractAmendments',
  causal_invalidated: 'causalInvalidationsCaught',
  causal_rescoped: 'causalRescoped',
  causal_rolled_back: 'causalRolledBack',
})
const outcomeNames = ['adjusted', 'approved', 'aborted']
const intentStates = ['aligned', 'scope_conflict', 'high_risk', 'uncertain']

function empty() {
  return {
    startedAt: null,
    activeDays: [],
    deepWorkMinutes: 0,
    shieldedEventsCount: 0,
    decisionsEvaluated: 0,
    conflictsCaught: 0,
    uncertainCaught: 0,
    outcomes: { adjusted: 0, approved: 0, aborted: 0 },
    contractAmendments: 0,
    causalInvalidationsCaught: 0,
    causalRescoped: 0,
    causalRolledBack: 0,
    reunionRecoverySamplesMs: [],
  }
}

const isCount = value => Number.isSafeInteger(value) && value >= 0
const isDuration = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function validState(state) {
  const fields = Object.keys(empty())
  if (!state || typeof state !== 'object' || Object.keys(state).length !== fields.length ||
    fields.some(key => !Object.hasOwn(state, key))) return false
  return (state.startedAt === null || isCount(state.startedAt) && state.startedAt <= 8.64e15) &&
    Array.isArray(state.activeDays) && state.activeDays.every((value, index, days) => isDay(value) &&
      (index === 0 || days[index - 1] < value)) && typeof state.deepWorkMinutes === 'number' &&
    isDuration(Math.round(state.deepWorkMinutes * minuteMs)) &&
    Object.values(counters).every(key => isCount(state[key])) &&
    ['decisionsEvaluated', 'conflictsCaught', 'uncertainCaught'].every(key => isCount(state[key])) &&
    state.outcomes && Object.keys(state.outcomes).length === outcomeNames.length &&
    outcomeNames.every(key => isCount(state.outcomes[key])) && Array.isArray(state.reunionRecoverySamplesMs) &&
    state.reunionRecoverySamplesMs.length <= sampleLimit && state.reunionRecoverySamplesMs.every(isCount)
}

function localDay(at) {
  const date = new Date(at)
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-')
}

function summary(state) {
  const { reunionRecoverySamplesMs, ...proof } = structuredClone(state)
  const sorted = reunionRecoverySamplesMs.sort((a, b) => a - b)
  const recoverySamples = sorted.length
  const mid = Math.floor(recoverySamples / 2)
  const medianMs = recoverySamples % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2
  return {
    ...proof,
    recoverySamples,
    medianRecoverySec: recoverySamples ? medianMs / 1000 : null,
    avgRecoverySec: recoverySamples ? sorted.reduce((sum, ms) => sum + ms / recoverySamples, 0) / 1000 : null,
  }
}

function markdownReport(proof) {
  const seconds = value => value === null ? '—' : String(Number(value.toFixed(3))) + ' s'
  const number = value => String(Number(value.toFixed(3)))
  const rows = [
    ['First activity', proof.startedAt === null ? '—' : localDay(proof.startedAt)],
    ['Active days', proof.activeDays.length],
    ['Deep Work', number(proof.deepWorkMinutes) + ' min'],
    ['Shielded events', proof.shieldedEventsCount],
    ['Decisions evaluated', proof.decisionsEvaluated],
    ['Conflicts caught', proof.conflictsCaught],
    ['Uncertain decisions caught', proof.uncertainCaught],
    ['Approved', proof.outcomes.approved], ['Adjusted', proof.outcomes.adjusted], ['Aborted', proof.outcomes.aborted],
    ['Contract amendments', proof.contractAmendments],
    ['Causal drifts caught', proof.causalInvalidationsCaught],
    ['Causal steps re-scoped', proof.causalRescoped], ['Causal steps rolled back', proof.causalRolledBack],
    ['Reunion measurements', proof.recoverySamples], ['Median Reunion time', seconds(proof.medianRecoverySec)],
    ['Average Reunion time', seconds(proof.avgRecoverySec)],
  ]
  return ['# Mattie Local Usage Proof', '', '| Metric | Value |', '| --- | ---: |',
    ...rows.map(([label, value]) => `| ${label} | ${value} |`), ''].join('\n')
}

export async function openDogfoodStore(directory = defaultDataDir(), now = Date.now) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'dogfood-telemetry.json')
  let state = await readPlanningJson(file, empty(), validState)
  let closed = false
  const work = serialPlanningWork()

  async function save(next) {
    for (let attempt = 0; ; attempt++) {
      try {
        await writePlanningJson(file, next)
        state = next
        return
      } catch (error) {
        // A Windows scanner can briefly block replacement of the existing file.
        if (process.platform !== 'win32' || error.syscall !== 'rename' ||
          !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 3) throw error
        await delay(10 * 2 ** attempt)
      }
    }
  }

  return {
    async record(event, value) {
      if (closed) return
      const countKey = Object.hasOwn(counters, event) ? counters[event] : undefined
      const outcome = outcomeNames.includes(event)
      const duration = event === 'deep_work_ms' || event === 'reunion_recovered'
      const decision = event === 'decision_evaluated'
      const units = countKey ? value ?? 1 : 1
      if ((!countKey && !outcome && !duration && !decision && event !== 'activity') ||
        (countKey && (!isCount(units) || units === 0)) || (duration && !isDuration(value)) ||
        (decision && value !== undefined && !intentStates.includes(value)) ||
        ((outcome || event === 'activity') && value !== undefined)) throw new TypeError('Invalid local usage measurement.')
      const at = now()
      const day = localDay(at)
      if (!isCount(at) || !isDay(day)) throw new TypeError('Invalid local usage time.')

      await work.run(async () => {
        const activeDays = state.activeDays.includes(day) ? state.activeDays : [...state.activeDays, day].sort()
        if (event === 'activity' && state.startedAt !== null && activeDays === state.activeDays) return
        const next = { ...state, startedAt: state.startedAt ?? at, activeDays }
        const sum = (before, increment = 1) => Math.min(Number.MAX_SAFE_INTEGER, before + increment)
        if (countKey) next[countKey] = sum(next[countKey], units)
        else if (outcome) next.outcomes = { ...next.outcomes, [event]: sum(next.outcomes[event]) }
        else if (decision) {
          next.decisionsEvaluated = sum(next.decisionsEvaluated)
          if (value === 'scope_conflict') next.conflictsCaught = sum(next.conflictsCaught)
          if (value === 'uncertain') next.uncertainCaught = sum(next.uncertainCaught)
        } else if (event === 'deep_work_ms') {
          next.deepWorkMinutes = sum(Math.round(next.deepWorkMinutes * minuteMs), Math.round(value)) / minuteMs
        } else if (event === 'reunion_recovered') {
          next.reunionRecoverySamplesMs = [...next.reunionRecoverySamplesMs.slice(1 - sampleLimit), Math.round(value)]
        }
        await save(next)
      })
    },
    proof: () => summary(state),
    exportAnonymizedProof(format) {
      if (format === 'json') return summary(state)
      if (format === 'markdown') return markdownReport(summary(state))
      throw new TypeError('Unsupported local usage proof format.')
    },
    async reset() {
      if (closed) return
      await work.run(() => save(empty()))
    },
    settle: work.settle,
    close() {
      closed = true
      return work.settle()
    },
  }
}
