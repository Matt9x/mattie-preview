import assert from 'node:assert/strict'
import { once, on } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-posture-'))
  const start = () => startBridge({ ...options, dataDir, port: 0 })
  let bridge = await start()
  t.after(async () => {
    await bridge.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const request = async (path, method = 'GET', body) => {
    const response = await fetch('http://127.0.0.1:' + bridge.port + '/api/' + path, {
      method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }
  const subscribe = async () => {
    const socket = new WebSocket('ws://127.0.0.1:' + bridge.port + '/ws')
    const frames = on(socket, 'message', { signal: AbortSignal.timeout(5000) })
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'attention.subscribe' }))
    return { send: message => socket.send(JSON.stringify(message)), async next(predicate) {
      for (;;) {
        const { value, done } = await frames.next()
        if (done) throw new Error('Bridge closed before the expected frame.')
        const frame = JSON.parse(value[0])
        if (predicate(frame)) return frame
      }
    } }
  }
  return { dataDir, request, subscribe, async restart() {
    await bridge.close()
    bridge = await start()
  } }
}

test('GET and PUT persist the attention contract atomically and publish live changes', async t => {
  const { dataDir, request, restart, subscribe } = await fixture(t)
  const { status, body } = await request('attention/contract')
  assert.equal(status, 200)
  assert.equal(body.contract.posture, 'co_pilot')
  assert.equal(body.contract.focusNote, '')
  assert.equal(body.contract.autoDeepWorkOnFocus, true)
  assert.equal(body.contract.cameraGlideOnIntervention, true)
  const desk = await subscribe()
  assert.deepEqual((await desk.next(frame => frame.type === 'attention_contract')).contract, body.contract)
  desk.send({ type: 'workbench.request', id: 'away', method: 'PUT', path: '/api/attention/contract', body: { posture: 'away' } })
  const frame = await desk.next(frame => frame.type === 'attention_contract')
  assert.equal(frame.contract.posture, 'away')
  assert.equal((await desk.next(frame => frame.id === 'away')).status, 200)
  const writes = await Promise.all([
    request('attention/contract', 'PUT', { focusNote: '  Draft chapter three  ' }),
    request('attention/contract', 'PUT', { cameraGlideOnIntervention: false }),
  ])
  assert.ok(writes.every(result => result.status === 200))
  assert.equal((await request('attention/contract', 'PUT', { posture: 'unknown' })).status, 400)
  const persisted = JSON.parse(await readFile(join(dataDir, 'attention-contract.json'), 'utf8'))
  assert.equal(persisted.posture, 'away')
  assert.equal(persisted.focusNote, 'Draft chapter three')
  assert.equal(persisted.cameraGlideOnIntervention, false)
  assert.ok((await readdir(dataDir)).every(name => !name.endsWith('.tmp')))
  await restart()
  assert.deepEqual((await request('attention/contract')).body.contract, persisted)
})

test('Focus posture changes and Away activity are captured by a Bridge without a desk connection', async t => {
  const { request, restart } = await fixture(t)
  assert.equal((await request('attention/contract', 'PUT', { posture: 'away' })).status, 200)
  const work = { id: 'background', provider: 'Hook', taskLabel: 'Update documentation' }
  await request('event', 'POST', { ...work, status: 'CODING', progress: 0.1 })
  await request('event', 'POST', { ...work, status: 'CODING', progress: 0.2 })
  await request('event', 'POST', { ...work, status: 'CODING', progress: 0.2 })
  const focus = await request('focus/start', 'POST', { durationSec: 1500 })
  assert.equal(focus.status, 200)
  assert.ok(Number.isFinite(Date.parse(focus.body.startedAt)))
  const active = (await request('attention/contract')).body.contract
  assert.equal(active.posture, 'deep_work')
  assert.equal(active.previousPostureBeforeFocus, 'away')
  await request('event', 'POST', { ...work, status: 'COMPLETED', progress: 1 })
  await restart()
  assert.equal((await request('focus/state')).body.startedAt, focus.body.startedAt)
  assert.deepEqual((await request('attention/contract')).body.contract, active)
  assert.equal((await request('focus/stop', 'POST', {})).status, 200)
  const restored = (await request('attention/contract')).body.contract
  assert.equal(restored.posture, 'away')
  assert.equal(restored.previousPostureBeforeFocus, undefined)
  let events = []
  for (let attempt = 0; attempt < 20 && events.length < 4; attempt++) {
    if (attempt > 0) await delay(10)
    events = (await request('attention/ledger')).body.events.filter(event => event.sessionKey === 'bridge:background')
  }
  assert.deepEqual(events.map(event => [event.type, event.status, event.whileAway]), [
    ['shield_deferred', 'running', true], ['shield_deferred', 'running', true],
    ['task_completed', undefined, true], ['shield_deferred', 'completed', true],
  ])
})

test('a Focus deadline that elapsed offline restores the prior posture before the Bridge starts serving it', async t => {
  let now = Date.now()
  const { request, restart } = await fixture(t, { planningOptions: { now: () => now, focusTickMs: 60_000 } })
  const focus = await request('focus/start', 'POST', { durationSec: 1, targetRounds: 1 })
  assert.equal(focus.status, 200)
  assert.equal((await request('attention/contract')).body.contract.posture, 'deep_work')
  now += 1001
  await restart()
  assert.equal((await request('attention/contract')).body.contract.posture, 'co_pilot')
  assert.equal((await request('focus/state')).body.phase, 'idle')
})
