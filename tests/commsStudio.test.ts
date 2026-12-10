import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WebSocket, WebSocketServer } from 'ws'
import { resetDeskSession, useDeskStore } from '../src/core/deskStore'
import { createLiveComms } from '../src/ui/comms/commsClient'
import { extractMentions, matchMentions, mentionAtCaret } from '../src/ui/comms/commsMentions'
import { createCommsSandbox } from '../src/ui/comms/commsSandbox'
import type { CommsClient, CommsMessage } from '../src/ui/comms/commsTypes'
import { MessageContent, parseMessageBlocks } from '../src/ui/comms/MessageContent'

async function until(check: () => boolean, reason: string | (() => string)) {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await wait(5)
  }
  assert.fail(typeof reason === 'function' ? reason() : reason)
}

function roomIdle(client: CommsClient, roomId: string) {
  return until(() => !client.snapshot().activeRoomRuns.some(run => run.roomId === roomId), `Room ${roomId} did not finish.`)
}

test('Comms autocomplete matches room members, names and @all without treating email as a mention', () => {
  assert.deepEqual(extractMentions('@Codex, @claude and @CODEX. mail@dsh.com @all @zcode @claudex', ['codex', 'claude', 'dsh']),
    ['codex', 'claude', 'all'])
  assert.deepEqual(matchMentions('@co', ['claude', 'codex', 'dsh']), ['codex'])
  assert.deepEqual(matchMentions('dee', ['dsh']), ['dsh'])
  assert.deepEqual(matchMentions('', ['codex']), ['codex', 'all'])
  assert.deepEqual(matchMentions('al', ['codex'], false), [])
  assert.deepEqual(mentionAtCaret('Ask @codex now', 7), { start: 4, end: 10, query: 'co' })
  assert.equal(mentionAtCaret('mail@co', 7), null)
})

test('sandbox workspace rooms retain remote target and snapshot settings', async () => {
  const client = createCommsSandbox()
  const roomId = 'coursework-lab'
  await client.updateRoom(roomId, { executionTarget: 'instabox', snapshotBeforeRun: true })
  assert.equal(client.snapshot().rooms.find(room => room.id === roomId)?.executionTarget, 'instabox')
  assert.equal(client.snapshot().rooms.find(room => room.id === roomId)?.snapshotBeforeRun, true)
  const local = await client.updateRoom(roomId, { executionTarget: 'local', snapshotBeforeRun: false })
  assert.equal(local.executionTarget, 'local')
  assert.equal(local.snapshotBeforeRun, false)
})

