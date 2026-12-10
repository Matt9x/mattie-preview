import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket as Peer } from 'ws'
import { T3Adapter } from '../src/core/adapters/t3Adapter'
import { ReconnectingSocket } from '../src/core/adapters/reconnectingSocket'
import type { DeskEvent } from '../src/core/types'

async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('Timed out waiting for transport state.')
}

test('subscribes to the latest command, ignores superseded output and refreshes the tail on reconnect', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  type RPCFrame = { _tag: string; tag?: string; id: string; requestId?: string; payload: Record<string, unknown> }
  const connections: { peer: Peer; received: RPCFrame[] }[] = []
  server.on('connection', peer => {
    const received: RPCFrame[] = []
    connections.push({ peer, received })
    peer.on('message', data => received.push(JSON.parse(data.toString())))
  })
  let latest: Extract<DeskEvent, { type: 'slots.snapshot' }> | undefined
  const adapter = new T3Adapter('ws://127.0.0.1:' + (server.address() as AddressInfo).port, undefined, () => {}, event => {
    if (event.type === 'slots.snapshot') latest = event
  })
  t.after(async () => {
    adapter.disconnect()
    server.clients.forEach(peer => peer.terminate())
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  adapter.connect()

  const threadId = 'thread-output'
  const runId = 'run-output'
  const command = (itemId: string, ordinal: number) => ({
    id: itemId, threadId, runId, ordinal, type: 'command_execution', status: 'running', input: 'npm test',
  })
  const send = (connection: typeof connections[number], id: string, ...values: unknown[]) =>
    connection.peer.send(JSON.stringify({ _tag: 'Chunk', requestId: id, values }))
  async function subscribe(connectionIndex: number, itemId: string, ordinal: number) {
    await until(() => connections[connectionIndex]?.received.some(frame => frame.tag === 'orchestration.subscribeShell'))
    const connection = connections[connectionIndex]
    const shell = connection.received.find(frame => frame.tag === 'orchestration.subscribeShell')!
    send(connection, shell.id, { kind: 'snapshot', snapshot: { snapshotSequence: 1,
      threads: [{ id: threadId, status: 'running', activeRunId: runId, providerInstanceId: 'codex' }],
    } })
    await until(() => connection.received.some(frame => frame.tag === 'orchestration.subscribeThread'))
    const thread = connection.received.find(frame => frame.tag === 'orchestration.subscribeThread')!
    send(connection, thread.id, { kind: 'snapshot', snapshotSequence: 2, projection: {
      thread: { id: threadId }, runs: [{ id: runId, threadId, status: 'running' }],
      turnItems: [command(itemId, ordinal)], runtimeRequests: [],
    } })
    return { connection, thread }
  }
  const output = () => latest?.slots.find(slot => slot.id === 't3:' + threadId)?.commandOutput
  const subscriptions = (connection: typeof connections[number]) =>
    connection.received.filter(frame => frame.tag === 'orchestration.subscribeCommandOutput')
  const { connection, thread } = await subscribe(0, 'first-command', 1)
  await until(() => subscriptions(connection).length === 1)
  const first = subscriptions(connection)[0]
  assert.deepEqual(first.payload, { threadId, itemId: 'first-command' })
  send(connection, first.id, { kind: 'replace', text: 'first\n', truncated: false, running: true })
  await until(() => output()?.text === 'first\n')
  await until(() => connection.received.some(frame => frame._tag === 'Ack' && frame.requestId === first.id))

  send(connection, thread.id, { kind: 'event', sequence: 3, event: {
    threadId, runId, type: 'turn-item.updated', payload: command('second-command', 2),
  } })
  await until(() => subscriptions(connection).length === 2)
  const second = subscriptions(connection)[1]
  assert.deepEqual(second.payload, { threadId, itemId: 'second-command' })
  assert.ok(connection.received.some(frame => frame._tag === 'Interrupt' && frame.requestId === first.id))
  send(connection, first.id, { kind: 'replace', text: 'superseded', truncated: false, running: true })
  send(connection, second.id, { kind: 'replace', text: 'second\n', truncated: false, running: true })
  await until(() => output()?.text === 'second\n')
  connection.peer.terminate()

  const reconnected = await subscribe(1, 'second-command', 2)
  await until(() => subscriptions(reconnected.connection).length === 1)
  const resumed = subscriptions(reconnected.connection)[0]
  assert.notEqual(resumed.id, second.id)
  send(reconnected.connection, resumed.id,
    { kind: 'append', text: 'unanchored', truncated: false, running: true },
    { kind: 'replace', text: 'whole replay\n', truncated: false, running: true },
    { kind: 'append', text: '  tail  ', truncated: false, running: false },
  )
  await until(() => output()?.running === false)
  assert.equal(output()?.text, 'whole replay\n  tail  ')
  reconnected.connection.peer.send(JSON.stringify({
    _tag: 'Exit', requestId: resumed.id, exit: { _tag: 'Success' },
  }))
  await until(() => reconnected.connection.received.some(frame => frame._tag === 'Ack' && frame.requestId === resumed.id))
  await until(() => reconnected.connection.received.some(frame => frame.tag === 'orchestration.getTurnItem'))
  const detail = reconnected.connection.received.find(frame => frame.tag === 'orchestration.getTurnItem')!
  assert.deepEqual(detail.payload, { threadId, itemId: 'second-command' })
  reconnected.connection.peer.send(JSON.stringify({
    _tag: 'Exit', requestId: detail.id, exit: { _tag: 'Success', value: {
      item: { ...command('second-command', 2), status: 'completed', exitCode: 0, output: 'whole replay\n  tail  ' },
    } },
  }))
  await until(() => output()?.exitCode === 0)
  assert.equal(subscriptions(reconnected.connection).length, 1)
  assert.equal(connections.length, 2)
})

test('release-v0.1.13 ticket, Effect RPC streams, controls, and fresh subscriptions after socket loss', async t => {
  const tickets: string[] = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/auth/websocket-ticket/rpc' || req.headers.authorization !== 'Bearer session-secret') {
      res.writeHead(401).end()
      return
    }
    const ticket = 'ticket-' + (tickets.length + 1)
    tickets.push(ticket)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ticket }))
  })
  const ws = new WebSocketServer({ server, path: '/ws' })
  const peers: Peer[] = []
  const urls: URL[] = []
  const inbound: { _tag: string; tag?: string; id: string; requestId?: string; payload?: Record<string, unknown> }[] = []
  ws.on('connection', (peer, req) => {
    peers.push(peer)
    urls.push(new URL(req.url!, 'http://local'))
    peer.on('message', frame => inbound.push(JSON.parse(frame.toString())))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port
  const statuses: string[] = []
  const messages: string[] = []
  const adapter = new T3Adapter(url, 'session-secret', (status, message) => {
    statuses.push(status)
    if (message) messages.push(message)
  })
  t.after(async () => {
    adapter.disconnect()
    ws.clients.forEach(peer => peer.terminate())
    await new Promise<void>(resolve => ws.close(() => resolve()))
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  adapter.connect()
  await until(() => inbound.length > 0)
  assert.equal(urls[0].searchParams.get('orchestrationProtocol'), '2')
  assert.equal(urls[0].searchParams.get('wsTicket'), tickets[0])
  assert.ok(!urls[0].href.includes('session-secret'))
  assert.equal(inbound[0].tag, 'orchestration.subscribeShell')
  const chunk = (requestId: string, values: unknown[]) => ({ _tag: 'Chunk', requestId, values })
  peers[0].send(JSON.stringify(chunk(inbound[0].id, [{ kind: 'snapshot', snapshot: {} }])))
  await until(() => inbound.some(frame => frame._tag === 'Ack'))
  assert.ok(!statuses.includes('connected'))

  const threadId = 'thread-a', runId = 'run-a', requestId = 'approve-a'
  const row = { id: threadId, title: 'Refactor', status: 'running', activeRunId: runId, providerInstanceId: 'codex', archivedAt: null, deletedAt: null }
  peers[0].send(Buffer.from(JSON.stringify([chunk(inbound[0].id, [
    { kind: 'snapshot', snapshot: { snapshotSequence: 1, threads: [row], archivedThreads: [] } },
  ])])))
  await until(() => inbound.some(frame => frame.tag === 'orchestration.subscribeThread'))
  assert.ok(statuses.includes('connected'))
  const sub = inbound.find(frame => frame.tag === 'orchestration.subscribeThread')!
  assert.equal(sub.payload?.threadId, threadId)
  const ackCount = () => inbound.filter(frame => frame.requestId === sub.id).length
  peers[0].send(JSON.stringify(chunk(sub.id, [{ kind: 'snapshot', snapshotSequence: 2, projection: { thread: { id: 'wrong' } } }])))
  await until(() => ackCount() === 1)
  adapter.pause('t3:' + threadId)
  assert.match(messages.at(-1)!, /synchronizing/)
  const projection = {
    thread: { id: threadId }, runs: [{ threadId, id: runId, ordinal: 1, status: 'running' }],
    nodes: [{ id: 'node-a', runId }], turnItems: [], runtimeRequests: [{
      id: requestId, nodeId: 'node-a', kind: 'command', status: 'pending',
      responseCapability: { type: 'live', providerSessionId: 'ps' },
    }],
  }
  peers[0].send(JSON.stringify(chunk(sub.id, [{ kind: 'snapshot', snapshotSequence: 3, projection }])))
  await until(() => ackCount() === 2)
  const commands = () => inbound.filter(frame => frame.tag === 'orchestration.dispatchCommand')
  adapter.approve(requestId)
  adapter.approve(requestId)
  await until(() => commands().length === 1)
  assert.deepEqual(commands()[0].payload, {
    type: 'runtime-request.respond', threadId, commandId: commands()[0].payload!.commandId, requestId, decision: 'accept',
  })
  assert.equal(typeof commands()[0].payload!.commandId, 'string')
  const exit = (id: string) => ({ _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value: { sequence: 4 } } })
  peers[0].send(JSON.stringify([exit(commands()[0].id), chunk(sub.id, [{ kind: 'future-event' }])]))
  await until(() => ackCount() === 3)
  adapter.abort('t3:' + threadId)
  await until(() => commands().length === 2)
  assert.equal(commands()[1].payload?.decision, 'decline')
  peers[0].send(JSON.stringify([exit(commands()[1].id), chunk(sub.id, [{ kind: 'snapshot', snapshotSequence: 5, projection: { ...projection, runtimeRequests: [] } }])]))
  await until(() => ackCount() === 4)
  adapter.pause('t3:' + threadId)
  await until(() => commands().length === 3)
  assert.equal(commands()[2].payload?.type, 'run.interrupt')
  assert.equal(commands()[2].payload?.runId, runId)
  assert.equal(commands()[2].payload?.holdQueue, true)
  peers[0].send(JSON.stringify([exit(commands()[2].id), chunk(sub.id, [{ kind: 'snapshot', snapshotSequence: 6, projection: {
    ...projection, runtimeRequests: [], runs: [{ id: 'next', threadId, ordinal: 2, status: 'queued', queueHeld: true }],
  } }])]))
  await until(() => ackCount() === 5)
  adapter.pause('t3:' + threadId)
  await until(() => commands().length === 4)
  assert.equal(commands()[3].payload?.type, 'queue.resume')
  peers[0].terminate()
  await until(() => statuses.includes('reconnecting'))
  adapter.approve(requestId)
  assert.match(messages.at(-1)!, /offline/)
  await until(() => inbound.filter(frame => frame.tag === 'orchestration.subscribeShell').length === 2)
  assert.deepEqual(tickets, ['ticket-1', 'ticket-2'])
  assert.equal(urls[1].searchParams.get('wsTicket'), tickets[1])
  assert.equal(commands().length, 4)
  adapter.disconnect()
  assert.equal(statuses.at(-1), 'idle')
})

test('switching adapters aborts asynchronous connection setup and cancels its stale result', async () => {
  let resolve!: (url: string) => void
  let signal: AbortSignal | undefined
  const statuses: string[] = []
  const transport = new ReconnectingSocket({
    endpoint: s => { signal = s; return new Promise(r => { resolve = r }) },
    onStatus: s => statuses.push(s), onMessage: () => assert.fail(),
  })
  transport.connect()
  transport.disconnect()
  assert.ok(signal?.aborted)
  resolve('ws://invalid.example.test')
  await Promise.resolve()
  assert.deepEqual(statuses, ['connecting', 'idle'])
  assert.equal(transport.send({ type: 'approve' }), false)
})

test('adjust declines only the chosen overflow approval before sending guidance to its T3 thread', async t => {
  const fixture = await adjustmentFixture(t)
  const { adapter, commands, finish, threadId, requestId, frames } = fixture
  assert.equal(frames.findLast(frame => frame.type === 'slots.snapshot')?.slots.length, 8)
  const wrong = await adapter.adjustDecision(requestId, 'Keep this change local.', { sessionId: 't3:thread-0' })
  assert.equal(wrong.status, 'stale')
  const outdated = await adapter.adjustDecision('old-approval', 'Wrong approval.', { sessionId: 't3:' + threadId })
  assert.equal(outdated.status, 'stale')
  assert.equal(commands().length, 0)

  const adjusted = adapter.adjustDecision(requestId, 'Keep this change local.', { sessionId: 't3:' + threadId })
  await until(() => commands().length === 1)
  assert.deepEqual(commands()[0].payload, {
    type: 'runtime-request.respond', commandId: commands()[0].payload.commandId, threadId, requestId, decision: 'decline',
  })
  finish(commands()[0].id)
  await until(() => commands().length === 2)
  assert.deepEqual(commands()[1].payload, {
    type: 'message.dispatch', commandId: commands()[1].payload.commandId, messageId: commands()[1].payload.messageId,
    threadId, createdBy: 'user', creationSource: 'web', text: 'Keep this change local.',
    attachments: [], dispatchMode: { type: 'queue_after_active' },
  })
  finish(commands()[1].id)
  assert.deepEqual(await adjusted, { status: 'dispatched', dispatchedToThread: true })
})

test('T3 reports read-only guidance and never sends a follow-up if denial fails', async t => {
  const { adapter, commands, finish, threadId, requestId } = await adjustmentFixture(t)
  const adjustment = adapter.adjustDecision(requestId, 'Use a fixture.', { sessionId: 't3:' + threadId })
  await until(() => commands().length === 1)
  finish(commands()[0].id, 'This environment token is read-only.')
  assert.deepEqual(await adjustment, { status: 'read_only', dispatchedToThread: false,
    message: 'T3: This environment token is read-only.' })
  assert.equal(commands().length, 1)
})

test('T3 holds duplicate Adjust controls while a guided denial is pending and reports a read-only follow-up', async t => {
  const { adapter, commands, finish, threadId, requestId } = await adjustmentFixture(t)
  const adjustment = adapter.adjustDecision(requestId, 'Use a fixture.', { sessionId: 't3:' + threadId })
  await until(() => commands().length === 1)
  assert.equal((await adapter.adjustDecision(requestId, 'Duplicate.', { sessionId: 't3:' + threadId })).status, 'busy')
  assert.equal(commands().length, 1)
  finish(commands()[0].id)
  await until(() => commands().length === 2)
  finish(commands()[1].id, 'Not authorized to dispatch a message.')
  assert.deepEqual(await adjustment, { status: 'read_only', dispatchedToThread: false,
    message: 'T3: Not authorized to dispatch a message.' })
})

test('T3 never replays guidance after a socket drops before follow-up acknowledgement', async t => {
  const { adapter, commands, finish, threadId, requestId, peer, countShellSubscriptions } = await adjustmentFixture(t)
  const adjustment = adapter.adjustDecision(requestId, 'Use a fixture.', { sessionId: 't3:' + threadId })
  await until(() => commands().length === 1)
  finish(commands()[0].id)
  await until(() => commands().length === 2)
  peer().terminate()
  const result = await adjustment
  assert.equal(result.status, 'disconnected')
  assert.equal(result.dispatchedToThread, false)
  assert.equal((await adapter.adjustDecision(requestId, 'Retry manually.')).dispatchedToThread, false)
  await until(() => countShellSubscriptions() === 2)
  assert.equal(commands().length, 2)
})

async function adjustmentFixture(t: TestContext) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  let peer!: Peer
  type RPCFrame = { _tag: string; tag?: string; id: string; requestId?: string; payload: Record<string, unknown> }
  const received: RPCFrame[] = []
  server.on('connection', socket => {
    peer = socket
    socket.on('message', data => received.push(JSON.parse(data.toString())))
  })
  const frames: DeskEvent[] = []
  const adapter = new T3Adapter('ws://127.0.0.1:' + (server.address() as AddressInfo).port, undefined, () => {}, event => frames.push(event))
  t.after(async () => {
    adapter.disconnect()
    server.clients.forEach(socket => socket.terminate())
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  adapter.connect()
  await until(() => received.some(frame => frame.tag === 'orchestration.subscribeShell'))
  const shell = received.find(frame => frame.tag === 'orchestration.subscribeShell')!
  const ids = Array.from({ length: 8 }, (_, index) => 'thread-' + index)
  const id = (value: string) => 'run-' + value
  function sendChunk(id: string, ...values: unknown[]) {
    peer.send(JSON.stringify({ _tag: 'Chunk', requestId: id, values }))
  }
  sendChunk(shell.id, { kind: 'snapshot', snapshot: { snapshotSequence: 1, threads:
    ids.map(id => ({ id, status: 'running', activeRunId: 'run-' + id, providerInstanceId: 'codex' })),
  } })
  await until(() => received.filter(frame => frame.tag === 'orchestration.subscribeThread').length === ids.length)
  const threadId = ids.at(-1)!
  const requestId = 'approval-7'
  const subscription = received.find(frame => frame.tag === 'orchestration.subscribeThread' && frame.payload.threadId === threadId)!
  sendChunk(subscription.id, { kind: 'snapshot', snapshotSequence: 2, projection: {
    thread: { id: threadId }, runs: [{ threadId, id: id(threadId), ordinal: 1, status: 'running' }],
    nodes: [{ id: 'node-7', runId: id(threadId) }], turnItems: [], runtimeRequests: [{
      id: requestId, nodeId: 'node-7', kind: 'command', status: 'pending', responseCapability: { type: 'live' },
    }],
  } })
  await until(() => received.some(frame => frame._tag === 'Ack' && frame.requestId === subscription.id))
  function finish(id: string, error?: string) {
    peer.send(JSON.stringify({ _tag: 'Exit', requestId: id, exit: error
      ? { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { message: error } }] }
      : { _tag: 'Success', value: { sequence: 3 } } }))
  }
  return { adapter, frames, threadId, requestId, peer: () => peer, finish,
    countShellSubscriptions: () => received.filter(frame => frame.tag === 'orchestration.subscribeShell').length,
    commands: () => received.filter(frame => frame.tag === 'orchestration.dispatchCommand') }
}

