import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer, type WebSocket as Peer } from 'ws'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { BridgeAdapter } from '../src/core/adapters/bridgeAdapter'
import type { AgentSlot, DeskEvent, SlotIndex } from '../src/core/types'

async function until(check: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('Timed out waiting for Bridge transport.')
}

test('accepts the Bridge session inventory and correlates Adjust and versioned contract replies', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  let peer!: Peer
  const frames: Record<string, unknown>[] = []
  server.on('connection', socket => {
    peer = socket
    socket.on('message', data => frames.push(JSON.parse(data.toString())))
  })
  const events: DeskEvent[] = []
  const adapter = new BridgeAdapter('ws://127.0.0.1:' + (server.address() as AddressInfo).port, {
    event: event => events.push(event), leases: () => {}, focus: () => {}, report: () => {},
  })
  t.after(async () => {
    adapter.disconnect()
    server.clients.forEach(socket => socket.terminate())
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  adapter.connect()
  await until(() => peer !== undefined)
  const makeSlot = (slotIndex: SlotIndex, id = 'slot-' + slotIndex): AgentSlot => ({
    id, slotIndex, provider: 'Local', name: 'Slot ' + slotIndex, status: 'IDLE', taskLabel: 'Standby',
    progress: 0, lastLog: '',
  })
  function send(frame: object) { peer.send(JSON.stringify(frame)) }
  const slots = ([0, 1, 2, 3] as const).map(index => makeSlot(index))
  const legacy = { ...slots[0], status: 'NEEDS_APPROVAL', pendingApproval: {
    id: 'legacy', command: 'Run opaque script', summary: 'Review script',
    decisionCard: { id: 'legacy', provider: 'Local', projectLabel: 'Legacy', headline: 'Allow this action?',
      rationale: 'Review script', impact: '1 tool action', evidence: 'No tests run yet', intentReason: 'No known conflict',
      recommendation: 'Approve', rawCommand: 'Run opaque script', timestamp: 500, intentStatus: 'aligned', recommendedAction: 'approve' },
  } }
  send({ type: 'snapshot', slots: [legacy, ...slots.slice(1)], logs: [], pausedSlotIds: [] })
  await until(() => events.some(event => event.type === 'slots.snapshot'))
  const firstSnapshot = events.find(event => event.type === 'slots.snapshot')
  assert.equal(firstSnapshot?.slots[0].pendingApproval?.decisionCard, undefined)
  assert.equal(firstSnapshot?.slots[0].pendingApproval?.requestedAt, 500)
  send({ type: 'snapshot', slots, logs: [], pausedSlotIds: [], attentionAvailable: true })
  await until(() => frames.some(frame => frame.type === 'attention.subscribe'))
  const queued = { ...makeSlot(0, 'queued:test'), status: 'NEEDS_APPROVAL',
    pendingApproval: { id: 'queued-review', command: 'inspect task', summary: 'Check scope' } }
  send({ type: 'attention_sessions', logicalSessions: [...slots, queued] })
  await until(() => events.some(event => event.type === 'slots.snapshot' && event.slots.length === 5))

  const result = adapter.adjustDecision('queued-review', 'Keep the edit local.', { sessionId: queued.id, actor: 'desk' })
  await until(() => frames.some(frame => frame.type === 'abort'))
  const abort = frames.find(frame => frame.type === 'abort')!
  assert.deepEqual(abort, { type: 'abort', id: abort.id, slotId: queued.id, approvalId: 'queued-review',
    guidance: 'Keep the edit local.', actor: 'desk' })
  send({ type: 'control.response', id: abort.id, status: 200, body: { status: 'returned_to_requester' } })
  assert.deepEqual(await result, { status: 'forwarded', dispatchedToThread: false })
  assert.equal((await adapter.abort(queued.id, { approvalId: 'stale-review' })).status, 'stale')
  assert.equal(frames.filter(frame => frame.type === 'abort').length, 1)

  const saving = adapter.putAttentionContract('bridge:' + queued.id, { summary: 'Local only' })
  await until(() => frames.some(frame => frame.type === 'workbench.request'))
  const put = frames.find(frame => frame.type === 'workbench.request')!
  assert.equal(put.path, '/api/attention/contracts/bridge%3Aqueued%3Atest')
  const contract = {
    id: 'contract', sessionKey: 'bridge:' + queued.id, version: 2, summary: 'Local only', allowedPaths: [], forbiddenPaths: [],
    allowSchemaChange: false, allowExternalSend: false, allowGitPush: false, createdAt: 1, updatedAt: 2,
    history: [1, 2].map(version => ({ version, summary: 'Local only', changedFields: ['summary'], updatedAt: version })),
  }
  send({ type: 'workbench.response', id: put.id, status: 200, body: { contract, reevaluated: [] } })
  assert.equal((await saving).contract.version, 2)
  send({ type: 'attention_contract', contract, reevaluated: [] })
  await until(() => events.some(event => event.type === 'attention.contract' && event.contract.version === 2))

  const reading = adapter.getAttentionLedger({ since: 10, cursor: 20, limit: 1000 })
  await until(() => frames.some(frame => frame.method === 'GET'))
  const get = frames.find(frame => frame.method === 'GET')!
  assert.equal(get.path, '/api/attention/ledger?since=10&cursor=20&limit=1000')
  const event = { id: 'test-ledger', type: 'task_completed', timestamp: 25, cursor: 21 }
  send({ type: 'workbench.response', id: get.id, status: 200, body: { events: [event], nextCursor: 21 } })
  assert.deepEqual(await reading, { events: [event], nextCursor: 21 })
  send({ type: 'attention_ledger', event })
  await until(() => events.some(frame => frame.type === 'attention.ledger' && frame.event.id === event.id))

  // Exiting an index-only hook may refresh the legacy snapshot without handshake metadata.
  const previousCount = events.filter(frame => frame.type === 'slots.snapshot').length
  send({ type: 'snapshot', slots, logs: [], pausedSlotIds: [] })
  await until(() => events.filter(frame => frame.type === 'slots.snapshot').length > previousCount)
  assert.ok(events.findLast(frame => frame.type === 'slots.snapshot')?.slots.some(slot => slot.id === queued.id))
  const writing = adapter.appendAttentionLedger({ type: 'task_completed', timestamp: 26 })
  await until(() => frames.some(frame => frame.method === 'POST'))
  const post = frames.find(frame => frame.method === 'POST')!
  send({ type: 'workbench.response', id: post.id, status: 200, body: { event } })
  assert.equal((await writing).id, event.id)
})

test('the mounted Bridge adapter forwards guidance to an off-desk hook and reads the durable receipt', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-attention-adapter-'))
  const bridge = await startBridge({ port: 0, dataDir })
  const events: DeskEvent[] = []
  const adapter = new BridgeAdapter('ws://127.0.0.1:' + bridge.port + '/ws', {
    event: event => events.push(event), focus: () => {}, leases: () => {}, report: () => {},
  })
  t.after(async () => {
    adapter.disconnect()
    await bridge.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  adapter.connect()
  await until(() => events.some(event => event.type === 'slots.snapshot' && event.slots.length === 0))

  const post = (path: string, body: object) => fetch('http://127.0.0.1:' + bridge.port + '/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  for (let index = 0; index < 5; index++) {
    const response = await post('event', { id: 'local-' + index, provider: 'Hook', status: 'CODING' })
    assert.equal(response.status, index < 4 ? 200 : 202)
  }
  const sessionId = 'local-4'
  await adapter.putAttentionContract('bridge:' + sessionId, { summary: 'Keep the change local.', allowedPaths: ['src/**'] })
  const waiting = post('approval/request', { id: sessionId, provider: 'Hook', command: 'Edit src/view.ts',
    summary: 'Patch the view', action: 'edit', paths: ['src/view.ts'] })
  const pending = () => events.findLast(event => event.type === 'slots.snapshot')?.slots.find(slot => slot.id === sessionId)?.pendingApproval
  await until(() => Boolean(pending()))
  const approvalId = pending()!.id
  const { reevaluated } = await adapter.putAttentionContract('bridge:' + sessionId, {
    summary: 'Protect the view module.', forbiddenPaths: ['src/view.ts'],
  })
  assert.equal(reevaluated[0].intentStatus, 'scope_conflict')
  const guidance = 'Use the current view API.'
  assert.equal((await adapter.adjustDecision(approvalId, guidance, { sessionId })).status, 'forwarded')
  assert.deepEqual(await (await waiting).json(), { decision: 'abort', approvalId, guidance })
  const { events: ledger } = await adapter.getAttentionLedger({ cursor: 0, limit: 100 })
  const decision = ledger.find(event => event.approvalId === approvalId && event.type === 'decision_adjusted')
  assert.equal(decision?.guidance, guidance)
  assert.equal(decision?.contractVersion, 2)
})
