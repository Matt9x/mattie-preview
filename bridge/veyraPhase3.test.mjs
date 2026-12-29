import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { authenticate, takeCapabilities, validInboundCommand, validVeyraReceipt } from './veyraProjection.mjs'
import { createDeskRemote } from './veyraDesk.mjs'
import { allCapabilities as full, READ, REMOTE, isMattieSnapshot, validRemoteState, validViewportInput } from './veyraSchema.mjs'
import { authenticatePeer, designate, dial, fixtureV3, sharedV3, start, until } from '../tests/veyraFixtures.mjs'

const id = () => randomBytes(16).toString('hex')
const display = {type:'desk.display', stageVisible:true, cameraFocus:'overview',
  effectivePosture:'co_pilot', activeSlotIndex:0, slots:[null,null,null,null]}
const confirm = (sessionId,allow = true) => ({type:'desk.remote.decide',sessionId,allow})
const command = (peer,fields = {op:'request',deviceLabel:'Test device'}) => ({
  type:'projection.command', protocol:3, direction:'veyra_to_mattie', origin:peer.initial.origin,
  commandId:id(), kind:'mattie_remote', ownerDeviceId:'12345678abcd', ...fields,
})

async function invoke(peer, frame) {
  const from = peer.frames.length
  peer.send(frame)
  return until(() => peer.frames.slice(from).find(f => f.type === 'projection.receipt' && f.commandId === frame.commandId))
}

test('v3: three authenticated vectors and 8 × 8 intersections, no inherited remote switch', sharedV3, async () => {
  const {secret,cases} = await fixtureV3('handshake-v3-valid')
  assert.equal(Object.keys(cases).length,3)
  for (const {messages:{challenge,auth,ready}} of Object.values(cases)) {
    assert.ok(isDeepStrictEqual(authenticate(secret,challenge,auth),ready))
    assert.equal(authenticate(secret,challenge,{...auth,protocol:2}),null)
    const capabilities = auth.capabilities.includes(REMOTE) ? [READ] : [READ,REMOTE]
    assert.equal(authenticate(secret,challenge,{...auth,capabilities}),null)
  }
  const env = {MATTIE_VEYRA_ALLOW_REMOTE:'1'}
  assert.deepEqual(takeCapabilities(undefined,env),[READ,REMOTE])
  assert.deepEqual(env,{})
  const sets = Array.from({length:8},(_,mask) => takeCapabilities(full.filter(c => c !== READ)
    .filter((_,i) => (1 << i) & mask),{}))
  const {challenge,auth} = cases.full_phase3.messages
  let remote = 0
  for (const offered of sets) for (const requested of sets) {
    const capabilities = offered.filter(c => requested.includes(c))
    const clientProof = createHmac('sha256',secret).update(['veyra-to-mattie',3,challenge.bridgeNonce,
      auth.clientNonce,auth.veyraOrigin,auth.veyraEpoch,capabilities.join(',')].join('\n')).digest('hex')
    const result = authenticate(secret,{...challenge,capabilities:offered},{...auth,capabilities,clientProof})
    assert.deepEqual(result?.capabilities,capabilities)
    if (result.capabilities.includes(REMOTE)) remote++
  }
  assert.equal(remote,16)
})

