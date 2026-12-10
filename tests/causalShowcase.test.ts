import assert from 'node:assert/strict'
import test from 'node:test'
import { MockDirector } from '../src/core/adapters/mockDirector'
import { applyDeskEvent, connectDeskAdapter, registerDeskCommands, useDeskStore } from '../src/core/deskStore'

test('Showcase v2 invalidates a completed v1 step and only the simulated Orange Key rolls it back', async t => {
  const director = new MockDirector()
  t.after(connectDeskAdapter(director))
  const desk = useDeskStore.getState
  const slot = desk().slots.find(item => item.name === 'Sample Tickets API')!
  const original = desk().causalDesk.steps[0]
  assert.equal(original.contractVersion, 1)
  assert.equal(original.status, 'valid')
  await desk().amendIntentContract(slot.slotIndex, { summary: 'Do not change deduplication',
    forbiddenPaths: ['src/services/tickets.ts'] }, slot.id)
  assert.equal(desk().causalDesk.steps[0].status, 'intent_invalidated')
  assert.equal(desk().causalDesk.steps[0].invalidatedByContractVersion, 2)
  const gate = await desk().requestCausalRollback(original.stepId)
  assert.equal(gate.decisionCard.headline, 'Roll back invalidated step?')
  assert.equal(desk().logicalSessions.find(item => item.id === slot.id)?.pendingApproval?.deskOnly, true)
  desk().approve(gate.approvalId)
  assert.equal(desk().causalDesk.steps[0].status, 'intent_invalidated')
  const other = desk().slots.find(item => item.name === 'Refactor')!
  applyDeskEvent({ type: 'slot.updated', slotIndex: other.slotIndex, sessionId: other.id, patch: {
    status: 'NEEDS_APPROVAL', pendingApproval: { id: 'unrelated-approval', command: 'npm test', summary: 'Review tests' },
  } })
  let unrelatedApproved = false
  t.after(registerDeskCommands({ approve: id => {
    if (id !== 'unrelated-approval') return false
    unrelatedApproved = true
    return true
  } }))
  useDeskStore.setState({ reviewingRollbackApprovalId: gate.approvalId })
  desk().setActiveSlot(desk().slots.find(item => item.pendingApproval?.id === 'unrelated-approval')!.slotIndex)
  desk().triggerDeskApproval('unrelated-approval')
  assert.equal(unrelatedApproved, false)
  assert.equal(desk().armDeskApproval(gate.approvalId), true)
  desk().triggerDeskApproval(gate.approvalId)
  assert.equal(desk().causalDesk.steps[0].status, 'rolled_back')
  assert.equal(desk().logicalSessions.find(item => item.id === slot.id)?.pendingApproval, undefined)
})
