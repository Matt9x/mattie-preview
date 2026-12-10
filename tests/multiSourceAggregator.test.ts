import assert from 'node:assert/strict'
import test from 'node:test'
import { MultiSourceAggregator, type SourceAdapterFactory, type SourceAdapterSink } from '../src/core/adapters/multiSourceAggregator'
import { mountDataSource } from '../src/core/adapters/registry'
import { applyDeskEvent, emptySlot, resetDeskSession, useDeskStore } from '../src/core/deskStore'
import type { AgentSlot, DeskEvent, LiveSource, SlotIndex } from '../src/core/types'

function session(slotIndex: SlotIndex, id: string, status: AgentSlot['status'] = 'CODING'): AgentSlot {
  return { ...emptySlot(slotIndex), id, name: id, provider: 'Codex', status,
    ...(status === 'NEEDS_APPROVAL' && { pendingApproval: { id: 'same-approval', command: 'apply', summary: 'Review patch?' } }),
  }
}

function fixture() {
  resetDeskSession()
  const sinks = new Map<LiveSource, SourceAdapterSink>()
  const calls: unknown[][] = []
  const factory: SourceAdapterFactory = (source, _settings, sink) => {
    sinks.set(source, sink)
    return {
      connect() { calls.push([source, 'connect']); sink.report('connected') },
      disconnect() { calls.push([source, 'disconnect']) },
      approve(id, session) { calls.push([source, 'approve', id, session]) },
      pause(id) { calls.push([source, 'pause', id]) },
      abort(id, options) { calls.push([source, 'abort', id, options]) },
      adjustDecision(id, guidance, target) { calls.push([source, 'adjust', id, guidance, target?.sessionId]) },
    }
  }
  const coordinator = new MultiSourceAggregator(factory, {
    event: applyDeskEvent,
    focus: () => {},
    leases: () => {},
    report: () => {},
  })
  coordinator.connect()
  const settings = { bridgeUrl: 'ws://localhost:4181/ws', t3Url: 'ws://localhost:3773', t3Token: '' }
  const configure = (bridge: boolean, t3: boolean) => coordinator.configure({ bridge, t3 }, settings)
  const event = (source: LiveSource, change: DeskEvent) => sinks.get(source)!.event(change)
  return { coordinator, configure, event, calls, sinks, slots: () => useDeskStore.getState().slots }
}

test('parallel sources retain unique physical and command identities when upstream IDs collide', () => {
  const { configure, event, coordinator, calls, slots } = fixture()
  configure(true, true)
  event('bridge', { type: 'slots.snapshot', slots: [session(0, 'shared', 'NEEDS_APPROVAL'), session(1, 'bridge-other')] })
  event('t3', { type: 'slots.snapshot', slots: [session(0, 'shared', 'NEEDS_APPROVAL'), session(1, 't3-other')] })
  const pending = slots().filter(slot => slot.pendingApproval)
  assert.equal(new Set(slots().map(slot => slot.slotIndex)).size, 4)
  assert.equal(new Set(slots().map(slot => slot.id)).size, 4)
  assert.equal(new Set(pending.map(slot => slot.pendingApproval?.id)).size, 2)
  const bridge = pending.find(slot => slot.source === 'bridge')!
  const t3 = pending.find(slot => slot.source === 't3')!
  assert.equal(bridge.upstreamApprovalId, 'same-approval')
  assert.equal(t3.upstreamApprovalId, 'same-approval')
  assert.equal(bridge.sourceLabel, 'Bridge · Codex')
  assert.equal(t3.sourceLabel, 'T3 · Codex')
  coordinator.approve(bridge.pendingApproval!.id)
  coordinator.adjustDecision(t3.pendingApproval!.id, 'Keep the current schema.')
  coordinator.pause(bridge.id)
  coordinator.approve(t3.pendingApproval!.id)
  assert.deepEqual(calls.slice(2), [
    ['bridge', 'approve', 'same-approval', 'shared'], ['t3', 'adjust', 'same-approval', 'Keep the current schema.', 'shared'],
    ['bridge', 'pause', 'shared'], ['t3', 'approve', 'same-approval', 'shared'],
  ])
})

