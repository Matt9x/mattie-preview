import assert from 'node:assert/strict'
import test from 'node:test'
import { applyDeskEvent, emptySlot, resetDeskSession, tickDeskFocus, useDeskStore } from '../src/core/deskStore'
import { briefingEvents } from '../src/core/attention/attentionLedger'
import { briefingUnreadCount, buildReturnBriefing, reunionBadgeTone, type AttentionEvent } from '../src/core/attention/returnBriefing'
import { defaultAttentionContract } from '../src/core/attention/attentionContract'
import type { AgentSlot, AgentStatus, SlotIndex } from '../src/core/types'

function slot(slotIndex: SlotIndex, name: string, status: AgentStatus): AgentSlot {
  return {
    ...emptySlot(slotIndex), id: name, name, status, provider: 'Codex', lastLog: name + ' update',
    pendingApproval: status === 'NEEDS_APPROVAL' ? { id: name + '-gate', summary: 'Review requested', command: 'review' } : undefined,
  }
}

function completion(id: string, timestamp: number): AttentionEvent {
  return { id, projectId: id, projectLabel: id, timestamp, status: 'completed', provider: 'Claude', summary: 'Delivered', unread: true }
}

test('Reunion shows orange only with an unread live decision and hides its badge on open', () => {
  assert.equal(reunionBadgeTone(0, 0, false), null)
  assert.equal(reunionBadgeTone(2, 0, false), 'neutral')
  assert.equal(reunionBadgeTone(1, 1, false), 'decision')
  assert.equal(reunionBadgeTone(1, 1, true), null)
})

test('briefing keeps finished off-desk work, groups current work and prioritizes exact decision slots', () => {
  const slots = [slot(0, 'Frontend', 'COMPLETED'), slot(1, 'Papers', 'THINKING'), slot(2, 'API', 'NEEDS_APPROVAL')]
  const ledger = [completion('Old task', 101), completion('Architecture', 200), completion('Frontend', 230)]
  const briefing = buildReturnBriefing(ledger, slots, 150)
  assert.deepEqual(briefing.rows.map(row => [row.status, row.projectLabel]), [
    ['needs_decision', 'API'], ['completed', 'Frontend'], ['completed', 'Architecture'], ['running', 'Papers'],
  ])
  assert.equal(briefing.rows[0].slotIndex, 2)
  assert.deepEqual([briefing.completedCount, briefing.runningCount, briefing.decisionCount], [2, 1, 1])
  assert.match(briefing.synthesis, /1 .*decision.*API/i)
})

test('briefing caps project rows without truncating counts or retaining a resolved decision', () => {
  const ledger = Array.from({ length: 10 }, (_, i) => completion('Delivered ' + i, i + 100))
  ledger.push({ ...completion('Resolved', 130), status: 'needs_decision', slotIndex: 2 })
  const briefing = buildReturnBriefing(ledger, [], 0)
  assert.equal(briefing.rows.length, 6)
  assert.equal(briefing.completedCount, 10)
  assert.equal(briefing.decisionCount, 0)
})

test('Reunion shows the outcome of an Away approval without adding to the work counters', () => {
  const resolvedAway = briefingEvents([
    { id: 'request', type: 'approval_requested', timestamp: 110, projectId: 'API', approvalId: 'gate', whileAway: true },
    { id: 'abort', type: 'decision_aborted', status: 'abort', timestamp: 120, projectId: 'API',
      projectLabel: 'Account API', approvalId: 'gate', summary: 'Update contact details', whileAway: true },
  ], 0)
  const briefing = buildReturnBriefing(resolvedAway, [], 100)
  assert.deepEqual([briefing.completedCount, briefing.runningCount, briefing.decisionCount], [0, 0, 0])
  assert.deepEqual(briefing.rows.map(row => [row.status, row.projectLabel, row.summary]), [
    ['resolved', 'Account API', 'Aborted · Update contact details'],
  ])
  assert.match(briefing.synthesis, /1 decision was resolved while you were away/i)

  const withTask = buildReturnBriefing([...resolvedAway, completion('API', 130)], [], 100)
  assert.equal(withTask.completedCount, 1)
  assert.deepEqual(withTask.rows.map(row => row.status), ['completed', 'resolved'])

  const otherSession = briefingEvents([{ id: 'other-approval', type: 'decision_approved', timestamp: 125,
    projectId: 'Client', approvalId: 'gate', whileAway: true }], 0)
  assert.equal(buildReturnBriefing([...resolvedAway, ...otherSession], [], 100).rows.length, 2)
})

