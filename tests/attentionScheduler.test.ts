import assert from 'node:assert/strict'
import test from 'node:test'
import * as scheduler from '../src/core/attention/attentionStatus'
import { evaluateDecisionCard } from '../src/core/attention/decisionEngine'
import { emptySlot } from '../src/core/deskStore'
import { idleFocus, reduceFocus } from '../src/core/focusState'
import type { AgentSlot } from '../src/core/types'

const now = 600_000
const focus = reduceFocus(idleFocus(), { type: 'start', options: { suppressNonUrgentAlerts: true } }, now)
const contract = { summary: 'Edit application code', allowedPaths: ['src/**'] }
const gate = (id: string, path: string, timing = {}) => {
  const request = { id: id + '-gate', command: 'Edit ' + path, summary: 'Apply update', ...timing }
  return { ...session(id), status: 'NEEDS_APPROVAL', pendingApproval: {
    ...request, decisionCard: evaluateDecisionCard(request, contract, { timestamp: now }),
  } } satisfies AgentSlot
}
const session = (id: string) => ({ ...emptySlot(0), id, name: id, status: 'CODING' as const })
const loadSchedule = async () => {
  const module = await import('../src/core/attention/attentionScheduler').catch(() => null)
  assert.ok(module, 'Phase 11 scheduler is available')
  return module.schedulePhysicalSlots
}

test('schedules four of eight logical sessions and retains a manual pin during urgent preemption', async () => {
  const schedule = await loadSchedule()
  const sessions = Array.from({ length: 8 }, (_, n) => session('session-' + n))
  const initial = schedule(sessions, [], { now })
  assert.equal(initial.sessions.length, 8)
  assert.equal(initial.assignment.filter(Boolean).length, 4)
  const next = schedule([
    { ...sessions[7], pinnedSlotIndex: 0 },
    gate('session-6', 'prisma/schema.prisma'),
    ...sessions.slice(0, 6),
  ], initial.assignment, { now: now + 1 })
  assert.equal(next.assignment[0]?.sessionId, 'session-7')
  assert.ok(next.assignment.some(entry => entry?.sessionId === 'session-6'))
  assert.equal(next.sessions[0].id, 'session-6')
})

test('two concurrent critical approvals immediately preempt unpinned slots even when an incumbent is on HOLD', async () => {
  const schedule = await loadSchedule()
  const incumbents = [
    { ...session('pin-0'), pinnedSlotIndex: 0 as const },
    { ...session('pin-1'), pinnedSlotIndex: 1 as const },
    { ...gate('hold', 'src/control.ts', { requestedAt: 0, expiresAt: now + 10 }), pendingApproval: {
      id: 'hold-gate', command: 'Edit src/control.ts', summary: 'Apply update', deskOnly: true,
      requestedAt: 0, expiresAt: now + 10,
    } },
    session('work'),
  ]
  const first = schedule(incumbents, [], { now })
  const risk = gate('risk', 'src/generated.ts')
  risk.pendingApproval.decisionCard = evaluateDecisionCard({
    id: 'risk-gate', command: 'Delete src/generated.ts', summary: 'Delete generated file', action: 'file_delete',
  }, contract, { timestamp: now })
  const schemaConflict = gate('schema', 'db/schema.sql')
  const next = schedule([...incumbents, risk, schemaConflict], first.assignment, { now: now + 1 })
  assert.deepEqual(next.assignment.slice(0, 2), first.assignment.slice(0, 2))
  assert.deepEqual(new Set(next.assignment.slice(2).map(slot => slot?.sessionId)), new Set(['risk', 'schema']))
})

test('fully pinned slots remain locked while Focus can surface an off-desk critical approval', async () => {
  const schedule = await loadSchedule()
  const pins = ([0, 1, 2, 3] as const).map(index => ({ ...session('pin-' + index), pinnedSlotIndex: index }))
  const conflict = gate('conflict', 'db/schema.sql')
  const first = schedule(pins, [], { now, focus })
  const next = schedule([...pins, conflict], first.assignment, { now: now + 1, focus })
  assert.deepEqual(next.assignment, first.assignment)
  assert.equal(next.sessions.find(candidate => candidate.id === conflict.id)?.physicalSlotIndex, undefined)
  assert.equal(scheduler.canSurfaceApproval(conflict, focus, now + 1), true)
})

test('routine promotion requires both dwell and score margin', async () => {
  const schedule = await loadSchedule()
  const sessions = Array.from({ length: 4 }, (_, n) => session('work-' + n))
  const initial = schedule(sessions, [], { now })
  const pending = gate('normal', 'src/control.ts')
  const beforeDwell = schedule([...sessions, pending], initial.assignment, { now: now + 7_999 })
  assert.deepEqual(beforeDwell.assignment, initial.assignment)
  const beforeMargin = schedule([...sessions, session('another')], initial.assignment, { now: now + 8_000 })
  assert.deepEqual(beforeMargin.assignment, initial.assignment)
  const afterDwell = schedule([...sessions, pending], initial.assignment, { now: now + 8_000 })
  assert.ok(afterDwell.assignment.some(entry => entry?.sessionId === 'normal'))
})

test('Focus immediately surfaces critical, expiring and long-blocked approvals', () => {
  const breakthrough = scheduler.shouldBreakThroughShield
  assert.equal(typeof breakthrough, 'function')
  assert.equal(breakthrough(gate('risk', 'db/schema.sql').pendingApproval.decisionCard, focus, now), true)
  const normal = gate('normal', 'src/control.ts').pendingApproval.decisionCard
  assert.equal(breakthrough(normal, focus, now), false)
  assert.equal(breakthrough({ ...normal, expiresAt: now + 60_000 }, focus, now), true)
  assert.equal(breakthrough({ ...normal, timestamp: now - 300_000 }, focus, now), true)
})
