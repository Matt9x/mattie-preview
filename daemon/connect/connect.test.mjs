import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import fs from 'node:fs/promises'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'

const progress = { source: 'custom', sessionId: 'sample-tickets-1', project: 'Sample Tickets API',
  provider: 'codex', type: 'progress', summary: 'Updating deduplication service' }

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mattie-intake-v1-'))
  const bridge = await startBridge({ port: 0, dataDir: directory, origins: 'https://allowed-desk.example',
    connectOptions: { env: { MATTIE_T3_URL: 'disabled' }, inspectClaude: () => 'missing', findCodex: () => null },
  })
  const root = '127.0.0.1:' + bridge.port
  t.after(async () => {
    await bridge.close()
    await rm(directory, { recursive: true, force: true })
  })
  async function request(path, method = 'GET', body, headers = {}) {
    const response = await fetch('http://' + root + '/api/' + path, { method,
      headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, body: await response.json() }
  }
  const token = (await request('ingest-token')).body.token
  assert.ok(token)
  async function subscribe() {
    const socket = new WebSocket('ws://' + root + '/ws')
    const frames = on(socket, 'message', { signal: AbortSignal.timeout(5000) })
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'attention.subscribe' }))
    return { send: input => socket.send(JSON.stringify(input)), async next(predicate) {
      for (;;) {
        const { value, done } = await frames.next()
        if (done) throw new Error('Bridge socket closed before the expected event.')
        const frame = JSON.parse(value[0])
        if (predicate(frame)) return frame
      }
    } }
  }
  return { request, directory, subscribe,
    intake: (body, headers = {}) => request('intake/event', 'POST', body, { Authorization: 'Bearer ' + token, ...headers }),
  }
}

test('universal progress returns a durable receipt and broadcasts the normalized slot', async t => {
  const { intake, subscribe, directory } = await fixture(t)
  const desk = await subscribe()
  const { status, body } = await intake(progress)
  assert.equal(status, 200)
  assert.deepEqual([body.ok, body.sessionId, body.slotIndex, body.queued], [true, progress.sessionId, 0, false])
  assert.ok(body.eventId && body.slotId)
  const updated = await desk.next(frame => frame.type === 'slot' && frame.slot.id === body.slotId)
  assert.deepEqual([updated.slot.name, updated.slot.provider, updated.slot.status, updated.slot.lastLog],
    [progress.project, progress.provider, 'CODING', progress.summary])
  const durable = JSON.parse(await readFile(join(directory, 'attention-ledger.json'), 'utf8'))
  assert.ok(durable.events.some(event => event.id === body.eventId && event.status === 'progress'))
})

for (const type of ['progress', 'approval_requested']) {
  test(`universal ${type} retains the right lease when another source fills the last physical slot`, async t => {
    const { intake, request, directory, subscribe } = await fixture(t)
    for (let index = 0; index < 3; index++) {
      const response = await request('event', 'POST', { sessionId: 'running-' + index, provider: 'Local', status: 'CODING' })
      assert.equal(response.status, 200)
    }

    let beginWrite, finishWrite
    const started = new Promise(resolve => { beginWrite = resolve })
    const released = new Promise(resolve => { finishWrite = resolve })
    const rename = fs.rename
    const blocked = t.mock.method(fs, 'rename', async (source, target) => {
      if (target === join(directory, 'intent-contracts.json')) {
        beginWrite()
        await released
      }
      return rename(source, target)
    })
    syncBuiltinESMExports()
    const pendingReceipt = intake({ ...progress, type, command: 'Edit prisma/schema.prisma',
      paths: ['prisma/schema.prisma'], intentScope: {
        summary: 'Business logic only', forbiddenPaths: ['prisma/schema.prisma'],
      },
    })
    try {
      await Promise.race([started, pendingReceipt.then(() => assert.fail('Expected a pending intent contract write.'))])
      const other = await request('event', 'POST', { sessionId: 'fourth-session', provider: 'Local', status: 'CODING' })
      assert.deepEqual([other.status, other.body.slotIndex], [200, 3])
    } finally {
      finishWrite()
      blocked.mock.restore()
      syncBuiltinESMExports()
    }
    const { status, body } = await pendingReceipt
    assert.deepEqual([status, body.slotIndex, body.queued], [202, null, true])
    if (type === 'approval_requested') assert.equal(body.decisionCard.intentStatus, 'scope_conflict')
    const desk = await subscribe()
    const physical = await desk.next(frame => frame.type === 'snapshot')
    assert.equal(physical.slots[3].id, 'fourth-session')
    const logical = await desk.next(frame => frame.type === 'attention_sessions')
    assert.equal(logical.logicalSessions.find(slot => slot.id === body.slotId)?.assigned, false)
  })
}

