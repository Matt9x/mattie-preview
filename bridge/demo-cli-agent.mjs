import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { postEvent, requestApproval } from '../connectors/shared/bridgeClient.mjs'

const port = Number(process.env.MATTIE_BRIDGE_PORT ?? 4190)
const endpoint = 'http://127.0.0.1:' + port
const shutdown = new AbortController()
const live = new Map()
const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws')
socket.on('error', () => shutdown.abort())
socket.on('close', () => shutdown.abort())
socket.on('message', raw => {
  const message = JSON.parse(raw.toString())
  if (message.type === 'slot') live.set(message.slot.id, { status: message.slot.status, paused: message.paused })
})

async function simulate(agent) {
  const identity = { slotIndex: agent.slotIndex, id: randomUUID(), name: agent.name, provider: agent.provider }
  const client = { bridgeUrl: endpoint, signal: shutdown.signal }
  async function event(status, progress, log, diff) {
    const reply = await postEvent({ ...identity, taskLabel: agent.task, status, progress, log, diff }, client)
    if (!reply?.ok) throw new Error('Bridge did not accept the demo event.')
  }
  async function nextStep() {
    await sleep(850, undefined, { signal: shutdown.signal })
    // Agent hooks that support pause/abort can observe the same WS state as the desk.
    while (live.get(identity.id)?.paused) await sleep(150, undefined, { signal: shutdown.signal })
    return live.get(identity.id)?.status !== 'IDLE'
  }

  await event('THINKING', 0.1, agent.start)
  if (!await nextStep()) return
  await event('CODING', 0.45, agent.edit, agent.diff)
  if (!await nextStep()) return
  console.log('Slot', agent.slotIndex + 1, 'waiting for the desk:', agent.summary)
  const decision = await requestApproval({ ...identity,
    command: agent.command, summary: agent.summary, diff: agent.diff }, { ...client, timeoutMs: 120_000 })
  console.log('Slot', agent.slotIndex + 1, 'decision:', decision ?? 'no decision')
  if (decision !== 'approve') return
  await event('TOOL_EXEC', 0.8, agent.check)
  if (!await nextStep()) return
  await event('COMPLETED', 1, agent.done)
}

try {
  await once(socket, 'open')
  console.log('Select Local Bridge in Mattie. Use the physical keys to control either slot.')
  await Promise.all([
    simulate({ slotIndex: 0, name: 'Event migration', provider: 'Codex CLI', task: 'Index event history',
      start: 'Read the event-store schema and migration order.', edit: 'Prepared index for ordered replay.',
      diff: { path: 'migrations/004_agent_events.sql', lines: ['@@ -4,1 +4,1 @@', '-CREATE INDEX by_slot ON events(slot_id);', '+CREATE INDEX by_slot_seq ON events(slot_id, seq);'] },
      command: 'apply migration 004', summary: 'Apply the demo migration to the sample event store?',
      check: 'Simulated migration verified against 320 sample rows.', done: 'Replay index validated.' }),
    simulate({ slotIndex: 1, name: 'Replay tests', provider: 'Claude Code', task: 'Cover deterministic replay',
      start: 'Read the replay fixture and current snapshot.', edit: 'Added a regression assertion for the first replayed event.',
      diff: { path: 'tests/replay.test.ts', lines: ['@@ -8,1 +8,2 @@', ' const replay = await readSession();', '+expect(replay[0].seq).toBe(1);'] },
      command: 'update sample replay snapshot', summary: 'Accept the updated demo snapshot?',
      check: 'Simulated replay completed in sequence order.', done: 'Replay assertions passed.' }),
  ])
} catch (error) {
  console.error('Demo stopped:', error.message, 'Start the local server with npm run bridge.')
  process.exitCode = 1
} finally {
  shutdown.abort()
  socket.close()
}