test('Attention Shield quietly defers completions and patrol reports until Focus stops', async t => {
  resetDeskSession()
  t.after(async () => { await useDeskStore.getState().stopFocus(); resetDeskSession() })
  await useDeskStore.getState().startFocus({ targetRounds: 1, suppressNonUrgentAlerts: true })
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(0, 'Frontend', 'COMPLETED')] })
  useDeskStore.getState().recordPatrolSummary({ id: 'patrol-1', projectLabel: 'GitHub patrol', summary: 'Two changes' })
  assert.equal(useDeskStore.getState().briefingSince, null)
  assert.deepEqual(useDeskStore.getState().attentionLedger.map(event => event.status),
    ['deferred_by_focus', 'deferred_by_focus'])
  await useDeskStore.getState().stopFocus()
  const { attentionLedger, slots, briefingSince } = useDeskStore.getState()
  assert.notEqual(briefingSince, null)
  assert.equal(buildReturnBriefing(attentionLedger, slots, briefingSince!).completedCount, 2)
})

test('Focus timer completion opens a briefing for a buffered item', async t => {
  resetDeskSession()
  t.mock.method(Date, 'now', () => time)
  let time = 100
  t.after(async () => { await useDeskStore.getState().stopFocus(); resetDeskSession() })
  await useDeskStore.getState().startFocus({ durationSec: 1, targetRounds: 1, suppressNonUrgentAlerts: true })
  time = 500
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(0, 'Tests', 'COMPLETED')] })
  time = 1100
  tickDeskFocus()
  assert.equal(useDeskStore.getState().focus.phase, 'idle')
  assert.equal(useDeskStore.getState().briefingSince, 100)
})

test('away briefing requires new activity and includes the exact ten-minute threshold', t => {
  resetDeskSession()
  let time = 1_000
  t.mock.method(Date, 'now', () => time)
  const { setBriefingAway } = useDeskStore.getState()
  t.after(() => { setBriefingAway(false); resetDeskSession() })
  setBriefingAway(true, time)
  time = 2_000
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(1, 'Papers', 'THINKING')] })
  setBriefingAway(false, 600_999)
  assert.equal(useDeskStore.getState().briefingSince, null)
  time = 602_000
  setBriefingAway(true, time)
  setBriefingAway(false, 1_202_000)
  assert.equal(useDeskStore.getState().briefingSince, null)
  time = 1_203_000
  setBriefingAway(true, time)
  time += 100
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(1, 'Papers', 'COMPLETED')] })
  setBriefingAway(false, 1_803_000)
  assert.equal(useDeskStore.getState().briefingSince, 1_203_000)
})

test('ongoing work that advances while away can trigger a briefing', t => {
  resetDeskSession()
  let time = 1_000
  t.mock.method(Date, 'now', () => time)
  const { setBriefingAway } = useDeskStore.getState()
  t.after(() => { setBriefingAway(false); resetDeskSession() })
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(0, 'Frontend', 'CODING')] })
  setBriefingAway(true, ++time)
  time += 500
  applyDeskEvent({ type: 'slot.updated', slotIndex: 0, patch: { lastLog: 'Started verification' } })
  setBriefingAway(false, 601_001)
  assert.equal(useDeskStore.getState().briefingSince, 1_001)
})

