import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { once, on } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'
import { evaluateDecisionCard } from './decisionEvaluator.mjs'

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-attention-'))
  let bridge
  t.after(async () => {
    await bridge?.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const restart = async () => {
    await bridge?.close()
    bridge = await startBridge({ dataDir, port: 0, origins: 'https://showcase.example' })
  }
  const request = async (path, method = 'GET', body, origin) => {
    const headers = { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}) }
    const result = await fetch('http://127.0.0.1:' + bridge.port + '/api/attention/' + path, {
      method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: result.status, body: await result.json() }
  }
  const post = (path, body, signal) => fetch('http://127.0.0.1:' + bridge.port + '/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  })
  const desk = async () => {
    const socket = new WebSocket('ws://127.0.0.1:' + bridge.port + '/ws')
    const frames = on(socket, 'message')
    await once(socket, 'open')
    const send = body => socket.send(JSON.stringify(body))
    send({ type: 'attention.subscribe' })
    const next = async (predicate) => {
      for (;;) {
        const { value, done } = await frames.next()
        if (done) throw new Error('Bridge closed before sending an expected frame.')
        const frame = JSON.parse(value[0])
        if (predicate(frame)) return frame
      }
    }
    return { send, next }
  }
  await restart()
  return { dataDir, request, desk, post, restart }
}

test('two contract versions survive a Bridge restart with independent immutable history', { timeout: 10000 }, async t => {
  const { dataDir, request, restart } = await fixture(t)
  const url = 'contracts/' + encodeURIComponent('bridge:schema project')
  const first = await request(url, 'PUT', { summary: 'Verify the schema', allowedPaths: ['db/**'], allowSchemaChange: true })
  assert.equal(first.status, 200)
  assert.equal(first.body.contract.version, 1)
  const second = await request(url, 'PUT', { summary: 'Keep the existing schema', allowSchemaChange: false })
  assert.equal(second.body.contract.version, 2)
  assert.deepEqual(second.body.contract.history[0], first.body.contract.history[0])
  assert.deepEqual(second.body.contract.history[1].changedFields, ['summary', 'allowSchemaChange'])
  assert.deepEqual(second.body.contract.allowedPaths, ['db/**'])
  assert.equal(await request('contracts', 'GET', undefined, 'https://showcase.example').then(r => r.status), 403)
  assert.equal(await request(url, 'PUT', { allowSchemaChange: 'true' }).then(r => r.status), 400)
  await restart()
  assert.deepEqual((await request('contracts')).body.contracts, [second.body.contract])
  assert.deepEqual((await request('ledger')).body.events.map(e => [e.type, e.contractVersion]), [
    ['contract_amended', 1], ['contract_amended', 2],
  ])
  assert.ok(JSON.parse(await readFile(join(dataDir, 'intent-contracts.json'), 'utf8')))
  assert.ok((await readdir(dataDir)).every(name => !name.endsWith('.tmp')))
})

test('ledger rolls at 1,000 events, survives restart and pages by stable cursor', { timeout: 30000 }, async t => {
  const { request, restart, dataDir } = await fixture(t)
  for (let index = 0; index < 1003; index += 10) {
    const results = await Promise.all(Array.from({ length: Math.min(10, 1003 - index) }, (_, offset) => {
      const id = index + offset
      return request('ledger', 'POST', {
        id: 'event-' + id, type: 'shield_deferred', source: 't3', sessionKey: 't3:away-session',
        timestamp: 60_000 + Math.floor(id / 2), whileAway: true, projectId: 'project',
      })
    }))
    assert.ok(results.every(result => result.status === 200))
  }
  await restart()
  const { body: ledger } = await request('ledger')
  assert.equal(ledger.events.length, 1000)
  assert.equal(ledger.events[0].cursor, 4)
  assert.equal(ledger.events.at(-1).cursor, 1003)
  assert.ok(ledger.events.every(event => event.projectId === 'project' && event.whileAway))
  const page = (await request('ledger?since=60500&limit=1')).body
  assert.equal(page.events.length, 1)
  const remainder = (await request('ledger?since=60500&cursor=' + page.nextCursor)).body
  assert.deepEqual([...page.events, ...remainder.events].map(e => e.id).sort(), ['event-1000', 'event-1001', 'event-1002'])
  await request('ledger', 'POST', ledger.events.at(-1))
  assert.equal((await request('ledger')).body.events.at(-1).cursor, 1003)
  assert.ok(JSON.parse(await readFile(join(dataDir, 'attention-ledger.json'), 'utf8')))
})

test('an off-desk Bridge approval reevaluates under the amended contract and returns audited adjustment guidance', { timeout: 12000 }, async t => {
  const { request, desk, post, restart } = await fixture(t)
  const socket = await desk()
  await socket.next(frame => frame.type === 'attention_sessions')
  for (let index = 0; index < 6; index++) {
    const response = await post('event', { id: 'session-' + index, provider: 'Hook', status: 'CODING' })
    assert.equal(response.status, index < 4 ? 200 : 202)
  }
  const full = await socket.next(frame => frame.logicalSessions?.length === 6)
  assert.equal(full.logicalSessions.filter(session => session.assigned).length, 4)
  const url = 'contracts/' + encodeURIComponent('bridge:session-5')
  await request(url, 'PUT', { summary: 'Fix the account view', allowedPaths: ['src/**'] })
  const awaiting = post('approval/request', { id: 'session-5', provider: 'Hook', command: 'Edit src/account.ts',
    summary: 'Patch the account view', paths: ['src/account.ts'], action: 'edit' })
  const pending = await socket.next(frame => frame.logicalSessions?.some(session => session.pendingApproval))
  const approval = pending.logicalSessions.find(session => session.id === 'session-5').pendingApproval
  assert.equal(approval.decisionCard.intentStatus, 'aligned')
  assert.equal(approval.decisionCard.contractVersion, 1)
  assert.ok(approval.expiresAt > approval.requestedAt)
  assert.deepEqual(approval.paths, ['src/account.ts'])
  const amend = await request(url, 'PUT', { forbiddenPaths: ['src/account.ts'] })
  assert.equal(amend.body.reevaluated[0].intentStatus, 'scope_conflict')
  assert.equal(amend.body.reevaluated[0].reevaluatedFromVersion, 1)
  assert.equal(amend.body.reevaluated[0].contractVersion, 2)
  await socket.next(frame => frame.logicalSessions?.some(session => session.pendingApproval?.decisionCard.contractVersion === 2))
  const guidance = 'Use the existing public interface.'
  socket.send({ type: 'abort', id: 'adjust-5', slotId: 'session-5', approvalId: approval.id, actor: 'desk', guidance })
  const receipt = await socket.next(frame => frame.type === 'control.response' && frame.id === 'adjust-5')
  assert.equal(receipt.status, 200)
  assert.equal(receipt.body.guidance, guidance)
  assert.deepEqual(await (await awaiting).json(), { decision: 'abort', approvalId: approval.id, guidance })
  await restart()
  const events = (await request('ledger')).body.events.filter(event => event.approvalId === approval.id)
  assert.deepEqual(events.map(event => event.type), ['approval_requested', 'decision_adjusted'])
  assert.equal(events[1].guidance, guidance)
  assert.equal(events[1].actor, 'desk')
  assert.equal(events[1].contractVersion, 2)
})

test('native evaluator requires matching and complete evidence before alignment', () => {
  const scope = { summary: 'Edit the account form', allowedPaths: ['src/**'], version: 1 }
  const input = { id: 'gate', summary: 'Review the edit' }
  for (const request of [
    { command: 'Apply patch' },
    { command: 'Edit file' },
    { command: 'Shell · git status | Write-Output', paths: ['src/account.ts'] },
    { command: 'Shell · python -c "import os"', paths: ['src/account.ts'] },
  ]) {
    const card = evaluateDecisionCard({ ...input, ...request }, scope)
    assert.equal(card.intentStatus, 'uncertain', request.command)
    assert.ok(['inspect', 'adjust'].includes(card.recommendedAction))
  }
  assert.equal(evaluateDecisionCard({ ...input, command: 'Edit src/account.ts' }, scope).intentStatus, 'aligned')
  assert.equal(evaluateDecisionCard({ ...input, command: 'git push --force | Write-Output' }, scope).intentStatus, 'high_risk')
  assert.equal(evaluateDecisionCard({ ...input, command: 'git push' }, { ...scope, allowGitPush: true }).intentStatus, 'uncertain')
})

test('Bridge records routine approvals and task completions deferred during Focus without a desk subscriber', { timeout: 10000 }, async t => {
  const { request, post } = await fixture(t)
  assert.equal((await post('focus/start', { durationSec: 1500, suppressNonUrgentAlerts: true })).status, 200)
  const routine = { provider: 'Hook', id: 'routine-focus', summary: 'Review the account form', command: 'Edit src/account.ts' }
  const controller = new AbortController()
  const waiting = post('approval/request', { ...routine, timeoutMs: 120000 }, controller.signal)
  t.after(() => controller.abort())
  void waiting.catch(() => {})
  const completed = { provider: 'Hook', id: 'delivered-focus', taskLabel: 'Update documentation' }
  await post('event', { ...completed, status: 'CODING' })
  await post('event', { ...completed, status: 'COMPLETED' })
  let events = (await request('ledger')).body.events
  for (let attempt = 0; attempt < 20 && !events.some(event => event.type === 'approval_requested'); attempt++) {
    await delay(10)
    events = (await request('ledger')).body.events
  }
  const deferred = events.filter(event => event.type === 'shield_deferred')
  assert.equal(deferred.find(event => event.sessionKey === 'bridge:routine-focus')?.intentStatus, 'aligned')
  assert.equal(deferred.find(event => event.sessionKey === 'bridge:delivered-focus')?.summary, 'Update documentation')
  assert.ok(events.some(event => event.type === 'task_completed' && event.sessionKey === 'bridge:delivered-focus'))
  controller.abort()
})
