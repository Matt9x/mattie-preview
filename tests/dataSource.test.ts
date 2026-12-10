import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { once } from 'node:events'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { mountDataSource } from '../src/core/adapters/registry'
import { emptySlot, useDeskStore } from '../src/core/deskStore'

function replaceGlobal(t: TestContext, name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await wait(10)
  }
  assert.fail('Timed out waiting for the desk state to update')
}

test('source switches replace transport ownership, snapshots, and approval targets', async t => {
  const server = await startBridge({ port: 0 })
  t.after(() => server.close())
  const url = 'ws://127.0.0.1:' + server.port + '/ws'
  let preferences = JSON.stringify({ dataSource: 'bridge', bridgeUrl: url, compactMode: true })
  replaceGlobal(t, 'localStorage', {
    getItem: () => preferences, setItem: (_: string, value: string) => { preferences = value },
  })
  replaceGlobal(t, 'WebSocket', WebSocket)

  const state = useDeskStore.getState
  const first = mountDataSource(true)
  await until(() => state().connectionStatus === 'connected')
  assert.equal(state().dataSource, 'bridge')
  assert.equal(state().compactMode, true)
  const stop = mountDataSource(false)
  t.after(stop)
  first() // A stale cleanup cannot close the new connection.
  assert.equal(state().dataSource, 'mock')
  assert.equal(state().connectionStatus, 'connected')
  assert.equal(state().compactMode, false)
  state().runDemo()
  assert.equal(state().demoRunning, true)

  const post = (path: string, body: object) => fetch('http://127.0.0.1:' + server.port + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(response => { assert.equal(response.status, 200); return response.json() })
  const agent = { slotIndex: 0, id: 'slot-0', provider: 'CLI', name: 'Live', command: 'migrate', summary: 'Apply 004?', timeoutMs: 5000 }
  const firstDecision = post('/api/approval/request', agent)
  state().setDataSource('bridge')
  await until(() => Boolean(state().slots[0].pendingApproval))
  const firstId = state().slots[0].pendingApproval!.id
  assert.equal(state().demoRunning, false)
  assert.equal(state().slots[0].name, 'Live') // Same slot ID as the retired mock agent.
  assert.deepEqual(state().logs.map(entry => entry.message), ['Apply 004?'])
  state().approve(firstId)
  assert.equal((await firstDecision).decision, 'approve')
  const secondDecision = post('/api/approval/request', agent)
  await until(() => Boolean(state().slots[0].pendingApproval && state().slots[0].pendingApproval?.id !== firstId))
  const secondId = state().slots[0].pendingApproval!.id
  state().approve(firstId)
  state().abort('slot-0')
  assert.deepEqual(await secondDecision, { decision: 'abort', approvalId: secondId })

  state().setDataSource('mock')
  await post('/api/event', { slotIndex: 0, status: 'CODING', log: 'Only visible to bridge subscribers.' })
  assert.equal(state().slots[0].name, 'Refactor')
  assert.equal(state().logs.length, 0)
  state().setDataSource('bridge')
  await until(() => state().slots[0].status === 'CODING')
  assert.equal(state().logs.at(-1)?.message, 'Only visible to bridge subscribers.')
  state().pause('slot-0')
  await until(() => state().pausedSlotIds.includes('slot-0'))
  state().reconnect({ t3Url: 'ws://localhost:3773/ws?ticket=redact', t3Token: 'private-token' })
  await until(() => state().connectionStatus === 'connected')
  assert.deepEqual(state().pausedSlotIds, ['slot-0'])
  assert.ok(!preferences.includes('redact') && !preferences.includes('private-token'))
  stop()
  assert.equal(state().t3Token, '')
  assert.equal(state().connectionStatus, 'idle')
})

test('bridge frames require valid timestamps and a fresh snapshot before control', async t => {
  replaceGlobal(t, 'WebSocket', WebSocket)
  replaceGlobal(t, 'localStorage', { getItem: () => null, setItem: () => {} })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const stop = mountDataSource(false)
  t.after(stop)
  const state = useDeskStore.getState
  state().reconnect({ bridgeUrl: 'ws://127.0.0.1:' + address.port })
  const connected = once(server, 'connection')
  state().setDataSource('bridge')
  const [peer] = await connected
  const slots = ([0, 1, 2, 3] as const).map(emptySlot)
  peer.send(JSON.stringify({ type: 'snapshot', slots, logs: [], pausedSlotIds: [] }))
  await until(() => state().connectionStatus === 'connected')
  for (const [id, time] of [['invalid', 1e300], ['valid', 1730000000000]]) {
    peer.send(JSON.stringify({ type: 'slot', slot: slots[0], paused: false,
      entry: { id, message: 'Fixture', slotIndex: 0, time } }))
  }
  await until(() => state().logs.at(-1)?.id === 'valid')
  assert.deepEqual(state().logs.map(entry => entry.id), ['valid'])

  const approval = { id: 'before-drop', command: 'migrate', summary: 'Apply changes?' }
  const pending = { ...slots[0], status: 'NEEDS_APPROVAL', pendingApproval: approval }
  peer.send(JSON.stringify({ type: 'slot', slot: pending, paused: false }))
  await until(() => state().slots[0].pendingApproval?.id === 'before-drop')
  const reconnected = once(server, 'connection')
  peer.terminate()
  const [next] = await reconnected
  const pong = once(next, 'pong')
  next.ping()
  await pong
  const firstCommand = once(next, 'message')
  state().approve('before-drop')
  state().abort('slot-0')
  state().pause('slot-0')
  assert.match(state().connectionError ?? '', /waiting for its slot snapshot/)
  next.send(JSON.stringify({ type: 'snapshot', slots: [
    { ...pending, pendingApproval: { ...approval, id: 'after-sync' } }, ...slots.slice(1),
  ], logs: [], pausedSlotIds: [] }))
  await until(() => state().slots[0].pendingApproval?.id === 'after-sync')
  state().approve('before-drop')
  state().approve('after-sync')
  const [frame] = await firstCommand
  assert.deepEqual(JSON.parse(frame.toString()), { type: 'approve', approvalId: 'after-sync', slotId: 'slot-0' })
})

test('bridge lease metadata follows the synchronized connection and resets on disconnect or source change', { timeout: 10_000 }, async t => {
  replaceGlobal(t, 'WebSocket', WebSocket)
  replaceGlobal(t, 'localStorage', { getItem: () => null, setItem: () => {} })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => { for (const peer of server.clients) peer.terminate(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const stop = mountDataSource(false)
  t.after(stop)
  const state = useDeskStore.getState
  const metadata = () => ({ queuedCount: state().queuedCount, activeProviders: state().activeProviders })
  const empty = { queuedCount: 0, activeProviders: [] }
  const slots = ([0, 1, 2, 3] as const).map(emptySlot)
  const legacySnapshot = { type: 'snapshot', slots, logs: [], pausedSlotIds: [] }
  const initial = { queuedCount: 2, activeProviders: ['Claude Code', 'Codex'] }
  const live = { queuedCount: 1, activeProviders: ['Codex'] }
  async function flush(peer: WebSocket) {
    // A pong confirms the peer has received every earlier frame, including rejected frames.
    const pong = once(peer, 'pong')
    peer.ping()
    await pong
  }
  state().reconnect({ bridgeUrl: 'ws://127.0.0.1:' + address.port })
  const connected = once(server, 'connection')
  state().setDataSource('bridge')
  const [peer] = await connected
  peer.send(JSON.stringify({ type: 'leases', ...live }))
  await flush(peer)
  assert.deepEqual(metadata(), empty)
  peer.send(JSON.stringify({ ...legacySnapshot, ...initial }))
  await until(() => state().connectionStatus === 'connected')
  assert.deepEqual(metadata(), initial)
  peer.send(JSON.stringify({ type: 'leases', ...live }))
  await flush(peer)
  assert.deepEqual(metadata(), live)
  for (const invalid of [
    { queuedCount: -1, activeProviders: [] }, { queuedCount: 1.5, activeProviders: [] },
    { queuedCount: 0, activeProviders: 'Codex' }, { queuedCount: 0, activeProviders: [3] },
    { queuedCount: 0, activeProviders: ['   '] },
    { queuedCount: 5 }, { activeProviders: [] },
  ]) {
    peer.send(JSON.stringify({ type: 'leases', ...invalid }))
    peer.send(JSON.stringify({ ...legacySnapshot, ...invalid }))
  }
  peer.send(JSON.stringify({ ...legacySnapshot, slots: [slots[0]], ...initial }))
  await flush(peer)
  assert.deepEqual(metadata(), live)

  const reconnected = once(server, 'connection')
  peer.terminate()
  await until(() => state().connectionStatus === 'reconnecting')
  assert.deepEqual(metadata(), empty)
  const [next] = await reconnected
  next.send(JSON.stringify({ ...legacySnapshot, queuedCount: 3 }))
  next.send(JSON.stringify({ type: 'leases', ...initial }))
  await flush(next)
  assert.equal(state().connectionStatus, 'reconnecting')
  assert.deepEqual(metadata(), empty)
  next.send(JSON.stringify(legacySnapshot))
  await until(() => state().connectionStatus === 'connected')
  assert.deepEqual(metadata(), empty)
  next.send(JSON.stringify({ type: 'leases', ...live }))
  await flush(next)
  assert.deepEqual(metadata(), live)
  const closed = once(next, 'close')
  next.send(JSON.stringify({ type: 'leases', ...initial }))
  state().setDataSource('mock')
  await closed
  assert.deepEqual(metadata(), empty)
})
