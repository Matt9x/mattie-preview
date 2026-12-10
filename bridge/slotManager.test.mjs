import assert from 'node:assert/strict'
import { once, on } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import { startBridge } from './mattie-bridge.mjs'

const limits = { timeout: 15_000 }

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-slots-'))
  const server = await startBridge({ port: 0, ...options, dataDir })
  t.after(async () => {
    await server.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + server.port
  const health = () => fetch(base + '/health').then(r => r.json())
  const post = async (path, body, signal) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal })
    return { status: response.status, body: await response.json() }
  }
  const event = (sessionId, more = {}) => post('/api/event', { provider: 'Shell', sessionId, status: 'CODING', ...more })
  const gate = (sessionId, more = {}, signal) => post('/api/approval/request', { provider: 'Shell', sessionId,
    command: 'sample', summary: 'Run the sample?', ...more }, signal)
  async function desk() {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws')
    const stream = on(socket, 'message')
    await once(socket, 'open')
    const until = async predicate => {
      while (true) {
        const { value, done } = await stream.next()
        if (done) throw new Error('Bridge closed while waiting for a frame.')
        const frame = JSON.parse(value[0])
        if (predicate(frame)) return frame
      }
    }
    const snapshot = await until(frame => frame.type === 'snapshot')
    return { snapshot, until, send: body => socket.send(JSON.stringify(body)) }
  }
  return { server, health, post, event, gate, desk }
}

async function fill(f) {
  for (let i = 0; i < 4; i++) assert.deepEqual(await f.event('s' + i), { status: 200, body: { ok: true, slotIndex: i } })
}

test('five concurrent providers share four distinct slots and the fifth arrival takes the released slot', limits, async t => {
  const f = await fixture(t)
  const providers = ['Claude Code', 'Codex', 'DeepSeek Harness', 'ZCode', 'Antigravity']
  const desk = await f.desk()
  const announce = (provider, status) => f.event('session-' + provider, { provider, status })
  const responses = await Promise.all(providers.map(p => announce(p, 'THINKING')))
  assert.deepEqual(responses.filter(r => r.status === 200).map(r => r.body.slotIndex).sort(), [0, 1, 2, 3])
  const queued = responses.findIndex(r => r.status === 202 && r.body.queued)
  assert.notEqual(queued, -1)
  assert.deepEqual((await f.health()).activeProviders, [...providers].sort())
  const released = responses.findIndex(r => r.body.slotIndex === 0)
  await announce(providers[released], 'COMPLETED')
  const promotion = await desk.until(frame => frame.type === 'slot' && frame.slot.provider === providers[queued])
  assert.equal(promotion.slot.slotIndex, 0)
  assert.equal((await f.health()).queuedCount, 0)
})

test('keeps four leases stable, deduplicates queued updates, and promotes in FIFO order on completion and WS abort', limits, async t => {
  const f = await fixture(t)
  const desk = await f.desk()
  assert.deepEqual(desk.snapshot.activeProviders, [])
  assert.equal(desk.snapshot.queuedCount, 0)
  await fill(f)
  assert.deepEqual(await f.event('fifth', { provider: 'Other', log: 'Waiting edit.' }),
    { status: 202, body: { ok: true, slotIndex: null, queued: true } })
  const diff = { path: 'a.txt', lines: ['+a'] }
  await f.event('sixth')
  await f.event('fifth', { provider: 'Other', taskLabel: 'Latest edit', progress: 0.7, diff })
  const meta = await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 2)
  assert.deepEqual(meta.activeProviders, ['Other', 'Shell'])
  const reconnected = await f.desk()
  assert.equal(reconnected.snapshot.queuedCount, 2)
  assert.deepEqual(reconnected.snapshot.activeProviders, meta.activeProviders)
  assert.deepEqual(reconnected.snapshot.slots.map(s => s.id), ['s0', 's1', 's2', 's3'])
  await f.event('s2', { status: 'COMPLETED' })
  const fifth = await desk.until(frame => frame.slot?.id === 'fifth')
  assert.equal(fifth.slot.slotIndex, 2)
  assert.equal(fifth.slot.taskLabel, 'Latest edit')
  assert.equal(fifth.slot.progress, 0.7)
  assert.deepEqual(fifth.slot.diff, diff)
  assert.equal(fifth.entry.message, 'Waiting edit.')
  desk.send({ type: 'abort', slotId: 'fifth' })
  const sixth = await desk.until(frame => frame.slot?.id === 'sixth')
  assert.equal(sixth.slot.slotIndex, 2)
  assert.equal(sixth.slot.diff, undefined)
  assert.deepEqual(await f.health(), { ok: true, connectedClients: 2, activeSlots: 4, queuedCount: 0, activeProviders: ['Shell'] })
})

