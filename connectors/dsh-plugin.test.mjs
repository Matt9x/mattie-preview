import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import WebSocket from 'ws'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { apply } from './dsh-plugin-mattie/index.mjs'
import { HarnessSimulator } from './dsh-plugin-mattie/simulator.mjs'

async function until(predicate) {
  const end = Date.now() + 3000
  while (Date.now() < end) {
    const match = predicate()
    if (match) return match
    await delay(5)
  }
  assert.fail('Expected bridge frame did not arrive')
}

async function testBridge(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-dsh-'))
  const bridge = await startBridge({ port: 0, dataDir })
  t.after(async () => {
    await bridge.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return bridge
}

test('Cordis session events and approval waterfall drive a real Mattie slot', async t => {
  const bridge = await testBridge(t)
  const url = 'http://127.0.0.1:' + bridge.port
  const desk = new WebSocket(url.replace('http:', 'ws:') + '/ws')
  const slots = []
  desk.on('message', raw => {
    const frame = JSON.parse(raw)
    if (frame.type === 'slot') slots.push(frame.slot)
  })
  await once(desk, 'open')
  t.after(() => desk.terminate())
  const ctx = new HarnessSimulator()
  const dispose = apply(ctx, { bridgeUrl: url, approvals: true })
  t.after(dispose)
  ctx.publish('turn/start')
  await until(() => slots.find(s => s.status === 'THINKING'))
  ctx.publish('tool/call', { callId: 'c', name: 'edit_file', arguments: JSON.stringify({
    file_path: 'test.txt', old_string: 'before', new_string: 'after',
  }) })
  const edit = await until(() => slots.find(s => s.status === 'CODING'))
  assert.equal(edit.provider, 'DeepSeek Harness')
  assert.ok(edit.diff.lines.includes('+after'))
  const decision = ctx.approval('edit_file', 'c', () => assert.fail('Approval was claimed by Mattie'))
  const ask = await until(() => slots.find(s => s.status === 'NEEDS_APPROVAL'))
  desk.send(JSON.stringify({ type: 'approve', approvalId: ask.pendingApproval.id, slotId: ask.id }))
  assert.equal(await decision, 'allowed-once')
  ctx.publish('tool/result', { message: { callId: 'c' } })
  ctx.publish('turn/end')
  await until(() => slots.find(s => s.status === 'COMPLETED'))
  assert.equal(new Set(slots.map(s => s.slotIndex)).size, 1)
  const declined = ctx.approval('bash', 'd')
  const second = await until(() => slots.find(s => s.pendingApproval && s.pendingApproval.id !== ask.pendingApproval.id))
  desk.send(JSON.stringify({ type: 'abort', approvalId: second.pendingApproval.id, slotId: second.id }))
  assert.equal(await declined, 'rejected')
})

test('offline or opt-out approvals delegate to native Cordis; disposal removes listeners', async t => {
  const bridge = await testBridge(t)
  const bridgeUrl = 'http://127.0.0.1:' + bridge.port
  await bridge.close()
  for (const approvals of [true, false]) {
    const ctx = new HarnessSimulator()
    const dispose = apply(ctx, { approvals, bridgeUrl, events: { session: 'new/session' } })
    const begin = performance.now()
    assert.equal(await ctx.approval('bash', 'f', () => 'native decision'), 'native decision')
    assert.ok(performance.now() - begin < 500)
    assert.equal(ctx.listenerCount('session/event'), 0)
    assert.equal(ctx.listenerCount('new/session'), 1)
    let delegated = 0
    ctx.emit('agent/request-error', { agent: { session: ctx.session } }, () => ++delegated)
    assert.equal(delegated, 1)
    dispose()
    assert.equal(ctx.eventNames().length, 0)
  }
})