test('a newly gated session takes an occupied nonurgent slot without moving retained owners', () => {
  const { configure, event, slots } = fixture()
  configure(true, true)
  event('bridge', { type: 'slots.snapshot', slots: [
    session(0, 'b-one'), session(1, 'b-two'), session(2, 'b-three'), session(3, 'b-four', 'COMPLETED'),
  ] })
  const before = slots().find(slot => slot.name === 'b-one')!
  const decision = session(0, 'decision', 'NEEDS_APPROVAL')
  decision.pendingApproval!.command = 'Delete files'
  event('t3', { type: 'slots.snapshot', slots: [decision] })
  assert.equal(slots().find(slot => slot.name === 'b-one')?.slotIndex, before.slotIndex)
  assert.equal(slots().find(slot => slot.name === 'decision')?.slotIndex, 3)
  assert.ok(!slots().some(slot => slot.name === 'b-four'))
})

test('disabling one source preserves the other socket and ignores stale source events and actions', () => {
  const { configure, event, coordinator, calls, slots } = fixture()
  configure(true, true)
  event('bridge', { type: 'slots.snapshot', slots: [session(0, 'shared', 'NEEDS_APPROVAL')] })
  event('t3', { type: 'slots.snapshot', slots: [session(0, 'shared', 'NEEDS_APPROVAL')] })
  const bridge = slots().find(slot => slot.source === 'bridge')!
  const t3 = slots().find(slot => slot.source === 't3')!
  configure(false, true)
  event('bridge', { type: 'slots.snapshot', slots: [session(0, 'stale', 'NEEDS_APPROVAL')] })
  coordinator.approve(bridge.pendingApproval!.id)
  coordinator.approve(t3.pendingApproval!.id)
  assert.deepEqual(calls, [
    ['bridge', 'connect'], ['t3', 'connect'], ['bridge', 'disconnect'], ['t3', 'approve', 'same-approval', 'shared'],
  ])
  assert.deepEqual(slots().filter(slot => slot.source).map(slot => slot.source), ['t3'])
  assert.equal(slots().find(slot => slot.source === 't3')?.slotIndex, t3.slotIndex)
})

test('all 20 logical sessions survive projection and an off-desk approval routes to its exact source', () => {
  const { configure, event, coordinator, calls, slots } = fixture()
  configure(true, true)
  for (const source of ['bridge', 't3'] as const) event(source, { type: 'slots.snapshot', slots:
    Array.from({ length: 10 }, (_, index) => session(index % 4 as SlotIndex, 'thread-' + index, 'NEEDS_APPROVAL')),
  })
  const sessions = useDeskStore.getState().logicalSessions
  assert.equal(sessions.length, 20)
  assert.equal(new Set(sessions.map(slot => slot.pendingApproval?.id)).size, 20)
  assert.equal(slots().length, 4)
  const overflow = sessions.find(slot => slot.source === 't3' && slot.physicalSlotIndex === undefined)!
  coordinator.adjustDecision(overflow.pendingApproval!.id, 'Constrain the change to src.')
  assert.deepEqual(calls.at(-1), ['t3', 'adjust', 'same-approval', 'Constrain the change to src.', overflow.upstreamSlotId])
  useDeskStore.getState().pinSession(overflow.id, 2)
  assert.equal(slots()[2].id, overflow.id)
  assert.equal(useDeskStore.getState().logicalSessions.length, 20)
})

test('Showcase mount, demo and reconnect settings never construct an external connection', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  let opened = 0
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: class { constructor() { opened++ } } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'WebSocket', previous)
    else Reflect.deleteProperty(globalThis, 'WebSocket')
  })
  const stop = mountDataSource(false)
  t.after(stop)
  useDeskStore.getState().runDemo()
  useDeskStore.getState().reconnect({ bridgeUrl: 'ws://localhost:1000/ws', t3Url: 'ws://localhost:2000/ws' })
  assert.equal(useDeskStore.getState().dataSource, 'mock')
  assert.equal(opened, 0)
})
