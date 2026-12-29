import assert from 'node:assert/strict'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { authenticatePeer, designate, dial, fixture, shared, start, until } from '../tests/veyraFixtures.mjs'
import { authenticate, projectionPath, readProjectionJSON, takeProjectionKey } from './veyraProjection.mjs'
import { isMattieSnapshot, isVeyraSnapshot, newerThan } from './veyraSchema.mjs'
import { agentRuntimeEnv, runProcess } from '../daemon/agentRunner.mjs'

const snapshot = 'projection.snapshot'
const ping = { type: 'projection.ping', protocol: 3, ts: 5 }
const checks = async () => Object.fromEntries((await fixture('negative-cases')).cases.map(item => [item.id, item]))
const options = { timeout: 15_000 }

test('rc2 signatures, exact schema, HTTP mirror, negative ids 1–2, 5–12', shared, async () => {
  const { secret, canonical, messages: { challenge, auth, ready } } = await fixture('handshake-valid')
  const neg = await checks()
  assert.equal(Object.keys(neg).length, 14)
  const key = Buffer.from(secret)
  assert.equal(authenticate(key, challenge, auth), null, 'v1 must not authenticate on the v3 transport')
  const proof = input => createHmac('sha256', key).update(input).digest()
  const verify = (input, actual) => timingSafeEqual(proof(input), Buffer.from(actual, 'hex'))
  assert.ok(verify(canonical.clientProofInput, auth.clientProof))
  assert.ok(verify(canonical.serverProofInput, ready.serverProof))
  assert.ok(verify(canonical.serverProofInput, ready.serverProof) && auth.protocol === 1)
  assert.ok(authenticate(key, challenge, neg.bad_hmac_client_proof.payload) === null)
  assert.ok(!verify(canonical.serverProofInput, neg.bad_hmac_server_proof.payload.serverProof))
  assert.ok(authenticate(key, challenge, { ...auth, capabilities: ['projection.read', 'extra'] }) === null)

  const [online, offline, hidden] = await Promise.all(['online','desk-offline','stage-hidden'].map(
    name => fixture('mattie-to-veyra-' + name)))
  for (const frame of [online, offline, hidden]) assert.ok(isMattieSnapshot(frame))
  assert.deepEqual(online.sessions.map(s => s.bridgeIndex), [0, 1, 2, 3, null])
  assert.equal(online.fleet.runs[0].turn, 2)
  assert.equal(online.fleet.runs[0].pendingCount, online.sessions.filter(s => s.needsDecision).length)
  assert.notEqual(hidden.desk.configuredPosture, hidden.desk.effectivePosture)
  const { states } = await fixture('veyra-http-mattie-state')
  const { type, direction, ...common } = online
  assert.deepEqual(states.connected, { ...common, state: 'connected', readOnly: true })
  for (const name of ['connecting', 'disconnected', 'stale', 'disabled']) {
    assert.equal(states[name].readOnly, true)
    for (const field of ['availability', 'desk', 'fleet']) assert.equal(states[name][field], null)
    assert.deepEqual(states[name].sessions, [])
  }
  const veyra = await fixture('veyra-to-mattie-states')
  assert.ok(isVeyraSnapshot(veyra))
  assert.equal(new Set(veyra.tasks.map(t => t.taskStatus)).size, 12)
  const groups = Object.values(neg)
  for (const [stage, validate] of [['post_auth_mattie_to_veyra', isMattieSnapshot], ['post_auth_veyra_to_mattie', isVeyraSnapshot]]) {
    const samples = groups.filter(item => item.stage === stage)
    assert.equal(samples.length, 3)
    for (const { id, payload } of samples) assert.equal(validate(payload), false, id)
  }
  for (const item of groups.filter(item => item.stage === 'ordering')) assert.ok(!newerThan(item.payload, item.prior))
  assert.ok(!newerThan(online, online))
  assert.ok(!isMattieSnapshot({ ...online, sessions: [{ ...online.sessions[0], bridgeIndex: 4 }] }))
  assert.ok(!isMattieSnapshot({ ...online, sessions: [{ ...online.sessions[0], turn: undefined }] }))
  assert.ok(!isMattieSnapshot({ ...online, desk: { ...online.desk, unexpected: true } }))
  assert.ok(!isVeyraSnapshot({ ...veyra, tasks: [veyra.tasks[0], veyra.tasks[0]] }))
  for (const task of veyra.tasks) {
    assert.ok(!isVeyraSnapshot({ ...veyra, tasks: [{ ...task, needsDecision: !task.needsDecision }] }))
    assert.ok(!isVeyraSnapshot({ ...veyra, tasks: [{ ...task, budget: { ...task.budget, extra: null } }] }))
  }
})