test('v3: five states, strict local shapes, six fixture families and negative boundaries',sharedV3,async () => {
  const {states} = await fixtureV3('mattie-to-veyra-remote-states')
  const {messages} = await fixtureV3('desk-remote-local-messages')
  const {pairs} = await fixtureV3('remote-commands-and-receipts')
  const {cases:n} = await fixtureV3('negative-cases-v3')
  const http = await fixtureV3('veyra-http-v3-contracts')
  assert.equal(n.length,24)
  assert.equal(Object.keys(states).length,5)
  for (const [name,state] of Object.entries(states)) {
    assert.ok(isMattieSnapshot(state,full),name)
    assert.equal(isMattieSnapshot(state,n[4].negotiated),false)
    const {remote,...rest} = state
    assert.equal(isMattieSnapshot(rest,n[5].negotiated),false)
  }
  assert.equal(isMattieSnapshot({...states.active,remote:n[20].remoteField},full),false)
  assert.equal(Object.keys(messages).length,13)
  for (const f of Object.values(messages)) {
    if (f.type === 'desk.remote.state') assert.ok(validRemoteState(f))
    if (f.type === 'desk.remote.input') assert.ok(validViewportInput(f))
  }
  assert.equal(validVeyraReceipt(n[3].payload,n[3].negotiated),false)
  for (const pair of Object.values(pairs)) {
    assert.ok(validInboundCommand(pair.command,full))
    assert.equal(validInboundCommand(pair.command,[READ]),false)
    assert.ok(!('requestId' in pair.command))
  }
  assert.equal(Object.keys(http.getRemote).length,8)
  assert.equal(Object.keys(http.errorResponses).length,9)
  assert.deepEqual(Object.keys(http.getRemote.busy_other_device).sort(),['protocol','state','surface'])
  assert.equal(http.posts.input_focus_terminal.response200.seq,pairs.remote_input_focus_terminal.receipt.seq)
  assert.equal(http.posts.request.request.requestId,http.posts.end_by_request_id.request.requestId)
  assert.equal(n[9].requests.length,4)
  assert.ok(n[9].requests.every(q=>q.scheme==='http' && q.path.startsWith('/api/mattie/remote')))
  assert.ok(n[22].requests.every(q=>Object.keys(q.body).length!==1))
  assert.equal(n[23].request.body.requestId,http.posts.request.request.requestId)
  assert.ok(!validInboundCommand({...pairs.remote_request_pending.command,...n[23].request.body},full))
})

test('v3: actual transport rejects wrong protocol/capability/direction, unsafe labels and malformed keys',sharedV3,async t=>{
  const {cases:n} = await fixtureV3('negative-cases-v3')
  const b = await start(t,{projectionCapabilities:full})
  for (const i of [0,1]) {
    const stranger = dial(t,b.url)
    await stranger.wait('projection.challenge')
    stranger.send(n[i].payload)
    assert.equal(await stranger.closed,1008)
  }
  for (const i of [2,3,4,6,10,11,12,13,14,15]) {
    const c = n[i]
    for (const item of c.payloads ?? [c.payload]) {
      const p = await authenticatePeer(t,b,{requested:c.negotiated ?? full})
      p.send(i === 4 ? {...p.frame(1),remote:c.remoteField} : item)
      assert.equal(await p.closed,1008,c.id)
      assert.equal(p.frames.some(f=>f.type==='projection.receipt'),false)
    }
  }
  for (const {opcode,byteLength} of n[21].checks) {
    const p = await authenticatePeer(t,b,{requested:full})
    p.socket.send(opcode==='binary' ? Buffer.alloc(byteLength) : 'x'.repeat(byteLength))
    assert.equal(await p.closed,opcode==='binary' ? 1008 : 1009)
  }
})

