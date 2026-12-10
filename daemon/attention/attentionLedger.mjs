import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readPlanningJson, serialPlanningWork, writePlanningJson } from '../planning/persistence.mjs'

export const attentionLedgerCapacity = 1000
export const attentionEventTypes = Object.freeze([
  'approval_requested', 'decision_approved', 'decision_adjusted', 'decision_aborted',
  'contract_amended', 'shield_deferred', 'task_completed', 'task_started', 'task_progress', 'task_failed',
  'causal_invalidated', 'context_drifted', 'causal_rescoped', 'causal_rolled_back',
])

export async function openAttentionLedger(directory) {
  const file = join(directory, 'attention-ledger.json')
  let state = await readPlanningJson(file, { cursor: 0, events: [] }, value =>
    Number.isSafeInteger(value?.cursor) && value.cursor >= 0 && Array.isArray(value.events) &&
    value.events.length <= attentionLedgerCapacity && value.events.every(event =>
      typeof event?.id === 'string' && Number.isSafeInteger(event.cursor) && Number.isFinite(event.timestamp)))
  const work = serialPlanningWork()
  return {
    append(input) {
      return work.run(async () => {
        if (input.id) {
          const previous = state.events.find(event => event.id === input.id)
          if (previous) return { event: structuredClone(previous), added: false }
        }
        const cursor = state.cursor + 1
        const event = { ...input, id: input.id ?? randomUUID(), cursor }
        const next = { cursor, events: [...state.events, event].slice(-attentionLedgerCapacity) }
        await writePlanningJson(file, next)
        state = next
        return { event: structuredClone(event), added: true }
      })
    },
    query({ since, cursor = 0, limit = attentionLedgerCapacity } = {}) {
      const events = state.events.filter(event => event.cursor > cursor &&
        (since === undefined || event.timestamp >= since)).slice(0, limit)
      return { events: structuredClone(events), nextCursor: events.at(-1)?.cursor ?? cursor }
    },
    settle: work.settle,
  }
}