function denied(t, url, headers = {}) {
  const peer = dial(t, url, { headers })
  return new Promise(resolve => peer.socket.once('unexpected-response', (_, response) => {
    response.resume()
    resolve(response.statusCode)
  }))
}

test('projection disabled by default, no route or desk marker', options, async t => {
  const bridge = await start(t, {}, false)
  assert.equal(await denied(t, bridge.url), 403)
  const ordinary = dial(t, bridge.deskUrl, { origin: 'http://tauri.localhost' })
  assert.equal((await ordinary.wait('snapshot')).deskChallenge, undefined)
})

test('rc2 negative ids 3–4, 8–10, 13–14, WebSocket transport and strict JSON', { ...options, ...shared }, async t => {
  const bridge = await start(t)
  const neg = await checks()
  for (const headers of [neg.http_upgrade_with_origin.headers, { Origin: '' }, { Host: 'localhost:1' }]) {
    assert.equal(await denied(t, bridge.url, headers), 403)
  }
  assert.equal(await denied(t, bridge.url + '?q=x'), 403)
  for (const name of ['bad_hmac_client_proof', 'snapshot_before_ready']) {
    const peer = dial(t, bridge.url)
    await peer.wait('projection.challenge')
    peer.send(neg[name].payload)
    assert.equal(await peer.closed, 1008)
    assert.deepEqual(peer.frames.map(f => f.type), ['projection.challenge'])
  }
  for (const name of ['veyra_task_read_only_false','veyra_task_ready_marked_verified','forbidden_field_leak',
    'phase1_forbidden_write_command']) {
    const frame = neg[name].payload
    const peer = await authenticatePeer(t, bridge, { origin: frame.origin, epoch: frame.epoch })
    peer.send(frame)
    assert.equal(await peer.closed, 1008, name)
  }
  for (const { opcode, byteLength, expectedAction } of neg.binary_or_oversized_frame.checks) {
    const peer = await authenticatePeer(t, bridge)
    peer.socket.send(opcode === 'binary' ? Buffer.alloc(byteLength) : JSON.stringify(ping).padEnd(byteLength))
    assert.equal(await peer.closed, Number(expectedAction.split('_')[1]))
  }
  for (const data of ['{"type":"projection.ping","protocol":3,"ts":5,"\\u0074s":5}',
    '{"type":"projection.ping","protocol":3.0,"ts":5}', JSON.stringify({ ...ping, extra: true }),
    ...['pause','abort','workbench.request','comms.request','attention.subscribe','desk.display'].map(type => JSON.stringify({type}))]) {
    const peer = await authenticatePeer(t, bridge)
    peer.socket.send(data)
    assert.equal(await peer.closed, 1008)
  }
  assert.throws(() => readProjectionJSON('{"nested":{"x":1,"x":1}}'))
  assert.deepEqual(readProjectionJSON('{"x":"str\\\"ing","y":{"x":1}}'), {x:'str"ing', y:{x:1}})
  for (const fragmented of [false,true]) {
    const peer = await authenticatePeer(t, bridge)
    const text = JSON.stringify(ping).padEnd(65536)
    if (fragmented) peer.socket.send(text.slice(0,32768), { fin:false })
    peer.socket.send(fragmented ? text.slice(32768) : text)
    assert.equal((await peer.wait('projection.pong')).ts, ping.ts)
    peer.socket.send(text.slice(0,32768), { fin:false })
    peer.socket.send(text.slice(32768) + ' ')
    assert.equal(await peer.closed, 1009)
  }
})