test('v3: all 19 paired receipts on real WS, strict ownership and ACK 6 → 8',sharedV3,async t=>{
  const pairs = Object.values((await fixtureV3('remote-commands-and-receipts')).pairs)
  const {cases:n} = await fixtureV3('negative-cases-v3')
  const {messages} = await fixtureV3('desk-remote-local-messages')
  const exercised = new Set()
  let now = 0, sessionId
  const b = await start(t,{projectionCapabilities:full,remoteClock:()=>now})
  const p = await authenticatePeer(t,b,{requested:full})
  const bind = frame => ({...frame,origin:p.initial.origin,...(frame.sessionId && {sessionId})})
  async function check(i) {
    const {command:request,receipt} = pairs[i]
    const live = await invoke(p,bind(request))
    if (i===0) sessionId=live.sessionId
    // Substitute only the randomly issued session reference. Never print it in failure output.
    const expected = {...receipt,...(receipt.sessionId && {sessionId})}
    assert.ok(isDeepStrictEqual(live,expected),'receipt '+i+' '+live.reasonCode)
    exercised.add(i)
    return live
  }
  await check(1)
  const desk = await designate(t,b)
  desk.send({...display,stageVisible:false})
  await p.wait('projection.snapshot',f=>f.remote.state==='stage_hidden')
  await check(2)
  desk.send(display)
  await p.wait('projection.snapshot',f=>f.remote.state==='idle')
  await check(0)
  const offer = await desk.wait('desk.remote.state',f=>f.state==='pending')
  assert.ok(offer.verificationCode===sessionId.slice(-4).toUpperCase())
  const other = dial(t,b.deskUrl,{origin:'http://tauri.localhost'})
  await other.wait('snapshot')
  other.send({...n[7].payload,sessionId})
  desk.send(n[8].payload)
  desk.send({...confirm(sessionId),extra:1})
  desk.send({...confirm(sessionId),allow:1})
  desk.socket.send(JSON.stringify(confirm(sessionId)).replace('"allow":true','"allow":false,"allow":true'))
  await delay(30)
  await check(18)
  assert.equal((await invoke(p,bind(n[18].payload))).reasonCode,'expired_or_missing')
  desk.send(confirm(sessionId))
  await desk.wait('desk.remote.state',f=>f.state==='active')
  await check(3)
  await check(17)
  for (const i of [16,17]) {
    const denied = await invoke(p,bind(n[i].payload))
    assert.equal(denied.reasonCode,'expired_or_missing')
    assert.equal(denied.sessionId,null)
  }
  for (let i=4;i<=12;i++) {
    now = (600-pairs[i].receipt.remainingSeconds)*1000
    const result = await check(i)
    const seq = result.seq
    if (seq===7) continue
    const frame = await desk.wait('desk.remote.input',f=>f.seq===seq)
    assert.ok(validViewportInput(frame))
    const ack = {...display,appliedRemoteSessionId:sessionId,appliedRemoteSeq:seq,
      activeSlotIndex:result.activeSlotIndex,cameraFocus:result.cameraFocus}
    if (seq===8) {
      const sample = messages.desk_display_cross_ping_apply_seq8
      assert.ok(isDeepStrictEqual({...sample,appliedRemoteSessionId:sessionId,slots:display.slots},ack))
    }
    desk.send(ack)
    if (seq===3) for (const payload of n[19].payloads) {
      const stale = await invoke(p,bind(payload))
      assert.equal(stale.reasonCode,'stale_sequence')
      assert.ok(stale.seq===3 && stale.sessionId===sessionId)
    }
    await delay(15)
  }
  assert.deepEqual(desk.frames.filter(f=>f.type==='desk.remote.input').map(f=>f.seq),[1,2,3,4,5,6,8,9])
  await check(13)
  await check(16)
  await check(12) // identical replay, no side effect
  now+=4000
  const navigate = await invoke(p,command(p,{op:'input',ownerDeviceId:pairs[0].command.ownerDeviceId,
    sessionId,seq:10,key:'select_slot',slotIndex:2}))
  assert.equal(navigate.activeSlotIndex,2)
  await check(14)
  const newOffer = await invoke(p,{...bind(pairs[0].command),commandId:id()})
  sessionId=newOffer.sessionId
  desk.send(confirm(sessionId))
  await desk.wait('desk.remote.state',f=>f.sessionId===sessionId && f.state==='active')
  await check(15)
  assert.equal(exercised.size,19)
})

function model(t) {
  let now = 0
  const ctx = {enabled:true, main:{}, mainGen:1, connection:1, visible:true, layout:{...display}}
  const frames = []
  const r = createDeskRemote({clock:()=>now,context:()=>ctx,changed(){},notify:(_,f)=>frames.push(f)})
  t.after(()=>r.release())
  const ownerDeviceId = '120012001200'
  const offer = () => r.command({op:'request',ownerDeviceId,deviceLabel:'Test'}).sessionId
  const allow = sessionId => r.decide(ctx.main,confirm(sessionId))
  const move = (sessionId,seq,key='ping',fields={})=>r.command({op:'input',sessionId,seq,key,ownerDeviceId,...fields})
  const ack = (sessionId,seq,slot=0,focus='overview')=>r.display({...display,
    appliedRemoteSessionId:sessionId,appliedRemoteSeq:seq,activeSlotIndex:slot,cameraFocus:focus})
  return {ctx,r,frames,offer,allow,move,ack,tick:delta=>{ now+=delta }}
}

test('v3: fractional monotonic timestamps cannot report 46s or 601s',t=>{
  const {r,tick,offer,allow,frames} = model(t)
  tick(33000.0001)
  const sid=offer()
  assert.equal(frames.at(-1).remainingSeconds,45)
  assert.equal(r.view().remainingSeconds,45)
  assert.ok(allow(sid))
  assert.equal(frames.at(-1).remainingSeconds,600)
  const active=model(t)
  active.tick(500000.0002)
  const request=active.r.command({op:'request',ownerDeviceId:'120012001200',deviceLabel:'Test'})
  assert.equal(request.remainingSeconds,45)
  assert.ok(active.allow(request.sessionId))
  assert.equal(active.frames.at(-1).remainingSeconds,600)
  assert.equal(active.r.view().remainingSeconds,600)
})