test('restores queued approval on promotion and advances another wait only after an approval finishes or aborts', limits, async t => {
  const f = await fixture(t)
  const desk = await f.desk()
  await fill(f)
  const result = f.gate('approval')
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 1)
  assert.equal((await f.event('approval')).status, 409)
  assert.equal((await f.gate('approval')).status, 409)
  await f.event('later')
  await f.event('s0', { status: 'IDLE' })
  const shown = await desk.until(frame => frame.slot?.id === 'approval')
  assert.equal(shown.slot.slotIndex, 0)
  const approvalId = shown.slot.pendingApproval.id
  const reconnect = await f.desk()
  assert.equal(reconnect.snapshot.slots[0].pendingApproval.id, approvalId)
  desk.send({ type: 'approve', approvalId })
  assert.deepEqual(await result, { status: 200, body: { decision: 'approve', approvalId } })
  assert.equal((await f.health()).queuedCount, 1)
  const second = f.gate('approval')
  const next = await desk.until(frame => frame.slot?.pendingApproval?.id && frame.slot.pendingApproval.id !== approvalId)
  desk.send({ type: 'abort', approvalId: next.slot.pendingApproval.id })
  assert.deepEqual((await second).body, { decision: 'abort', approvalId: next.slot.pendingApproval.id })
  assert.equal((await desk.until(frame => frame.slot?.id === 'later')).slot.slotIndex, 0)
  assert.equal((await f.health()).queuedCount, 0)
})

test('settles a queued approval on timeout, disconnect, and shutdown without displacing busy sessions', limits, async t => {
  const f = await fixture(t)
  const desk = await f.desk()
  await fill(f)
  const timeout = await f.gate('timeout', { timeoutMs: 80 })
  assert.equal(timeout.status, 200)
  assert.equal(timeout.body.decision, 'timeout')
  assert.ok(timeout.body.approvalId)
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 1)
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 0)
  const controller = new AbortController()
  const dropped = f.gate('abandoned', {}, controller.signal)
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 1)
  controller.abort()
  await assert.rejects(dropped, { name: 'AbortError' })
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 0)
  const visible = f.gate('s1')
  const active = await desk.until(frame => frame.slot?.pendingApproval)
  const queued = f.gate('on-shutdown')
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 1)
  const restored = (await f.desk()).snapshot
  assert.deepEqual(restored.slots.map(slot => slot.id), ['s0', 's1', 's2', 's3'])
  const closing = f.server.close()
  assert.deepEqual((await visible).body, { decision: 'abort', approvalId: active.slot.pendingApproval.id, reason: 'shutdown' })
  const unshown = (await queued).body
  assert.equal(unshown.decision, 'abort')
  assert.ok(unshown.approvalId)
  assert.equal(unshown.reason, 'shutdown')
  await closing
})

test('expires abandoned active leases, protects queued and visible approvals until their own deadlines, expires queued activity', limits, async t => {
  const f = await fixture(t, { idleReleaseMs: 400 })
  const desk = await f.desk()
  const gates = []
  for (let i = 0; i < 3; i++) {
    gates.push(f.gate('held' + i))
    await desk.until(frame => frame.slot?.id === 'held' + i)
  }
  await f.event('orphan')
  gates.push(f.gate('queued-gate'))
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 1)
  const promoted = await desk.until(frame => frame.slot?.id === 'queued-gate')
  assert.equal(promoted.slot.slotIndex, 3)
  assert.equal(promoted.slot.status, 'NEEDS_APPROVAL')
  gates.push(f.gate('another-gate'))
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 1)
  await f.event('stale-in-queue')
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 2)
  // All four slots are waiting on HTTP approvals. Only the ordinary queued event can expire.
  await desk.until(frame => frame.type === 'leases' && frame.queuedCount === 1)
  const snapshot = (await f.desk()).snapshot
  assert.equal(snapshot.slots.filter(s => s.pendingApproval).length, 4)
  assert.equal(snapshot.queuedCount, 1)
  desk.send({ type: 'abort', approvalId: promoted.slot.pendingApproval.id })
  assert.equal((await desk.until(frame => frame.slot?.id === 'another-gate')).slot.slotIndex, 3)
  await f.server.close()
  const settled = await Promise.all(gates)
  assert.equal(settled.filter(r => r.body.reason === 'shutdown').length, 4)
  assert.equal(settled[3].body.reason, undefined)
})

