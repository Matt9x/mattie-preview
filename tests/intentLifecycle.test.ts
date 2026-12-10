import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateDecisionCard } from '../src/core/attention/decisionEngine'
import { applyDeskEvent, connectDeskAdapter, emptySlot, hydrateAttention, resetDeskSession, useDeskStore } from '../src/core/deskStore'
import { readAttentionOutbox } from '../src/core/attention/attentionLedger'
import { buildReturnBriefing } from '../src/core/attention/returnBriefing'

test('opaque and evidence-missing approvals never silently align with an active contract', () => {
  for (const command of ['Apply Git patch', 'node -e "eval(script)" | tee log.txt', 'Run tool']) {
    const card = evaluateDecisionCard({ id: 'test', command, summary: 'Approval needed' },
      { summary: 'Edit application files', allowedPaths: ['src/**'] })
    assert.equal(card.intentStatus, 'uncertain', command)
    assert.ok(['inspect', 'adjust'].includes(card.recommendedAction))
  }
})

test('amending a live contract increments version and immediately reassesses the original approval', async t => {
  resetDeskSession()
  t.after(resetDeskSession)
  applyDeskEvent({ type: 'slots.snapshot', slots: [{
    ...emptySlot(0), id: 'lifecycle', name: 'Review', status: 'NEEDS_APPROVAL',
    pendingApproval: { id: 'review', command: 'Edit src/guard.ts', summary: 'Apply guard' },
  }] })
  await useDeskStore.getState().amendIntentContract(0, { summary: 'Guard work', allowedPaths: ['src/**'] })
  const first = useDeskStore.getState().slots[0]
  assert.equal(first.intentContract?.version, 1)
  assert.equal(first.pendingApproval?.decisionCard?.intentStatus, 'aligned')
  await useDeskStore.getState().amendIntentContract(0, { summary: 'Guard work', forbiddenPaths: ['src/guard.ts'] })
  const changed = useDeskStore.getState().slots[0]
  assert.equal(changed.intentContract?.version, 2)
  assert.equal(changed.pendingApproval?.decisionCard?.reevaluatedFromVersion, 1)
  assert.equal(changed.pendingApproval?.decisionCard?.intentStatus, 'scope_conflict')
  assert.equal(first.intentContract?.history.length, 1)
  assert.deepEqual(changed.intentContract?.history[1].changedFields, ['forbiddenPaths'])
})

test('a T3 adjustment while Bridge is offline is recovered by the next Bridge connection', async t => {
  const contents = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => contents.get(key) ?? null,
    setItem: (key: string, value: string) => contents.set(key, value),
    removeItem: (key: string) => contents.delete(key),
  } })
  const original = useDeskStore.getState()
  t.after(() => {
    useDeskStore.setState(original)
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  useDeskStore.setState({ dataSource: 't3' })
  const noControl = { connect() {}, disconnect() {}, approve() {}, pause() {}, abort() {} }
  const close = connectDeskAdapter({
    ...noControl, async adjustDecision() { return { status: 'dispatched', dispatchedToThread: true } },
  })
  applyDeskEvent({ type: 'slots.snapshot', slots: [{
    ...emptySlot(0), id: 't3-late-sync', source: 't3', status: 'NEEDS_APPROVAL', name: 'Refactor',
    pendingApproval: { id: 'exact-t3-gate', command: 'Edit src/routes.ts', summary: 'Review routing patch.' },
  }] })
  await useDeskStore.getState().adjustApproval('exact-t3-gate', 'Keep the existing routes.')
  const queued = readAttentionOutbox().find(item => item.event.type === 'decision_adjusted')?.event
  assert.equal(queued?.approvalId, 'exact-t3-gate')
  assert.equal(queued?.guidance, 'Keep the existing routes.')
  assert.equal(queued?.dispatchedToThread, true)
  close()

  const writes: string[] = []
  useDeskStore.setState({
    dataSource: 'bridge',
    sourceConnections: { ...original.sourceConnections, bridge: { status: 'connected', error: null } },
  })
  const stop = connectDeskAdapter({
    ...noControl,
    async appendAttentionLedger(event) { writes.push(event.type); return event },
    async getAttentionLedger() {
      return { events: [{ id: 'persisted-task', timestamp: 123, type: 'task_completed', sessionKey: 'bridge:finished',
        projectLabel: 'Completed while the desktop was closed', provider: 'CLI', summary: 'Tests delivered' }] }
    },
  })
  t.after(stop)
  await hydrateAttention()
  assert.ok(writes.includes('decision_adjusted'))
  assert.equal(readAttentionOutbox().length, 0)
  const state = useDeskStore.getState()
  assert.equal(buildReturnBriefing(state.attentionLedger, state.logicalSessions, 0).rows[0].summary, 'Tests delivered')
})