test('v3: expiry is strict before ceil; wrong owner, stale input and re-allow do not extend deadlines',t=>{
  const {r,tick,offer,allow,move,frames} = model(t)
  let s=offer()
  tick(45000)
  assert.equal(allow(s),false)
  assert.equal(frames.at(-1).restoreCameraFocus,false)
  s=offer()
  tick(44999)
  assert.equal(r.view().remainingSeconds,1)
  assert.equal(allow(s),true)
  assert.equal(r.view().remainingSeconds,600)
  tick(11999)
  assert.equal(allow(s),false)
  assert.equal(move(s,2).reasonCode,'stale_sequence')
  assert.equal(move('0000000000000000',1).reasonCode,'expired_or_missing')
  tick(1)
  assert.equal(move(s,1).reasonCode,'expired_or_missing')
  assert.equal(frames.at(-1).restoreCameraFocus,true)
  s=offer()
  allow(s)
  for (let i=1;i<=59;i++) {
    tick(10000)
    assert.equal(move(s,i).remainingSeconds,600-i*10)
  }
  tick(9999)
  assert.equal(move(s,60).remainingSeconds,1)
  tick(1)
  assert.equal(r.view().state,'idle')
  assert.equal(frames.some(f=>f.key==='ping'),false)
})

test('v3: ACK cannot jump a dispatched viewport, roll back, or renew an unresponsive window',t=>{
  const {r,offer,allow,move,ack,tick,ctx} = model(t)
  const s=offer()
  allow(s)
  move(s,1,'next')
  move(s,2)
  move(s,3,'next')
  assert.equal(ack(s,3,2),false)
  assert.equal(ack(s,1,1),true)
  assert.equal(ack(s,1,1),true)
  assert.equal(ack(s,1,2),false)
  assert.equal(ack(s,1,1,'terminal'),false)
  assert.equal(ack(s,2,1),false)
  assert.equal(ack(s,3,2),true)
  assert.equal(ack(s,1,1),false)
  assert.equal(ack('0000000000000000',3,2),false)
  move(s,4,'focus',{target:'deck'})
  tick(3999)
  assert.equal(move(s,5).status,'applied')
  tick(1)
  assert.equal(r.view().state,'idle')
  assert.equal(ctx.layout.cameraFocus,'overview')
  for (const key of ['connection','mainGen']) {
    const next=offer()
    allow(next)
    ctx[key]++
    assert.equal(move(next,1).reasonCode,'expired_or_missing')
  }
})

test('v3: tap boundaries include empty/restricted positions and never synthesize clicks',t=>{
  const {offer,allow,move,ack} = model(t)
  const s=offer()
  allow(s)
  let seq=0
  for (const [x,slot] of [[0,0],[249,0],[250,1],[499,1],[500,2],[749,2],[750,3],[1000,3]]) {
    for (const camera of ['terminal','overview']) {
      const result=move(s,++seq,'tap',{x,y:1000-x})
      assert.equal(result.activeSlotIndex,slot)
      assert.equal(result.cameraFocus,camera)
      assert.equal(ack(s,seq,slot,camera),true)
    }
  }
})

test('v3: 100 move + ping pairs and their ACKs cause zero snapshots, do not evict business replay',async t=>{
  const b = await start(t,{projectionCapabilities:full})
  const p = await authenticatePeer(t,b,{requested:full})
  const desk = await designate(t,b)
  desk.send(display)
  await p.wait('projection.snapshot',f=>f.remote.state==='idle')
  const business = command(p,{kind:'mattie_posture',posture:'co_pilot'})
  delete business.ownerDeviceId
  assert.equal((await invoke(p,business)).status,'applied')
  const {sessionId} = await invoke(p,command(p))
  desk.send(confirm(sessionId))
  await p.wait('projection.snapshot',f=>f.remote.state==='active')
  const acks=[]
  desk.socket.on('message',data=>{
    const f=JSON.parse(data)
    if (f.type==='desk.remote.input') {
      acks.push(f.seq)
      desk.send({...display,appliedRemoteSessionId:sessionId,appliedRemoteSeq:f.seq})
    }
  })
  await delay(50)
  const startIndex=p.frames.length
  let seq=0
  for (let i=0;i<100;i++) {
    const move = command(p,{sessionId,op:'input',seq:++seq,key:'move',x:i,y:1000-i})
    const result = await invoke(p,move)
    assert.equal(result.seq,seq)
    assert.equal(result.status,'applied')
    const ping = command(p,{sessionId,op:'input',seq:++seq,key:'ping'})
    assert.equal((await invoke(p,ping)).seq,seq)
  }
  await delay(50)
  assert.equal(acks.length,100)
  assert.equal(p.frames.slice(startIndex).filter(f=>f.type==='projection.snapshot').length,0)
  assert.equal((await invoke(p,{...business,posture:'away'})).reasonCode,'command_conflict')
  const wrong = await invoke(p,{...command(p),origin:'mattie:0000000000000000'})
  assert.equal(wrong.reasonCode,'origin_mismatch')
  assert.equal(wrong.sessionId,null)
  assert.equal((await invoke(p,command(p,{op:'end',sessionId,reason:'phone_ended'}))).status,'applied')
})