test('clears paused state and log history when an index-only legacy lease expires', limits, async t => {
  const f = await fixture(t, { idleReleaseMs: 300 })
  const desk = await f.desk()
  assert.equal((await f.post('/api/event', { slotIndex: 0, status: 'CODING', log: 'Earlier task.' })).status, 200)
  desk.send({ type: 'pause', slotId: 'slot-0' })
  await desk.until(frame => frame.type === 'slot' && frame.paused)
  const reset = await desk.until(frame => frame.type === 'snapshot')
  assert.deepEqual(reset.pausedSlotIds, [])
  assert.deepEqual(reset.logs, [])
  assert.equal(reset.slots[0].status, 'IDLE')
})

test('preserves explicit slot identity, isolates shared session IDs across providers, and validates before assignment or eviction', limits, async t => {
  const f = await fixture(t)
  assert.equal((await f.post('/api/event', { status: 'CODING' })).status, 400)
  assert.equal((await f.post('/api/event', { id: 'unscoped', status: 'CODING' })).status, 400)
  assert.equal((await f.gate('bad', { timeoutMs: 0 })).status, 400)
  await f.event(undefined, { slotIndex: 2, id: 'pinned' })
  assert.equal((await f.post('/api/event', { slotIndex: 2, status: 'THINKING' })).body.slotIndex, 2)
  assert.equal((await f.event('pinned', { slotIndex: 0 })).status, 409)
  assert.equal((await f.event('foreign', { slotIndex: 2 })).status, 409)
  assert.equal((await f.event('same')).body.slotIndex, 0)
  assert.equal((await f.event('same', { provider: 'Other' })).body.slotIndex, 1)
  assert.equal((await f.post('/api/event', { slotIndex: 1, status: 'IDLE' })).status, 409)
  assert.equal((await f.event('same', { provider: 'Other', status: 'COMPLETED' })).body.slotIndex, 1)
  assert.equal((await f.event('unused')).body.slotIndex, 3)
  assert.equal((await f.event('pinned', { status: 'IDLE' })).body.slotIndex, 2)
  assert.equal((await f.event('invalid', { progress: -1 })).status, 400)
  assert.equal((await f.gate('invalid', { summary: 5 })).status, 400)
  const before = (await f.desk()).snapshot
  assert.equal(new Set(before.slots.map(slot => slot.id)).size, 4)
  assert.equal(before.slots[1].provider, 'Other')
  assert.equal(before.slots[1].status, 'COMPLETED')
  assert.equal(before.slots[2].id, 'pinned')
  assert.equal((await f.event('next')).body.slotIndex, 1)
  assert.equal((await f.event('last')).body.slotIndex, 2)
  assert.equal((await f.event('same')).body.slotIndex, 0)
})

test('bounds the FIFO queue, permits existing-session updates at capacity, and removes a completed queued session', limits, async t => {
  const f = await fixture(t)
  await fill(f)
  for (let i = 0; i < 64; i++) assert.equal((await f.event('wait' + i)).status, 202)
  assert.equal((await f.event('overflow')).status, 429)
  assert.equal((await f.gate('overflow')).status, 429)
  assert.equal((await f.event('wait0', { progress: 0.8 })).status, 202)
  assert.deepEqual(await f.event('wait0', { status: 'COMPLETED' }), { status: 200, body: { ok: true, queued: false, slotIndex: null } })
  assert.equal((await f.event('fits')).status, 202)
  assert.equal((await f.health()).queuedCount, 64)
})

test('acknowledges late automatic terminal events without creating, queuing, or evicting a lease', limits, async t => {
  const f = await fixture(t)
  const ignored = { status: 200, body: { ok: true, queued: false, slotIndex: null } }
  assert.deepEqual(await f.event('never-started', { status: 'IDLE' }), ignored)
  assert.deepEqual((await f.desk()).snapshot.slots.map(s => s.id), ['slot-0', 'slot-1', 'slot-2', 'slot-3'])
  await fill(f)
  await f.event('fifth')
  assert.deepEqual(await f.event('unknown', { status: 'COMPLETED' }), ignored)
  assert.equal((await f.health()).queuedCount, 1)
  await f.event('s0', { status: 'COMPLETED' })
  await f.event('s1', { status: 'COMPLETED', log: 'Preserve this completed task.' })
  assert.deepEqual(await f.event('s0', { status: 'COMPLETED', log: 'Retried Stop.' }), ignored)
  const after = (await f.desk()).snapshot
  assert.deepEqual(after.slots.map(s => s.id), ['fifth', 's1', 's2', 's3'])
  assert.equal(after.slots[1].lastLog, 'Preserve this completed task.')
  assert.equal(after.queuedCount, 0)
  assert.deepEqual(await f.event('legacy', { slotIndex: 1, status: 'COMPLETED' }), { status: 200, body: { ok: true, slotIndex: 1 } })
})