test('handshake deadline sends only a challenge', options, async t => {
  const bridge = await start(t)
  const peer = dial(t, bridge.url)
  assert.equal(await peer.closed, 1008)
  assert.deepEqual(peer.frames.map(f => f.type), ['projection.challenge'])
})

test('RFC 6455 upgrade uses the standard GUID and negotiates no extensions', options, async t => {
  const bridge = await start(t)
  let nonce
  const peer = dial(t, bridge.url, { perMessageDeflate: true, finishRequest(request) {
    nonce = request.getHeader('Sec-WebSocket-Key')
    request.end()
  } })
  const response = await new Promise(resolve => peer.socket.once('upgrade', resolve))
  assert.ok(nonce)
  // Independent of the client's built-in check and the cross-repo mock server.
  const accept = createHash('sha1').update(nonce + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  assert.equal(response.statusCode, 101)
  assert.ok(response.headers['sec-websocket-accept'] === accept)
  assert.equal(response.headers['sec-websocket-extensions'], undefined)
  await peer.wait('projection.challenge')
})

test('a Comms opening failure is distinct from an idle or unopened instance, no retry by observation', options, async t => {
  const bridge = await start(t)
  const file = join(bridge.dataDir, 'comms.json')
  await writeFile(file, '{')
  const peer = await authenticatePeer(t,bridge)
  assert.equal(peer.initial.fleet.state, 'uninitialized')
  assert.ok((await bridge.request('/api/comms/state')).status >= 400)
  const unavailable = await peer.wait(snapshot, frame => frame.fleet.state === 'unavailable')
  assert.deepEqual(unavailable.fleet.runs, [])
  assert.equal(await readFile(file, 'utf8'), '{')
})

test('credential inputs are consumed, never inherited or printed', options, async t => {
  const bridge = await start(t)
  assert.ok(!Object.hasOwn(process.env, 'MATTIE_VEYRA_PROJECTION_SECRET'))
  const name = 'MATTIE_VEYRA_PROJECTION_SECRET'
  const file = name + '_FILE'
  const path = join(bridge.dataDir, 'sentinel')
  await writeFile(path, bridge.key + '\r\n', { mode: 0o600 })
  const env = { [file]: path }
  assert.ok(takeProjectionKey(env).equals(Buffer.from(bridge.key)))
  assert.deepEqual(env, {})
  for (const input of [{ [file]: path, [name]: bridge.key }, { [name]: 'bad' }, { [file]: path + '.absent' }]) {
    assert.throws(() => takeProjectionKey(input), /^Error: Invalid Veyra projection configuration\.$/)
    assert.deepEqual(input, {})
  }
  const procEnv = { ...process.env, [name]: bridge.key, [file]: path }
  assert.ok(!Object.hasOwn(agentRuntimeEnv(procEnv), name))
  const result = await runProcess({ executable: process.execPath, cwd: bridge.dataDir,
    args: ['-e', "process.exit(Object.keys(process.env).some(k => /^MATTIE_VEYRA_PROJECTION_SECRET/i.test(k)) ? 1 : 0)"],
    env: procEnv, extraEnv: { [file]: path } })
  assert.equal(result.exitCode, 0)
})

test('peer cannot act as a normal desk or open Comms, inventory is opaque and respects the real queue', options, async t => {
  const bridge = await start(t)
  const health = async () => (await (await bridge.request('/health')).json()).connectedClients
  const files = await readdir(bridge.dataDir)
  assert.equal(await health(), 0)
  const peer = await authenticatePeer(t, bridge)
  assert.equal(await health(), 0)
  assert.equal(peer.initial.fleet.state, 'uninitialized')
  assert.equal(peer.initial.availability, 'desk_offline')
  assert.equal(isMattieSnapshot(peer.initial), true)
  assert.deepEqual(await readdir(bridge.dataDir), files)
  for (const path of [projectionPath, '/api/mattie/state', '/api/mattie/approve']) {
    assert.ok((await bridge.request(path, ping)).status >= 400)
  }
  for (let i = 0; i < 5; i++) {
    const result = await bridge.request('/api/event', { provider:'codex', sessionId:'sensitive-session-' + i,
      status:'CODING', name:'sensitive-project', taskLabel:'sensitive-task', log:'sensitive-log' })
    assert.equal(result.status, i === 4 ? 202 : 200)
  }
  const latest = await peer.wait(snapshot, frame => frame.sessions.length === 5)
  assert.ok(isMattieSnapshot(latest))
  assert.deepEqual(latest.sessions.map(s => s.bridgeIndex), [0,1,2,3,null])
  assert.deepEqual(latest.desk.slots, [null,null,null,null])
  assert.ok(!JSON.stringify(peer.frames).includes('sensitive-'))
  assert.equal(await health(), 0)
  const other = dial(t, bridge.deskUrl)
  await other.wait('snapshot')
  other.send({ type:'desk.display', slots:[] })
  await other.wait('error')
  other.send(peer.frame(1))
  await until(() => other.frames.filter(f => f.type === 'error').length === 2)
  peer.send(peer.frame(1))
  peer.send(ping)
  await peer.wait('projection.pong')
  assert.ok(!other.frames.some(f => f.type.startsWith('desk.') || f.type.startsWith('projection.')))
  assert.equal((await readdir(bridge.dataDir)).includes('comms.json'), false)
  assert.ok(peer.frames.every(f => f.type.startsWith('projection.')))
})

test('single active peer, stale callbacks and reconnect watermarks are independent of the visible cache', options, async t => {
  const bridge = await start(t)
  const main = await designate(t, bridge)
  const first = await authenticatePeer(t, bridge)
  const known = () => main.frames.filter(f => f.type === 'desk.veyra')
  const current = () => known().at(-1)?.snapshot
  const send = async (peer, frame) => {
    peer.send(frame)
    const ts = peer.frames.length
    peer.send({ ...ping, ts })
    await peer.wait('projection.pong', f => f.ts === ts)
    await delay(15)
  }
  await send(first, first.frame(4))
  await until(() => current()?.seq === 4)
  await authenticatePeer(t, bridge, { origin: 'veyra:aaaaaaaaaaaaaaaa', reject: 4009 })
  assert.equal(current().seq, 4)
  const replacement = await authenticatePeer(t, bridge)
  await send(replacement, replacement.frame(5))
  assert.equal(await first.closed, 1000)
  assert.equal(current().seq, 5)
  const count = known().length
  for (const stale of [replacement.frame(5), replacement.frame(1), { ...replacement.frame(20), epoch:999 }]) {
    await send(replacement, stale)
    assert.equal(known().length, count)
  }
  replacement.socket.terminate()
  await until(() => current() === null)
  const resumed = await authenticatePeer(t, bridge)
  await send(resumed, resumed.frame(4))
  assert.equal(current(), null)
  await send(resumed, resumed.frame(6))
  assert.equal(current().seq, 6)
  const restarted = await authenticatePeer(t, bridge, { epoch:1001 })
  await send(restarted, restarted.frame(1))
  assert.equal(current().epoch, 1001)
  await authenticatePeer(t, bridge, { epoch:1000, reject:1008 })
  assert.equal(current().epoch, 1001)
  restarted.send({ ...restarted.frame(2), origin:'veyra:ffffffffffffffff' })
  assert.equal(await restarted.closed, 1008)
  await until(() => current() === null)
})

test('only designated window supplies positions, hidden posture and offline transitions', options, async t => {
  const bridge = await start(t)
  const peer = await authenticatePeer(t, bridge)
  const desk = await designate(t, bridge)
  for (let i=0;i<5;i++) await bridge.request('/api/event', {provider:'codex',sessionId:'slot-' + i,status:'CODING'})
  const inventory = await desk.wait('attention_sessions', f => f.logicalSessions.length === 5 && f.logicalSessions[0].projectionRef)
  const pos = i => ({kind:'session',source:'bridge',sessionRef:inventory.logicalSessions[i].projectionRef})
  const display = { type:'desk.display', cameraFocus:'overview', stageVisible:true, effectivePosture:'co_pilot', activeSlotIndex:1,
    slots:[pos(2),pos(0),{kind:'restricted',source:'t3',reason:'source_unauthorized'},pos(1)] }
  desk.send(display)
  const frame = await peer.wait(snapshot, f => f.availability === 'online')
  assert.deepEqual(frame.desk.slots, display.slots)
  assert.equal(frame.sessions[4].bridgeIndex,null)
  const other = dial(t, bridge.deskUrl, {origin:'http://tauri.localhost'})
  await other.wait('snapshot')
  other.send({ ...display, stageVisible:false })
  await other.wait('error')
  desk.send({ ...display, stageVisible:false, effectivePosture:'deep_work' })
  const hidden = await peer.wait(snapshot, f => f.availability === 'stage_hidden')
  assert.equal(hidden.desk.effectivePosture, 'deep_work')
  assert.equal(hidden.desk.configuredPosture, 'co_pilot')
  desk.socket.terminate()
  const offline = await peer.wait(snapshot, f => f.seq > hidden.seq && f.availability === 'desk_offline')
  assert.deepEqual(offline.desk.slots, [null,null,null,null])
  assert.equal(offline.sessions.length, 5)
})

test('Fleet Auto reports gated turns, failed dependency and independent completion without Comms subscription', options, async t => {
  const executed = []
  const bridge = await start(t, { commsOptions: { workspaceProvider:'mock', runner: async ({prompt,env}) => {
    assert.ok(!Object.keys(env).some(k=>/^MATTIE_VEYRA_PROJECTION_SECRET/i.test(k)))
    executed.push(prompt)
    return {exitCode:0,verification:'mock'}
  } } })
  const peer = await authenticatePeer(t, bridge)
  const desk = dial(t, bridge.deskUrl)
  await desk.wait('snapshot')
  const workspaceDir = await mkdtemp(join(bridge.dataDir, 'work-'))
  const created = await bridge.request('/api/comms/rooms', {
    name:'private-room', roomType:'workspace', workspaceDir, members:['codex','claude','zcode'],
  })
  const room = (await created.json()).room
  await peer.wait(snapshot, f=>f.fleet.state==='idle')
  const result = await bridge.request('/api/comms/rooms/'+room.id+'/fleet', {
    workspaceDir, mode:'auto', goal:'private-goal', tasks:[
      { agent:'codex', task:'First', paths:['src/a'] },
      { agent:'claude', task:'Dependent', paths:['src/b'], after:['codex'] },
      { agent:'zcode', task:'Independent', paths:['src/c'] },
    ],
  })
  assert.equal(result.status,202)
  const {runId,message} = await result.json()
  const active = await peer.wait(snapshot,f=>f.fleet.runs[0]?.pendingCount===2)
  const run = active.fleet.runs[0]
  assert.equal(run.turn,2)
  assert.equal(run.maxTurns,3)
  assert.equal(active.sessions.length,2)
  assert.ok(active.sessions.every(s=>s.runRef===run.runRef && s.needsDecision))
  assert.equal(new Set(active.sessions.map(s=>s.turn)).size,2)
  for (const [provider,type] of [['Codex','abort'],['ZCode','approve']]) {
    const gate = await desk.wait('slot',f=>f.slot.provider===provider && f.slot.pendingApproval)
    desk.send({type,approvalId:gate.slot.pendingApproval.id})
  }
  const done = await peer.wait(snapshot,f=>f.seq>active.seq && f.fleet.state==='idle')
  assert.equal(executed.length,1)
  assert.match(executed[0],/Independent/)
  assert.ok(done.sessions.every(s=>!s.runRef))
  assert.ok(peer.frames.some(f=>f.fleet?.runs[0]?.phase==='comparing'))
  for (const value of ['private-goal','private-room',room.id,runId,message.id,'pendingApproval','approvalId','branch','workspaceDir']) {
    assert.ok(!JSON.stringify(peer.frames).includes(value))
  }
})