test('manual briefing dismissal acknowledges the badge while keeping unresolved decisions available', t => {
  resetDeskSession()
  t.after(resetDeskSession)
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(2, 'API', 'NEEDS_APPROVAL')] })
  const store = useDeskStore.getState()
  assert.equal(briefingUnreadCount(store.attentionLedger, store.slots, false), 1)
  store.openBriefing()
  assert.equal(useDeskStore.getState().briefingSince, 0)
  store.closeBriefing()
  const latest = useDeskStore.getState()
  assert.equal(briefingUnreadCount(latest.attentionLedger, latest.slots, false), 0)
  assert.equal(buildReturnBriefing(latest.attentionLedger, latest.slots, 0).decisionCount, 1)
})

test('reassigning a live decision updates its CTA without adding a ledger event', t => {
  resetDeskSession()
  t.after(resetDeskSession)
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(2, 'API', 'NEEDS_APPROVAL')] })
  useDeskStore.getState().pinSession('API', 1)
  const { attentionLedger, slots } = useDeskStore.getState()
  assert.equal(attentionLedger.length, 1)
  assert.equal(buildReturnBriefing(attentionLedger, slots, 0).rows[0].slotIndex, 1)
})

test('Focus temporarily changes posture and opens Reunion with the absorbed activity', async t => {
  resetDeskSession()
  useDeskStore.setState({ attentionContract: defaultAttentionContract() })
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  t.after(async () => {
    await useDeskStore.getState().stopFocus()
    await useDeskStore.getState().saveAttentionContract({ posture: 'co_pilot', focusNote: '' })
    resetDeskSession()
  })
  const { startFocus, stopFocus, saveAttentionContract } = useDeskStore.getState()
  await saveAttentionContract({ posture: 'co_pilot', focusNote: '' })
  await startFocus({ targetRounds: 1 })
  assert.equal(useDeskStore.getState().attentionContract.posture, 'deep_work')
  now += 10
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(0, 'Frontend', 'CODING')] })
  applyDeskEvent({ type: 'slots.snapshot', slots: [{ ...slot(0, 'Frontend', 'CODING'), progress: 0.5 }] })
  now += 1
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(0, 'Frontend', 'COMPLETED')] })
  assert.equal(useDeskStore.getState().shieldedCount, 3)
  now += 60_000
  await stopFocus()
  const desk = useDeskStore.getState()
  assert.equal(desk.attentionContract.posture, 'co_pilot')
  assert.equal(desk.briefingSince, 10_000)
  assert.deepEqual(desk.reunionContext, { reason: 'focus', elapsedMs: 60_011 })
})

test('returning from explicit Away opens Reunion immediately only when activity occurred', async t => {
  resetDeskSession()
  useDeskStore.setState({ attentionContract: defaultAttentionContract() })
  let now = 50_000
  t.mock.method(Date, 'now', () => now)
  t.after(async () => {
    await useDeskStore.getState().saveAttentionContract({ posture: 'co_pilot', focusNote: '' })
    resetDeskSession()
  })
  const { saveAttentionContract } = useDeskStore.getState()
  await saveAttentionContract({ posture: 'away' })
  now += 2
  await saveAttentionContract({ posture: 'co_pilot' })
  assert.equal(useDeskStore.getState().briefingSince, null)
  await saveAttentionContract({ posture: 'away' })
  now += 2
  applyDeskEvent({ type: 'slots.snapshot', slots: [slot(1, 'Review', 'NEEDS_APPROVAL')] })
  now += 1_000
  await saveAttentionContract({ posture: 'deep_work' })
  const desk = useDeskStore.getState()
  assert.equal(desk.briefingSince, 50_002)
  assert.equal(desk.shieldedCount, 1)
  assert.deepEqual(desk.reunionContext, { reason: 'away', elapsedMs: 1_002 })
})