test('v3: four business slots plus one ordinary input and a preemptive end on a single WS batch',async t=>{
  const b = await start(t,{projectionCapabilities:full})
  const p = await authenticatePeer(t,b,{requested:full})
  const desk = await designate(t,b)
  desk.send(display)
  await p.wait('projection.snapshot',f=>f.remote.state==='idle')
  const {sessionId} = await invoke(p,command(p))
  desk.send(confirm(sessionId))
  await p.wait('projection.snapshot',f=>f.remote.state==='active')
  const batch=Array.from({length:5},()=>{
    const f=command(p,{kind:'mattie_decision',action:'approve',approvalRef:id()})
    delete f.ownerDeviceId
    return f
  })
  batch.push(command(p,{op:'input',sessionId,key:'move',x:380,y:420,seq:1}),
    command(p,{op:'input',sessionId,key:'next',seq:2}),command(p,{op:'end',sessionId,reason:'device_revoked'}))
  p.socket._socket.cork()
  try { batch.forEach(f=>p.send(f)) } finally { p.socket._socket.uncork() }
  const results = await Promise.all(batch.map(c=>p.wait('projection.receipt',f=>f.commandId===c.commandId)))
  assert.deepEqual(results.map(r=>r.reasonCode),[...Array(4).fill('policy_denied'),'busy_or_unavailable',
    'ok','busy_or_unavailable','ok'])
  assert.equal(results[6].sessionId,null)
  assert.equal(results[7].remoteState,'idle')
  assert.equal((await desk.wait('desk.remote.state',f=>f.endedSessionId===sessionId)).restoreCameraFocus,true)
})

test('v3: rejected peers preserve an active session; accepted replacement, hide, main generation and close release it',async t=>{
  const b=await start(t,{projectionCapabilities:full})
  let p=await authenticatePeer(t,b,{requested:full})
  let desk=await designate(t,b)
  desk.send(display)
  await p.wait('projection.snapshot',f=>f.remote.state==='idle')
  async function grant() {
    const {sessionId}=await invoke(p,command(p))
    desk.send(confirm(sessionId))
    await desk.wait('desk.remote.state',f=>f.state==='active' && f.sessionId===sessionId)
    return sessionId
  }
  const first=await grant()
  await authenticatePeer(t,b,{origin:'veyra:1111111111111111',requested:full,reject:4009})
  await authenticatePeer(t,{...b,key:id()},{requested:full,reject:1008})
  assert.equal((await invoke(p,command(p,{op:'input',key:'ping',seq:1,sessionId:first}))).status,'applied')
  const old=p
  p=await authenticatePeer(t,b,{requested:full,epoch:1001})
  assert.equal(await old.closed,1000)
  assert.equal(p.initial.remote.state,'idle')
  await desk.wait('desk.remote.state',f=>f.endedSessionId===first)
  const second=await grant()
  desk.send({...display,stageVisible:false})
  await desk.wait('desk.remote.state',f=>f.endedSessionId===second)
  desk.send(display)
  await delay(40)
  const third=await grant()
  const previous=desk
  desk=await designate(t,b)
  await previous.wait('desk.remote.state',f=>f.endedSessionId===third)
  desk.send(display)
  await delay(40)
  const {sessionId}=await invoke(p,command(p))
  previous.send(confirm(sessionId))
  await delay(20)
  assert.equal((await invoke(p,command(p,{op:'input',key:'ping',seq:1,sessionId}))).reasonCode,'expired_or_missing')
  desk.send(confirm(sessionId))
  await desk.wait('desk.remote.state',f=>f.state==='active' && f.sessionId===sessionId)
  p.socket.terminate()
  assert.equal((await desk.wait('desk.remote.state',f=>f.endedSessionId===sessionId)).restoreCameraFocus,true)
})
