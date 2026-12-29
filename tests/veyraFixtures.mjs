import assert from 'node:assert/strict'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { projectionPath } from '../bridge/veyraProjection.mjs'

const directory = process.env.MATTIE_VEYRA_FIXTURES
const v2Directory = process.env.MATTIE_VEYRA_FIXTURES_V2 ?? (directory && join(directory,'../fixtures-v2'))
export const sharedV2 = { skip: !v2Directory && 'Set MATTIE_VEYRA_FIXTURES_V2 to handoff/fixtures-v2' }
const v3Directory = process.env.MATTIE_VEYRA_FIXTURES_V3 ?? (directory && join(directory,'../fixtures-v3'))
export const sharedV3 = { skip: !v3Directory && 'Set MATTIE_VEYRA_FIXTURES_V3 to handoff/fixtures-v3' }
export const fixtureV3 = async name => JSON.parse(await readFile(join(v3Directory,name + '.json'),'utf8'))
export const fixtureV2 = async name => {
  const data = await readFile(join(v2Directory,name + '.json'),'utf8')
  if (name === 'handshake-v2-valid') return JSON.parse(data)
  return JSON.parse(data, (field,value) => field === 'protocol' && value === 2 ? 3 : value)
}
export const shared = { skip: !directory && 'Set MATTIE_VEYRA_FIXTURES to the shared handoff/fixtures directory' }
// Exercise the frozen v1 read-only payloads in the v3 envelope. No v1 peer is negotiated.
export const fixture = async name => {
  const raw = JSON.parse(await readFile(join(directory, name + '.json'), 'utf8'))
  if (raw.type === 'projection.snapshot') raw.protocol = 3
  if (raw.states) for (const state of Object.values(raw.states)) state.protocol = 3
  for (const item of raw.cases ?? []) if (item.payload?.type === 'projection.snapshot') item.payload.protocol = 3
  return raw
}

export async function until(read, timeout = 5000) {
  const end = Date.now() + timeout
  do {
    const result = await read()
    if (result) return result
    await delay(10)
  } while (Date.now() < end)
  assert.fail('Timed out waiting for projection')
}

export function dial(t, url, options = {}) {
  const socket = new WebSocket(url, { perMessageDeflate: false, ...options })
  const frames = []
  const closed = new Promise(resolve => socket.once('close', resolve))
  socket.on('message', raw => frames.push(JSON.parse(raw)))
  socket.on('error', () => {})
  t.after(() => socket.terminate())
  return {
    socket, frames, closed,
    send(frame) { socket.send(JSON.stringify(frame)) },
    wait(type, predicate = () => true) { return until(() => frames.find(f => f.type === type && predicate(f))) },
  }
}

export async function start(t, options = {}, enabled = true) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-projection-'))
  const key = randomBytes(32).toString('hex')
  const desktopInput = new PassThrough()
  if (enabled) process.env.MATTIE_VEYRA_PROJECTION_SECRET = key
  const server = await startBridge({ port: 0, dataDir, desktopInput, initializeWorkbench: false, ...options })
  t.after(async () => {
    try { await server.close() } finally {
      desktopInput.destroy()
      await rm(dataDir, { recursive: true, force: true })
    }
  })
  const host = '127.0.0.1:' + server.port
  return {
    dataDir, key, server, desktopInput,
    url: 'ws://' + host + projectionPath, deskUrl: 'ws://' + host + '/ws',
    request: (path, body) => fetch('http://' + host + path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  }
}

export async function authenticatePeer(t, bridge, { origin = 'veyra:1234567890abcdef', epoch = 1000, reject, requested = ['projection.read'] } = {}) {
  const peer = dial(t, bridge.url)
  const ch = await peer.wait('projection.challenge')
  const clientNonce = randomBytes(16).toString('hex')
  const sign = (...fields) => createHmac('sha256', bridge.key).update(fields.join('\n')).digest('hex')
  assert.equal(ch.protocol,3)
  const capabilities = ch.capabilities.filter(cap => requested.includes(cap))
  const csv = capabilities.join(',')
  peer.send({ type: 'projection.auth', protocol: 3, clientNonce, veyraOrigin: origin, veyraEpoch: epoch,
    capabilities, clientProof: sign('veyra-to-mattie', 3, ch.bridgeNonce, clientNonce, origin, epoch, csv) })
  if (reject) {
    assert.equal(await peer.closed, reject)
    assert.deepEqual(peer.frames.map(f => f.type), ['projection.challenge'])
    return
  }
  const ready = await peer.wait('projection.ready')
  assert.equal(ready.bridgeOrigin, ch.bridgeOrigin)
  assert.equal(ready.bridgeEpoch, ch.bridgeEpoch)
  assert.deepEqual(ready.capabilities, capabilities)
  const expected = sign('mattie-to-veyra', 3, clientNonce, ch.bridgeNonce, ch.bridgeOrigin, ch.bridgeEpoch, csv)
  assert.ok(timingSafeEqual(Buffer.from(expected), Buffer.from(ready.serverProof)))
  const initial = await peer.wait('projection.snapshot')
  assert.equal(initial.origin, ch.bridgeOrigin)
  assert.equal(initial.epoch, ch.bridgeEpoch)
  assert.deepEqual(peer.frames.slice(0, 3).map(f => f.type), ['projection.challenge', 'projection.ready', 'projection.snapshot'])
  const frame = seq => ({ type: 'projection.snapshot', protocol: 3, direction: 'veyra_to_mattie',
    origin, epoch, seq, observedAt: new Date().toISOString(), availability: 'online', mode: 'demo', tasks: [] })
  return { ...peer, initial, frame }
}

export async function designate(t, bridge) {
  const desk = dial(t, bridge.deskUrl, { origin: 'http://tauri.localhost' })
  const { deskChallenge } = await desk.wait('snapshot')
  assert.ok(deskChallenge)
  desk.send({ type: 'attention.subscribe' })
  bridge.desktopInput.write(deskChallenge + '\n')
  await desk.wait('desk.designated')
  return desk
}
