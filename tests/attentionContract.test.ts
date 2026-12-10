import assert from 'node:assert/strict'
import test from 'node:test'
import {
  coupleAttentionContractToFocus, defaultAttentionContract, evaluateAttentionBreakthrough,
  updateAttentionContract,
} from '../src/core/attention/attentionContract'
import { canSurfaceApproval, holdsAttention } from '../src/core/attention/attentionStatus'
import { evaluateDecisionCard } from '../src/core/attention/decisionEngine'
import { buildReturnBriefing, recordSlotAttention } from '../src/core/attention/returnBriefing'
import { idleFocus, reduceFocus } from '../src/core/focusState'
import type { AgentSlot } from '../src/core/types'

const now = 900_000
const idle = idleFocus()
const base = defaultAttentionContract(now)
const deep = updateAttentionContract(base, { posture: 'deep_work' }, now)
const away = updateAttentionContract(base, { posture: 'away' }, now)
const request = { id: 'approve', command: 'Edit src/account.ts', summary: 'Update contact details' }
const aligned = evaluateDecisionCard(request, { summary: 'Update accounts', allowedPaths: ['src/**'] }, { timestamp: now })
const coding: AgentSlot = {
  id: 'api', name: 'Account API', provider: 'Local', slotIndex: 0, status: 'CODING',
  taskLabel: 'Update accounts', progress: 0.2, lastLog: 'Processing',
}
const pending: AgentSlot = { ...coding, status: 'NEEDS_APPROVAL', pendingApproval: { ...request, decisionCard: aligned } }

test('Deep Work breakthroughs are limited to risk, scope conflict, or an approval with a critical deadline', () => {
  for (const card of [
    { ...aligned, intentStatus: 'high_risk' as const },
    { ...aligned, intentStatus: 'scope_conflict' as const },
    { ...aligned, expiresAt: now + 60_000 },
    { ...aligned, timestamp: now - 300_000 },
  ]) assert.equal(evaluateAttentionBreakthrough(deep, card, idle, now), true)
  assert.equal(evaluateAttentionBreakthrough(deep, aligned, idle, now), false)
  assert.equal(evaluateAttentionBreakthrough(deep, { ...aligned, intentStatus: 'uncertain', expiresAt: now + 60_001 }, idle, now), false)
  assert.equal(evaluateAttentionBreakthrough(deep, undefined, idle, now), false)
})

test('Co-Pilot surfaces explicit requests and Away keeps every desktop request in the ledger', () => {
  for (const intentStatus of ['aligned', 'uncertain', 'scope_conflict', 'high_risk'] as const) {
    assert.equal(evaluateAttentionBreakthrough(base, { ...aligned, intentStatus }, idle, now), true)
    assert.equal(evaluateAttentionBreakthrough(away, { ...aligned, intentStatus }, idle, now), false)
  }
  assert.equal(evaluateAttentionBreakthrough(base, undefined, idle, now), false)
})

test('Co-Pilot surfaces aligned approvals while keeping HOLD for blocking approvals', () => {
  assert.equal(canSurfaceApproval(pending, idle, now, base), true)
  assert.equal(holdsAttention(pending, idle, now, base), false)
  const deskOnly = { ...pending, pendingApproval: { ...pending.pendingApproval!, deskOnly: true } }
  assert.equal(holdsAttention(deskOnly, idle, now, base), true)
  assert.equal(holdsAttention(deskOnly, idle, now, away), false)
})

test('Deep Work records progress, aligned approval, and completion once with distinct briefing statuses', () => {
  const progress = { ...coding, progress: 0.4, lastLog: 'Tests running' }
  const completed = { ...coding, id: 'reports', name: 'Reports', status: 'COMPLETED' as const }
  const start = recordSlotAttention([], [coding], [progress], idle, null, now + 1, deep)
  const duplicate = recordSlotAttention(start, [progress], [progress], idle, null, now + 2, deep)
  assert.equal(duplicate, start)
  const ledger = recordSlotAttention(duplicate, [progress], [pending, completed], idle, null, now + 3, deep)
  assert.deepEqual(ledger.map(event => [event.status, event.deferredStatus]), [
    ['deferred_by_focus', 'running'], ['deferred_by_focus', 'needs_decision'], ['deferred_by_focus', 'completed'],
  ])
  const reunion = buildReturnBriefing(ledger, [pending], now)
  assert.equal(reunion.completedCount, 1)
  assert.equal(reunion.decisionCount, 1)
  assert.equal(buildReturnBriefing(start, [], now).completedCount, 0)
})

test('starting Focus captures the prior posture and completion or stopping restores it', () => {
  const focus = reduceFocus(idle, { type: 'start', options: { durationSec: 60, targetRounds: 1 } }, now + 1)
  const active = coupleAttentionContractToFocus(away, idle, focus, now + 1)
  assert.equal(active.posture, 'deep_work')
  assert.equal(active.previousPostureBeforeFocus, 'away')
  assert.equal(active.postureEnteredAt, now + 1)
  for (const done of [reduceFocus(focus, { type: 'tick' }, now + 60_001), reduceFocus(focus, { type: 'stop' }, now + 12)]) {
    const restored = coupleAttentionContractToFocus(active, focus, done, now + 60_001)
    assert.equal(restored.posture, 'away')
    assert.equal(restored.previousPostureBeforeFocus, undefined)
  }
  const manual = updateAttentionContract(base, { autoDeepWorkOnFocus: false }, now)
  assert.equal(coupleAttentionContractToFocus(manual, idle, focus, now + 1), manual)
})

test('the focus note is optional and is preserved across posture changes', () => {
  assert.equal(base.focusNote, '')
  assert.equal(deep.focusNote, '')
  const noted = updateAttentionContract(base, { focusNote: '  Write the paper  ' }, now + 1)
  const moved = updateAttentionContract(noted, { posture: 'away' }, now + 2)
  assert.equal(moved.focusNote, 'Write the paper')
  assert.equal(moved.postureEnteredAt, now + 2)
})
