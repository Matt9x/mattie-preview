import assert from 'node:assert/strict'
import { once, on } from 'node:events'
import { get } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import WebSocket from 'ws'
import { startBridge } from './mattie-bridge.mjs'

async function fixture(t, options = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'mattie-bridge-'))
  const server = await startBridge({ port: 0, ...options, dataDir })
  t.after(async () => {
    await server.close()
    if (!options.dataDir) await rm(dataDir, { recursive: true, force: true })
  })
  const http = 'http://127.0.0.1:' + server.port
  async function connect(origin) {
    const socket = new WebSocket('ws://127.0.0.1:' + server.port + '/ws', { origin })
    const messages = on(socket, 'message')
    await once(socket, 'open')
    const next = async () => {
      let frame
      do { frame = JSON.parse((await messages.next()).value[0].toString()) } while (frame.type === 'leases')
      return frame
    }
    const send = body => socket.send(JSON.stringify(body))
    return { socket, next, send, snapshot: await next() }
  }
  const post = (path, body, options = {}) => fetch(http + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...options,
  })
  return { server, http, post, connect }
}

const agent = { slotIndex: 2, id: 'session-X', name: 'Schema patch', provider: 'Hook' }
const diff = { path: 'schema.sql', lines: ['@@ -1 +1 @@', '-old', '+new'] }
const request = { ...agent, command: 'apply migration', summary: 'Approve the schema patch?', diff }