test('formatted Comms messages escape HTML in paragraphs, lists, inline code and fenced code', () => {
  const value = '<script>alert(1)</script> @codex\n\n- `<img src=x onerror=alert(1)>`\n- <a href="javascript:alert(1)">work</a>\n\n```html\n<script>never execute</script>\n```'
  assert.deepEqual(parseMessageBlocks(value).map(block => block.type), ['paragraph', 'list', 'code'])
  const markup = renderToStaticMarkup(createElement(MessageContent, { content: value }))
  assert.match(markup, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(markup, /class="comms-mention"><span aria-hidden="true"><svg[^>]*data-agent="codex"[^>]*>/)
  assert.match(markup, /<\/svg><\/span>@codex<\/span>/)
  assert.match(markup, /<li><code>&lt;img src=x onerror=alert\(1\)&gt;<\/code><\/li>/)
  assert.match(markup, /&lt;a href=&quot;javascript:alert\(1\)&quot;&gt;work&lt;\/a&gt;/)
  assert.match(markup, /<pre><code>&lt;script&gt;never execute&lt;\/script&gt;<\/code><\/pre>/)
  assert.doesNotMatch(markup, /<(script|img|a)\b/i)
})

test('sandbox Mode A directs only requested agents and relays quoted context', async t => {
  const client = createCommsSandbox({ delayMs: 30 })
  const roomId = 'research-debate'
  const messages = () => client.snapshot().messages[roomId]
  t.after(async () => { await client.stop(roomId); client.disconnect(); resetDeskSession() })
  client.connect()
  assert.equal(client.snapshot().rooms.filter(room => room.kind === 'dm').length, 6)
  await client.send(roomId, { content: 'Retain this note.' })
  assert.equal(messages().at(-1)?.role, 'system')
  assert.equal(client.snapshot().activeRoomRuns.length, 0)
  assert.equal(client.snapshot().totalUnread, 1)
  await client.markRead(roomId)
  assert.equal(client.snapshot().totalUnread, 0)

  client.watchRoom(roomId)
  await client.send(roomId, { content: '@codex @claude check the baseline; @zcode is outside this room.' })
  await until(() => messages().filter(message => message.status === 'streaming').length === 2, 'Manual targets did not stream in parallel.')
  await roomIdle(client, roomId)
  const responses = messages().slice(-2)
  assert.deepEqual(new Set(responses.map(message => message.senderId)), new Set(['codex', 'claude']))
  assert.equal(client.snapshot().totalUnread, 0)

  await client.relay(roomId, { sourceMessageId: responses[0].id, targetAgent: 'dsh', instruction: 'Review the assumption.' })
  await roomIdle(client, roomId)
  assert.equal(messages().at(-2)?.replyToId, responses[0].id)
  assert.equal(messages().at(-1)?.senderId, 'dsh')
  assert.ok(messages().at(-1)?.content.includes(responses[0].content.slice(0, 80)))
})

test('sandbox Lead sends one peer review within its turn budget and aborts an active turn', async t => {
  const client = createCommsSandbox({ delayMs: 30 })
  const roomId = 'research-debate'
  const messages = () => client.snapshot().messages[roomId]
  const newAgents = (start: number) => messages().slice(start).filter(message => message.role === 'agent')
  t.after(async () => { await client.stop(roomId); client.disconnect(); resetDeskSession() })
  client.connect()
  client.watchRoom(roomId)
  await client.updateRoom(roomId, { leadEnabled: true, maxTurns: 2 })
  const start = messages().length
  await client.send(roomId, { content: 'Implement tests for the baseline.' })
  await roomIdle(client, roomId)
  const coordinated = newAgents(start)
  assert.deepEqual(coordinated.map(message => message.senderId), ['lead', 'codex', 'claude'])
  assert.equal(coordinated[2].replyToId, coordinated[1].id)

  await client.updateRoom(roomId, { maxTurns: 1 })
  const oneTurn = messages().length
  await client.send(roomId, { content: '@all Compare the assumptions.' })
  await roomIdle(client, roomId)
  assert.equal(newAgents(oneTurn).length, 2)

  await client.send(roomId, { content: 'One more check.' })
  await until(() => messages().at(-1)?.status === 'streaming', 'Lead did not start a turn.')
  await client.stop(roomId)
  assert.equal(messages().at(-1)?.status, 'aborted')
  assert.equal(client.snapshot().activeRoomRuns.length, 0)
  await wait(70)
  assert.equal(messages().at(-1)?.status, 'aborted')
})

test('sandbox approval cards and the mock desk use the same approval IDs in both directions', async t => {
  const client = createCommsSandbox({ delayMs: 25 })
  const roomId = 'coursework-lab'
  const latest = () => client.snapshot().messages[roomId].at(-1)
  const approval = () => latest()?.cards?.find(card => card.type === 'approval')
  t.after(async () => { await client.stop(roomId); client.disconnect(); resetDeskSession() })
  client.connect()
  useDeskStore.getState().setDataSource('mock')
  resetDeskSession()

  await client.send(roomId, { content: '@codex preview a workspace change.' })
  await until(() => approval()?.status === 'pending', 'No sandbox approval was shown.')
  const first = approval()!
  const owner = useDeskStore.getState().slots.find(slot => slot.pendingApproval?.id === first.id)
  assert.equal(owner?.status, 'NEEDS_APPROVAL')
  client.disconnect() // The physical approval remains active if the user returns to the desk.
  useDeskStore.getState().approve(first.id)
  await roomIdle(client, roomId)
  assert.equal(approval()?.status, 'approved')
  assert.equal(latest()?.status, 'done')
  assert.deepEqual(latest()?.cards?.map(card => card.type), ['approval', 'diff', 'summary'])
  assert.equal(useDeskStore.getState().slots[owner!.slotIndex].status, 'COMPLETED')

  client.connect()
  await client.send(roomId, { content: '@claude preview another change.' })
  await until(() => approval()?.status === 'pending', 'No second sandbox approval was shown.')
  const second = approval()!
  await client.decideApproval(second.id, 'abort')
  await roomIdle(client, roomId)
  assert.equal(approval()?.status, 'aborted')
  assert.equal(latest()?.status, 'aborted')
  assert.ok(!useDeskStore.getState().slots.some(slot => slot.pendingApproval?.id === second.id))
})

test('adjusting a sandbox desk approval returns guidance to the waiting Comms turn', async t => {
  const client = createCommsSandbox({ delayMs: 25 })
  const roomId = 'coursework-lab'
  const messages = () => client.snapshot().messages[roomId]
  const approval = () => messages().at(-1)?.cards?.find(card => card.type === 'approval')
  t.after(async () => { await client.stop(roomId); client.disconnect(); resetDeskSession() })
  client.connect()
  useDeskStore.getState().setDataSource('mock')
  resetDeskSession()

  await client.send(roomId, { content: '@codex preview a workspace change.' })
  await until(() => approval()?.status === 'pending', 'No sandbox approval was shown.')
  const request = approval()!
  const responseId = messages().at(-1)?.id
  const guidance = 'Keep the acceptance notes in the existing section.'
  await useDeskStore.getState().adjustApproval(request.id, guidance)
  await roomIdle(client, roomId)

  const response = messages().find(message => message.id === responseId)
  assert.equal(response?.status, 'aborted')
  assert.equal(response?.cards?.find(card => card.type === 'approval')?.status, 'aborted')
  assert.equal(messages().at(-1)?.content, guidance)
  assert.equal(messages().at(-1)?.replyToId, responseId)
})

test('live Comms reconciles a streamed delta with a transcript snapshot without duplicating content', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: WebSocket })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const room = createCommsSandbox().snapshot().rooms[0]
  const agentMessage: CommsMessage = {
    id: 'live-message', roomId: room.id, status: 'streaming', role: 'agent', content: 'Ready',
    createdAt: Date.now(), senderId: 'claude', senderName: 'Claude', mentions: [],
  }
  const client = createLiveComms(`ws://127.0.0.1:${address.port}/ws`)
  t.after(() => {
    client.disconnect()
    for (const socket of server.clients) socket.terminate()
    server.close()
    if (previous) Object.defineProperty(globalThis, 'WebSocket', previous)
    else Reflect.deleteProperty(globalThis, 'WebSocket')
  })
  let subscription = false
  server.on('connection', socket => {
    socket.on('message', value => {
      const send = (body: unknown) => socket.send(JSON.stringify(body))
      const frame = JSON.parse(value.toString())
      if (frame.type === 'comms.subscribe') { subscription = true; return }
      if (frame.type !== 'comms.request') return
      const result = (body: unknown) => send({ type: 'comms.response', id: frame.id, status: 200, body })
      if (frame.path === '/api/comms/state') result({ rooms: [room], totalUnread: 0, activeRoomRuns: [] })
      if (frame.path === `/api/comms/rooms/${room.id}/messages`) {
        const stream = (delta: string, offset: number) => send({ type: 'comms_stream', roomId: room.id, messageId: agentMessage.id, delta, offset })
        stream(' now', 5)
        result({ messages: [{ ...agentMessage, content: 'Ready now' }] })
        stream('.', 9)
      }
    })
  })
  client.watchRoom(room.id)
  client.connect()
  await until(() => client.snapshot().messages[room.id]?.[0]?.content === 'Ready now.',
    () => `Live transcript did not merge history and streaming: ${JSON.stringify(client.snapshot())}`)
  assert.ok(subscription)
  assert.equal(client.snapshot().rooms[0].id, room.id)
})
