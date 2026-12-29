import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { createLiveComms } from '../src/ui/comms/commsClient'
import { createCommsSandbox } from '../src/ui/comms/commsSandbox'
import { diffRows } from '../src/ui/comms/fleetDiff'
import { fleetSteps, omitTurns, reassign } from '../src/ui/comms/fleetPlan'
import type { ApprovalCard, CommsMessage } from '../src/ui/comms/commsTypes'
import { validateFleet, type FleetPlan } from '../daemon/comms/fleet.mjs'

const linked: FleetPlan = { goal: 'Search', mode: 'auto', tasks: [
  { agent: 'codex', task: 'Implement', paths: ['src/search.ts'] },
  { agent: 'claude', task: 'Verify', paths: ['tests/search.ts'], after: ['codex'] },
  { agent: 'zcode', task: 'Document', paths: ['docs/search.md'], after: ['codex', 'claude'] },
] }

test('Fleet keeps dependencies with reassigned turns and prunes completed ones from retries', () => {
  const changed = reassign(linked, 'codex', 'dsh')
  assert.deepEqual(changed.tasks.map(task => task.after), [undefined, ['dsh'], ['dsh', 'claude']])
  const retry = omitTurns(changed, new Set(['dsh']))
  assert.deepEqual(retry.tasks.map(task => task.after), [undefined, ['claude']])
  const room = createCommsSandbox().snapshot().rooms.find(room => room.id === 'coursework-lab')!
  assert.deepEqual(validateFleet(room, retry).fleet, retry)
  assert.deepEqual(linked.tasks[2].after, ['codex', 'claude'])
  assert.deepEqual(omitTurns(linked, new Set(['codex', 'claude'])).tasks, [
    { agent: 'zcode', task: 'Document', paths: ['docs/search.md'] },
  ])
})

test('Fleet names the failed ancestor once and only waits for outstanding prerequisites', () => {
  const turn: CommsMessage = { id: 'first', roomId: 'room', role: 'agent', senderId: 'codex',
    senderName: 'Codex', status: 'aborted', content: '', mentions: [], createdAt: 1 }
  assert.deepEqual(fleetSteps(linked, [turn]).map(step => step.blockedBy), [[], ['codex'], ['codex']])
  assert.deepEqual(fleetSteps(linked, [{ ...turn, status: 'done' }])[2].waitingFor, ['claude'])
  const input = structuredClone(linked)
  input.tasks[1].paths = [' src\\search.ts/ ']
  assert.deepEqual(fleetSteps(input)[1].waits, [{ index: 0, path: 'src/search.ts' }])
})

test('sandbox Auto holds approval for an unrelated file until the named prerequisite succeeds', async t => {
  const client = createCommsSandbox({ delayMs: 2 })
  client.connect()
  const room = client.snapshot().rooms.find(room => room.id === 'coursework-lab')!
  t.after(async () => { await client.stop(room.id); client.disconnect() })
  const id = await client.dispatchFleet(room, linked)
  const turns = () => client.snapshot().messages[room.id].filter(message => message.fleetId === id)
  for (const [index, agent] of ['codex', 'claude'].entries()) {
    const pending = () => turns().find(turn => turn.senderId === agent)?.cards?.find(card =>
      card.type === 'approval' && card.status === 'pending')
    for (let i = 0; i < 200 && !pending(); i++) await wait(5)
    const gate = pending()
    assert.ok(gate?.type === 'approval')
    assert.equal(turns().length, index + 1)
    await client.decideApproval(gate.id, index ? 'abort' : 'approve')
  }
  for (let i = 0; i < 200 && client.snapshot().activeRoomRuns.length; i++) await wait(5)
  assert.equal(client.snapshot().activeRoomRuns.length, 0)
  assert.deepEqual(turns().map(turn => turn.status), ['done', 'aborted'])
  assert.deepEqual(fleetSteps(linked, turns())[2].blockedBy, ['claude'])
})