test('managed bridge releases the workbench and loopback listener when its ownership pipe closes', { timeout: 15_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-bridge-managed-'))
  const child = spawn(process.execPath, [fileURLToPath(new URL('./mattie-bridge.mjs', import.meta.url)), '--desktop-managed'], {
    env: { ...process.env, MATTIE_DATA_DIR: dataDir, MATTIE_BRIDGE_PORT: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const exit = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exit
    await rm(dataDir, { recursive: true, force: true })
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.resume()
  let port
  for (let i = 0; i < 200 && !port && child.exitCode === null; i++) {
    await delay(25)
    port = output.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1]
  }
  assert.ok(port, 'managed bridge started')
  const health = 'http://127.0.0.1:' + port + '/health'
  assert.equal((await fetch(health)).headers.get('x-mattie-bridge'), '1')
  child.stdin.end()
  assert.deepEqual(await exit, [0, null])
  await assert.rejects(fetch(health))
})

test('daily routes use isolated storage and focus snapshots stay local across HTTP and WS', { timeout: 10_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-bridge-daily-'))
  const server = await startBridge({ port: 0, dataDir, origins: 'https://showcase.example' })
  t.after(async () => {
    await server.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const http = 'http://127.0.0.1:' + server.port
  const denied = { headers: { Origin: 'https://showcase.example' } }
  for (const path of ['/api/knowledge/status', '/api/planning/today', '/api/focus/state']) {
    assert.equal((await fetch(http + path, denied)).status, 403)
    assert.equal((await fetch(http + path)).status, 200)
  }
  const socket = new WebSocket(http.replace('http:', 'ws:') + '/ws', { origin: 'http://localhost:5173' })
  const frames = on(socket, 'message')
  await once(socket, 'open')
  const focus = async () => {
    for await (const [raw] of frames) {
      const frame = JSON.parse(raw)
      if (frame.type === 'focus_state') return frame.state
    }
  }
  const nextFocus = focus()
  socket.send(JSON.stringify({ type: 'focus.subscribe' }))
  assert.equal((await nextFocus).phase, 'idle')
  const update = on(socket, 'message')
  const response = await fetch(http + '/api/focus/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ durationSec: 1500 }),
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).phase, 'focus')
  assert.equal(JSON.parse((await update.next()).value[0]).state.phase, 'focus')
  await update.return()
  socket.close()
})

test('posts an edit, restores a pending approval on reconnect, and releases the HTTP hook exactly once', { timeout: 10_000 }, async t => {
  const { connect, post, http } = await fixture(t)
  const first = await connect('http://localhost:5173')
  assert.equal(first.snapshot.type, 'snapshot')
  assert.equal(first.snapshot.slots.length, 4)
  assert.equal((await post('/api/event', { ...agent, status: 'CODING', progress: 0.5, log: 'Prepared migration.', diff })).status, 200)
  const edit = await first.next()
  assert.equal(edit.slot.id, agent.id)
  assert.deepEqual(edit.slot.diff, diff)
  assert.equal(edit.entry.message, 'Prepared migration.')
  assert.deepEqual(await (await fetch(http + '/health')).json(), { ok: true, connectedClients: 1, activeSlots: 1,
    queuedCount: 0, activeProviders: ['Hook'] })

  let resolved = false
  const result = post('/api/approval/request', request).then(async response => { resolved = true; return response.json() })
  const pending = await first.next()
  const approvalId = pending.slot.pendingApproval.id
  assert.equal(pending.slot.status, 'NEEDS_APPROVAL')
  assert.notEqual(approvalId, agent.id)
  assert.equal(resolved, false)
  first.socket.close()
  await once(first.socket, 'close')
  const second = await connect()
  assert.equal(second.snapshot.slots[2].pendingApproval.id, approvalId)
  assert.equal(second.snapshot.logs.length, 2)
  assert.equal((await post('/api/approval/request', request)).status, 409)
  assert.equal((await post('/api/event', { ...agent, status: 'COMPLETED' })).status, 409)
  second.send({ type: 'approve', approvalId })
  assert.deepEqual(await result, { decision: 'approve', approvalId })
  assert.equal((await second.next()).slot.status, 'TOOL_EXEC')

  const nextResult = post('/api/approval/request', request)
  const nextId = (await second.next()).slot.pendingApproval.id
  assert.notEqual(nextId, approvalId)
  second.send({ type: 'approve', approvalId })
  assert.equal((await second.next()).type, 'error')
  second.send({ type: 'abort', slotId: agent.id })
  assert.equal((await second.next()).type, 'error')
  second.send({ type: 'abort', approvalId: nextId, slotId: agent.id })
  assert.deepEqual(await (await nextResult).json(), { decision: 'abort', approvalId: nextId })
  assert.equal((await second.next()).slot.status, 'IDLE')
})

test('expires waits, clears disconnected hook requests and settles remaining hooks on shutdown', { timeout: 10_000 }, async t => {
  const { connect, post, server } = await fixture(t)
  const desk = await connect()
  const timeout = post('/api/approval/request', { ...request, timeoutMs: 50 })
  const timedId = (await desk.next()).slot.pendingApproval.id
  assert.deepEqual(await (await timeout).json(), { decision: 'timeout', approvalId: timedId })
  assert.equal((await desk.next()).slot.status, 'IDLE')
  const abort = new AbortController()
  const dropped = post('/api/approval/request', request, { signal: abort.signal })
  assert.equal((await desk.next()).slot.status, 'NEEDS_APPROVAL')
  abort.abort()
  await assert.rejects(dropped, { name: 'AbortError' })
  assert.equal((await desk.next()).slot.pendingApproval, undefined)
  const onClose = post('/api/approval/request', request)
  const pendingId = (await desk.next()).slot.pendingApproval.id
  const closing = server.close()
  assert.deepEqual(await (await onClose).json(), { decision: 'abort', approvalId: pendingId, reason: 'shutdown' })
  await closing
})

test('validates event bodies, local origins, ID ownership and normal desk controls', { timeout: 10_000 }, async t => {
  const { connect, post, http } = await fixture(t, { origins: 'https://showcase.example' })
  const desk = await connect('https://showcase.example')
  assert.equal(desk.snapshot.type, 'snapshot')
  await assert.rejects(connect('https://other.example'), /403/)
  const otherOrigin = await fetch(http + '/health', { headers: { Origin: 'https://other.example' } })
  assert.equal(otherOrigin.status, 403)
  const badHost = await new Promise((resolve, reject) => {
    get(http + '/health', { headers: { Host: 'unrelated.example' } }, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject)
  })
  assert.equal(badHost, 403)
  const invalid = [
    { ...agent, slotIndex: -1, status: 'CODING' }, { ...agent, slotIndex: 4, status: 'CODING' },
    { ...agent, status: 'UNKNOWN' }, { ...agent, status: 'NEEDS_APPROVAL' },
    { ...agent, status: 'CODING', progress: 1.1 }, { ...agent, status: 'CODING', diff: [] },
  ]
  for (const body of invalid) assert.equal((await post('/api/event', body)).status, 400)
  assert.equal((await post('/api/event', { log: 'a'.repeat(65536) })).status, 413)
  await post('/api/event', { ...agent, status: 'CODING' })
  await desk.next()
  assert.equal((await post('/api/event', { ...agent, slotIndex: 0, status: 'CODING' })).status, 409)
  for (const expected of [true, false]) {
    desk.send({ type: 'pause', slotId: agent.id })
    assert.equal((await desk.next()).paused, expected)
  }
  desk.send({ type: 'abort', slotId: agent.id })
  assert.equal((await desk.next()).slot.status, 'IDLE')
  desk.send({ type: 'ping' })
  assert.deepEqual(await desk.next(), { type: 'pong' })
})

test('Bridge publishes the scoped decision card and returns adjustment guidance to the waiting hook', { timeout: 10_000 }, async t => {
  const { connect, post, http } = await fixture(t, { origins: 'https://showcase.example' })
  const desk = await connect('http://localhost:5173')
  const intentScope = { summary: 'Refactor the interface', allowedPaths: ['src/ui/**'] }
  await post('/api/event', { ...agent, status: 'CODING', log: 'Preparing the change.' })
  await desk.next()
  const scopeBody = { slotId: agent.id, intentScope }
  const put = options => fetch(http + '/api/attention/scope', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...options }, body: JSON.stringify(scopeBody),
  })
  assert.equal((await put({ Origin: 'https://showcase.example' })).status, 403)
  desk.send({ type:'workbench.request', id:'scope-request', method:'PUT', path:'/api/attention/scope', body:scopeBody })
  assert.deepEqual((await desk.next()).slot.intentScope.allowedPaths, intentScope.allowedPaths)
  assert.equal((await desk.next()).status, 200)
  const result = post('/api/approval/request', { ...request, paths: ['migrations/004_tickets.sql'] })
  const { slot:{ pendingApproval } } = await desk.next()
  assert.equal(pendingApproval.decisionCard.slotIndex, 2)
  assert.equal(pendingApproval.decisionCard.intentStatus, 'scope_conflict')
  assert.match(pendingApproval.decisionCard.intentReason, /migrations\/004_tickets\.sql/)
  const guidance = 'Use an application-layer fix.'
  desk.send({ type:'abort', slotId:agent.id, approvalId:pendingApproval.id, guidance })
  assert.deepEqual(await (await result).json(), { decision:'abort', approvalId:pendingApproval.id, guidance })
  assert.equal((await desk.next()).slot.pendingApproval, undefined)
})
