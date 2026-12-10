import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { requestApproval } from './shared/bridgeClient.mjs'

const approval = { provider: 'Test', sessionId: 'lifecycle', command: 'Test', summary: 'Test the local decision' }

test('a short approval deadline also bounds a health probe that never responds', async t => {
  const silent = createServer(() => {})
  silent.listen(0, '127.0.0.1')
  await once(silent, 'listening')
  t.after(() => { silent.closeAllConnections(); return new Promise(resolve => silent.close(resolve)) })
  const start = performance.now()
  assert.equal(await requestApproval(approval, { bridgeUrl: 'http://127.0.0.1:' + silent.address().port, timeoutMs: 40 }), undefined)
  assert.ok(performance.now() - start < 300)
})

test('graceful bridge shutdown leaves the native permission question unanswered', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-bridge-client-'))
  const bridge = await startBridge({ port: 0, dataDir })
  t.after(async () => {
    await bridge.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const socket = new WebSocket('ws://127.0.0.1:' + bridge.port + '/ws')
  const received = new Promise(resolve => socket.on('message', raw => {
    const frame = JSON.parse(raw)
    if (frame.slot?.pendingApproval) resolve()
  }))
  await once(socket, 'open')
  t.after(() => socket.terminate())
  const result = requestApproval(approval, { bridgeUrl: 'http://127.0.0.1:' + bridge.port, timeoutMs: 2000 })
  await received
  await bridge.close()
  assert.equal(await result, undefined)
})