test('a legacy Bridge cannot silently drop manual dependencies or send malformed links to Fleet', { timeout: 10000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const room = createCommsSandbox().snapshot().rooms.find(room => room.id === 'coursework-lab')!
  const client = createLiveComms('ws://127.0.0.1:' + address.port + '/ws')
  t.after(() => {
    client.disconnect()
    for (const socket of server.clients) socket.terminate()
    server.close()
  })
  const sent: FleetPlan[] = []
  const loaded = Promise.withResolvers<void>()
  const unsubscribe = client.subscribe(() => {
    if (client.snapshot().rooms.length) loaded.resolve()
  })
  t.after(unsubscribe)
  server.on('connection', socket => socket.on('message', frame => {
    const request = JSON.parse(frame.toString())
    if (request.type !== 'comms.request') return
    const reply = (body: unknown) => socket.send(JSON.stringify({ type: 'comms.response', id: request.id, status: 200, body }))
    if (request.path === '/api/comms/state') {
      reply({ rooms: [room], totalUnread: 0, activeRoomRuns: [] })
    } else if (request.path.endsWith('/fleet')) {
      sent.push(request.body)
      const fleet = structuredClone(linked)
      fleet.tasks[0].after = ['claude']
      reply({ message: { id: 'invalid', roomId: room.id, role: 'user', senderId: 'user', senderName: 'You',
        status: 'done', mentions: [], content: 'Sample', createdAt: 1, fleet } })
    }
  }))
  client.connect()
  await loaded.promise
  await assert.rejects(client.dispatchFleet(room, linked), /Update and reconnect/)
  assert.equal(sent.length, 0)
  const plain = omitTurns(linked, new Set(['claude', 'zcode']))
  await assert.rejects(client.dispatchFleet(room, plain), /Check the room/)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].tasks, plain.tasks)
})

test('review row numbering respects Git headers, line deletion and multiple hunks', () => {
  const rows = diffRows(['--- a/example', '+++ b/example', '@@ -4,2 +4,3 @@', ' head', '-old', '+new', '+extra',
    '\\ No newline at end of file', '@@ -15 +16 @@ tail', ' end'])
  assert.deepEqual(rows.map(row => [row.oldLine, row.newLine]), [
    [undefined, undefined], [undefined, undefined], [undefined, undefined], [4, 4], [5, undefined],
    [undefined, 5], [undefined, 6], [undefined, undefined], [undefined, undefined], [15, 16],
  ])
})

test('sandbox Fleet preserves scopes, aborts dependents, supports review notes and rejects stale edits', async t => {
  const client = createCommsSandbox({ delayMs: 2 })
  client.connect()
  const room = client.snapshot().rooms.find(room => room.id === 'coursework-lab')!
  t.after(async () => { await client.stop(room.id); client.disconnect() })
  const messages = () => client.snapshot().messages[room.id]
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 300 && !check(); i++) await wait(5)
    assert.ok(check())
  }
  const id = await client.dispatchFleet(room, { mode: 'auto', goal: 'Plan a search', tasks: [
    { agent: 'codex', task: 'Result list', paths: ['src/search'] },
    { agent: 'claude', task: 'Check', paths: ['src/search/view.ts'] },
    { agent: 'zcode', task: 'Documentation', paths: ['notes/search.md'] },
  ] })
  const pending = () => messages().flatMap(message => (message.cards ?? []).filter((card): card is ApprovalCard =>
    card.type === 'approval' && card.status === 'pending').map(card => ({ sender: message.senderId, id: card.id })))
  await until(() => pending().length === 2)
  assert.equal(client.snapshot().activeRoomRuns[0].pendingCount, 2)
  assert.deepEqual(pending().map(item => item.sender).sort(), ['codex', 'zcode'])
  await assert.rejects(client.stop(room.id, 'old run'), /already ended/)
  for (const gate of pending()) await client.decideApproval(gate.id, gate.sender === 'codex' ? 'abort' : 'approve')
  await until(() => client.snapshot().activeRoomRuns.length === 0)
  assert.ok(!messages().some(message => message.fleetId === id && message.senderId === 'claude'))
  const review = () => messages().find(item => item.id === id)!.review!
  assert.deepEqual(review().files.map(item => item.path), ['notes/search.md'])
  const edit = { messageId: id, version: 0, index: 0, reviewed: false, note: 'Clarify wording.' }
  await client.reviewFile(room.id, edit)
  await assert.rejects(client.reviewFile(room.id, edit), /latest review/)
  await client.reviewFile(room.id, { messageId: id, version: 1, index: 0, reviewed: true })
  assert.equal(review().files[0].note, edit.note)
  assert.equal(review().files[0].reviewed, true)
})