test('failed T3 bearer authentication reports a settings error without exposing the token', async t => {
  const server = createServer((_req, res) => res.writeHead(401).end())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const statuses: string[] = [], notices: string[] = []
  const adapter = new T3Adapter('ws://127.0.0.1:' + (server.address() as AddressInfo).port, 'secret-value', (s, m) => {
    statuses.push(s)
    if (m) notices.push(m)
  })
  t.after(async () => { adapter.disconnect(); await new Promise<void>(resolve => server.close(() => resolve())) })
  adapter.connect()
  await until(() => statuses.includes('error'))
  assert.match(notices.at(-1)!, /bearer session token/)
  assert.ok(!notices.join(' ').includes('secret-value'))
})

test('an unanswered heartbeat reconnects, with backoff capped at fifteen seconds', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const delays: number[] = []
  const retryTimers = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    delays.push(ms)
    return retryTimers(callback, ms, ...args)
  })
  let tick: (() => void) | undefined
  const intervals = globalThis.setInterval
  t.mock.method(globalThis, 'setInterval', (callback: () => void, ms: number) => {
    if (ms === 15_000) tick = callback
    return intervals(callback, ms)
  })
  const statuses: string[] = []
  let pings = 0
  server.on('connection', peer => peer.on('message', frame => {
    if (JSON.parse(frame.toString())._tag === 'Ping') pings++
  }))
  const transport = new ReconnectingSocket({
    endpoint: 'ws://127.0.0.1:' + (server.address() as AddressInfo).port, onMessage: () => {},
    onStatus: status => statuses.push(status), heartbeat: () => { transport.send({ _tag: 'Ping' }) },
  })
  t.after(async () => {
    transport.disconnect()
    server.clients.forEach(peer => peer.terminate())
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  transport.connect()
  await until(() => !!tick)
  tick!()
  await until(() => pings === 1)
  tick!()
  assert.equal(statuses.at(-1), 'reconnecting')
  assert.equal(delays.at(-1), 1000)
  for (const expected of [2000, 4000, 8000, 15000, 15000]) {
    transport.retryConnection('Server still unavailable.')
    assert.equal(delays.at(-1), expected)
  }
})