test('universal sources can reuse a session ID and keep their terminal events separate', async t => {
  const { intake, request } = await fixture(t)
  const first = await intake({ ...progress, type: 'started' })
  const second = await intake({ ...progress, source: 'another', type: 'started' })
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.notEqual(first.body.slotId, second.body.slotId)

  const failure = await intake({ ...progress, type: 'failed', summary: 'Checks could not finish' })
  const completion = await intake({ ...progress, source: 'another', type: 'completed', summary: 'Checks passed' })
  assert.equal(failure.body.slotId, first.body.slotId)
  assert.equal(completion.body.slotId, second.body.slotId)
  const { body } = await request('attention/ledger')
  assert.deepEqual(body.events.map(event => [event.type, event.status]), [
    ['task_started', 'started'], ['task_started', 'started'], ['task_failed', 'failed'], ['task_completed', 'completed'],
  ])
})

test('universal approvals use the persisted intent version without blocking the HTTP receipt', async t => {
  const { intake, subscribe, request, directory } = await fixture(t)
  const desk = await subscribe()
  const { body: running } = await intake({ ...progress,
    intentScope: { summary: 'Business logic only', forbiddenPaths: ['prisma/schema.prisma'] } })
  assert.equal(running.ok, true)
  const scope = await request('attention/contracts/' + encodeURIComponent('bridge:' + running.slotId), 'PUT', {
    summary: 'Human contract revision', forbiddenPaths: ['prisma/schema.prisma'],
  })
  assert.equal(scope.body.contract.version, 2)
  const approval = await intake({ ...progress, type: 'approval_requested', summary: 'Modify storage schema',
    command: 'Edit prisma/schema.prisma', paths: ['prisma/schema.prisma'],
    intentScope: { summary: 'Producer cannot revise this contract', allowSchemaChange: true },
  })
  assert.equal(approval.status, 202)
  assert.equal(approval.body.slotId, running.slotId)
  const { approvalId, decisionCard } = approval.body
  assert.ok(approvalId)
  assert.equal(decisionCard.intentStatus, 'scope_conflict')
  assert.equal(decisionCard.contractVersion, 2)
  await desk.next(frame => frame.type === 'slot' && frame.slot.pendingApproval?.id === approvalId)
  const durable = JSON.parse(await readFile(join(directory, 'attention-ledger.json'), 'utf8'))
  assert.ok(durable.events.some(event => event.type === 'approval_requested' && event.approvalId === approvalId))
  const conflict = await intake(progress)
  assert.equal(conflict.status, 409)
  desk.send({ type: 'abort', id: 'stop-gate', approvalId, slotId: running.slotId })
  const resolved = await desk.next(frame => frame.type === 'control.response' && frame.id === 'stop-gate')
  assert.equal(resolved.body.status, 'abort')
})

test('universal intake rejects incorrect credentials, cross-origin writes and malformed input', async t => {
  const { request, intake } = await fixture(t)
  assert.equal((await request('intake/event', 'POST', progress)).status, 401)
  assert.equal((await intake(progress, { Authorization: 'Bearer not-the-token' })).status, 401)
  assert.equal((await intake(progress, { Origin: 'https://allowed-desk.example' })).status, 403)
  for (const invalid of [
    { ...progress, type: 'idle' },
    { ...progress, summary: '' },
    { ...progress, paths: [false] },
    { ...progress, unrelated: true },
    { ...progress, intentScope: { summary: 'Scope', forbiddenPaths: [] }, command: 123 },
  ]) assert.equal((await intake(invalid)).status, 400)
})

test('local Workbench can detect readiness and send a harmless test event without handling the token', async t => {
  const { request, subscribe } = await fixture(t)
  const detect = await request('connect/detect')
  assert.equal(detect.status, 200)
  assert.equal(detect.body.bridge, 'ready')
  assert.equal(detect.body.eventApi, 'ready')
  assert.equal((await request('connect/detect', 'GET', undefined, { Origin: 'https://allowed-desk.example' })).status, 403)
  const desk = await subscribe()
  desk.send({ type: 'workbench.request', id: 'test-ping', method: 'POST', path: '/api/connect/test-ping' })
  const { status, body } = await desk.next(frame => frame.type === 'workbench.response' && frame.id === 'test-ping')
  assert.equal(status, 200)
  assert.deepEqual([body.ok, body.slotIndex], [true, 0])
  const ledger = await request('attention/ledger')
  assert.ok(ledger.body.events.some(event => event.id === body.eventId))
})
