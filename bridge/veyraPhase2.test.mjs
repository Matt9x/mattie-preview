import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { authenticatePeer, designate, dial, fixtureV2, sharedV2, start, until } from '../tests/veyraFixtures.mjs'
import { authenticate, takeCapabilities, validInboundCommand, validVeyraReceipt } from './veyraProjection.mjs'
import { DECIDE, POSTURE, READ, validCapabilities, isMattieSnapshot,
  isVeyraSnapshot, validMattieDecision } from './veyraSchema.mjs'
import { classifyGate, validGuidance } from './veyraDesk.mjs'
import { openAttentionContractStore } from '../daemon/attention/attentionContractStore.mjs'
import { requestApproval } from '../connectors/shared/bridgeClient.mjs'

const options = {timeout:15000}
const snap = 'projection.snapshot'
const id = () => randomBytes(16).toString('hex')
const full = [DECIDE,POSTURE,READ]
const caps = [[READ],[DECIDE,READ],[POSTURE,READ],full]
const ready = (t,b,requested=full) => authenticatePeer(t,b,{requested})
const open = (t,extra={}) => start(t,{projectionCapabilities:full,...extra})
const command = (peer,kind,fields) => ({ type:'projection.command',protocol:3,direction:'veyra_to_mattie',
  kind,origin:peer.initial.origin,commandId:id(),...fields })
const posture = (peer,value) => command(peer,'mattie_posture',{posture:value})
const choice = (peer,approvalRef,action='approve',extra={}) => command(peer,'mattie_decision',{approvalRef,action,...extra})
function receipt(peer,cmd) {
  const start = peer.frames.length
  peer.send(cmd)
  return until(()=>peer.frames.slice(start).find(f=>f.type==='projection.receipt' && f.commandId===cmd.commandId))
}
const last = peer => peer.frames.findLast(f=>f.type===snap)
const gate = (peer,filter=()=>true) => until(()=>last(peer)?.sessions.map(s=>s.decision).find(d=>d && filter(d)))
const ledger = async bridge => (await (await bridge.request('/api/attention/ledger')).json()).events
function hook(b,name,extra={},callback='adjustment'){
  return fetch('http://127.0.0.1:'+b.server.port+'/api/approval/request',{
    method:'POST',headers:{'Content-Type':'application/json',...(callback && {'X-Mattie-Hook-Callback':callback})},
    body: JSON.stringify({provider:'Codex',name:'Codex',sessionId:name, command:'Edit src/example.ts', paths:['src/example.ts'],
      action:'edit',summary:'Private summary',timeoutMs:12000,...extra})
  }).then(r=>r.json())
}

test('v2 strict vectors, authorization negatives and payloads from all six shared fixtures',sharedV2,async()=>{
  const [h,m,v,examples,http,negative] = await Promise.all(['handshake-v2-valid','mattie-to-veyra-decisions',
    'veyra-to-mattie-decision','commands-and-receipts','veyra-http-v2-contracts','negative-cases-v2'].map(fixtureV2))
  const key = Buffer.from(h.secret)
  const sign = value => createHmac('sha256',key).update(value).digest('hex')
  const cases = negative.cases
  assert.equal(new Set(cases.map(c=>c.id)).size,22)
  for (const {messages:{challenge,auth,ready},canonical,clientRequested} of Object.values(h.cases)) {
    const accepted = authenticate(key,challenge,auth)
    assert.equal(accepted,null,'A genuine v2 vector cannot negotiate v3')
    assert.ok(sign(canonical.clientProofInput)===auth.clientProof && sign(canonical.serverProofInput)===ready.serverProof)
    assert.deepEqual(ready.capabilities,challenge.capabilities.filter(c=>clientRequested.includes(c)))
  }
  const {challenge}=h.cases.read_only.messages
  for (const item of cases.slice(0,3)) {
    const offer={...challenge,capabilities:item.offered??challenge.capabilities,bridgeNonce:item.bridgeNonce??challenge.bridgeNonce}
    assert.equal(offer.protocol,2)
    assert.equal(authenticate(key,offer,item.payload),null)
  }
  for (const wrong of [[],[DECIDE],[READ,READ],['other',READ],[READ,POSTURE]]) assert.equal(validCapabilities(wrong),false)
  assert.ok(isMattieSnapshot(m,full) && isVeyraSnapshot(v,full))
  assert.ok(!isMattieSnapshot(m,[POSTURE,READ]) && !isVeyraSnapshot(v,[READ]))
  const {type,direction,...copy}=m
  assert.deepEqual(http.getState.connected_full,{...copy,state:'connected',capabilities:full,readOnly:false})
  for(const item of Object.values(http.posts)) assert.match(item.headers['Idempotency-Key'],/^[A-Za-z0-9_-]{8,80}$/)
  assert.equal(Object.keys(examples.pairs).length,11)
  for(const {command:c,receipt:r} of Object.values(examples.pairs)){
    assert.equal(c.commandId,r.commandId)
    if(c.kind==='veyra_decision') assert.ok(validVeyraReceipt(r,full))
    else assert.ok(validInboundCommand(c,full))
  }
  for(const c of cases.slice(3,6)) {
    const required=c.payload.kind==='mattie_posture'?POSTURE:DECIDE
    assert.ok(!c.negotiated.includes(required))
  }
  for(const c of cases.slice(8,12)) {
    for(const bad of c.payloads??[c.payload]) assert.equal(validMattieDecision(bad.decision),false,c.id)
  }
  assert.equal(validInboundCommand(cases[12].payload,full),false)
  for(const payload of cases[13].payloads) assert.equal(validGuidance(payload.guidance),false)
  assert.equal(cases[14].first.commandId,cases[14].second.commandId)
  assert.notEqual(cases[14].first.action,cases[14].second.action)
  for(const c of cases.slice(15,17))assert.ok(!isVeyraSnapshot({...v,tasks:[c.payload]},full))
  for(const c of cases.slice(17,20))assert.ok(!validInboundCommand(c.payload,full))
  for(const value of ['','  ','x'.repeat(301),'x\u061c','x\u202e','x\u2067','x\u200e','x\u007f'])assert.equal(validGuidance(value),false)
  assert.ok(validGuidance('界'.repeat(300)))
})

test('16 independent capability intersections, key isolation, no writes on a read peer', options,async t=>{
  const flags = { MATTIE_VEYRA_ALLOW_DECISIONS:'1', MATTIE_VEYRA_ALLOW_POSTURE:'1' }
  assert.deepEqual(takeCapabilities(undefined,flags),full)
  assert.deepEqual(flags,{})
  for(const offer of caps){
    const b=await open(t,{projectionCapabilities:offer})
    for(const requested of caps){
      const p=await ready(t,b,requested)
      const agreed=offer.filter(c=>requested.includes(c))
      assert.deepEqual(p.frames[1].capabilities,agreed)
      if(!agreed.includes(POSTURE)) p.send(posture(p,'away'))
      else if(!agreed.includes(DECIDE))p.send(choice(p,id()))
      else p.socket.close(1000)
      assert.equal(await p.closed,agreed.length===3?1000:1008)
    }
  }
})

test('v2 wire negatives: policies, unknown refs, guidance content, invalid envelopes and close codes', {...options,...sharedV2},async t=>{
  const b=await open(t)
  const {cases}=await fixtureV2('negative-cases-v2')
  const p=await ready(t,b)
  for(const item of cases.slice(6,8)){
    const result=await receipt(p,{...item.payload,origin:p.initial.origin})
    assert.equal(result.status,'forbidden')
    assert.equal(result.reasonCode,'policy_denied')
  }
  const waiter=hook(b,'guidance-example')
  const {approvalRef}=await gate(p,d=>d.remoteAllowed)
  for(const payload of cases[13].payloads) {
    const r=await receipt(p,{...payload,origin:p.initial.origin,approvalRef})
    assert.equal(r.status,'rejected')
    assert.equal(r.reasonCode,'invalid_guidance')
    assert.ok(!JSON.stringify(r).includes(payload.guidance))
  }
  assert.equal((await ledger(b)).filter(e=>e.type==='decision_adjusted').length,0)
  assert.equal((await receipt(p,choice(p,approvalRef,'abort'))).status,'applied')
  assert.equal((await waiter).decision,'abort')
  for(const f of [cases[3], cases[4], cases[5], cases[12], ...cases.slice(17,20)]) {
    const socket=await ready(t,b,f.negotiated??full)
    socket.send(f.payload)
    assert.equal(await socket.closed,1008,f.id)
  }
  for(const check of cases[21].checks){
    const socket=await ready(t,b)
    socket.socket.send(check.opcode==='binary'?Buffer.alloc(check.byteLength):' '.repeat(check.byteLength))
    assert.equal(await socket.closed,Number(check.expectedAction.split('_')[1]))
  }
})

test('four outstanding desktop targets, eight-second timeout, late reply and no automatic replay', {...sharedV2,timeout:16000}, async t=>{
  const b=await open(t)
  const desk=await designate(t,b)
  const frame=await fixtureV2('veyra-to-mattie-decision')
  const p=await authenticatePeer(t,b,{origin:frame.origin,epoch:frame.epoch,requested:full})
  frame.observedAt=new Date().toISOString()
  frame.tasks=Array.from({length:5},(_,i)=>({
    ...frame.tasks[0],taskId:String(i+1).padStart(12,'0'),
    decision:{...frame.tasks[0].decision,decisionId:String(i+1).padStart(16,'0'),expiresAt:new Date(Date.now()+30000).toISOString()},
  }))
  p.send(frame)
  await desk.wait('desk.veyra',f=>f.snapshot)
  const items=frame.tasks.map(t=>({type:'desk.veyra.decide',origin:frame.origin,epoch:frame.epoch,taskId:t.taskId,
    revision:t.revision,decisionId:t.decision.decisionId,action:'approve',requestId:id()}))
  for (const item of items)desk.send(item)
  const fifth=await desk.wait('desk.veyra.decide.receipt',f=>f.requestId===items[4].requestId)
  assert.equal(fifth.status,'unavailable')
  const commands=()=>p.frames.filter(f=>f.type==='projection.command')
  await until(()=>desk.frames.filter(f=>f.status==='unconfirmed').length===4,10000)
  assert.equal(commands().length,4)
  const first=commands()[0]
  p.send({type:'projection.receipt',protocol:3,direction:'veyra_to_mattie',kind:'veyra_decision',
    commandId:first.commandId,taskId:first.taskId,status:'applied',reasonCode:'ok',revision:3,taskStatus:'queued'})
  p.send({type:'projection.ping',protocol:3,ts:27})
  await p.wait('projection.pong')
  assert.equal(commands().length,4)
  assert.equal(desk.frames.filter(f=>f.type==='desk.veyra.decide.receipt').length,5)
})

test('128 completed receipts are bounded independently from one-use approval references',options,async t=>{
  const b=await open(t)
  const p=await ready(t,b)
  const waiting=hook(b,'evicted')
  const card=await gate(p,d=>d.remoteAllowed)
  const chosen=choice(p,card.approvalRef)
  assert.equal((await receipt(p,chosen)).status,'applied')
  assert.equal((await waiting).decision,'approve')
  for(let i=0;i<128;i+=4){
    const group=Array.from({length:4},()=>choice(p,id()))
    await Promise.all(group.map(c=>receipt(p,c)))
  }
  assert.equal((await receipt(p,chosen)).status,'stale')
  assert.equal((await ledger(b)).filter(e=>e.type==='decision_approved').length,1)
})

test('eight checks fail closed, in priority order, including expired and uncommitted requests',()=>{
  const l={index:0,state:{status:'NEEDS_APPROVAL',pendingApproval:{id:'one',expiresAt:2,decisionCard:{intentStatus:'aligned'}}}}
  const wait={id:'one',actions:['approve'],allowRemote:true,allowProjectionRemote:true,callbackOpen:()=>true,auditReady:()=>true}
  const context={assigned:[l],now:1,closing:false,decide:true}
  const check=(patch={},ctx={})=>classifyGate(l,{...wait,...patch},{...context,...ctx})
  assert.equal(check(),null)
  for(const patch of [{id:'other'},{actions:[]},{allowRemote:false},{allowProjectionRemote:false},
    {auditReady:()=>false},{callbackOpen:()=>false}])assert.equal(check(patch),'policy_denied')
  for(const ctx of [{assigned:[]},{now:2},{closing:true},{decide:false}])assert.equal(check({},ctx),'policy_denied')
  l.index=null
  assert.equal(check(),'queued')
  assert.equal(check({localOnly:true}),'local_only')
  assert.equal(check({localOnly:true,deskOnly:true}),'desk_only')
  assert.equal(check({localOnly:true},{managed:true}),'fleet_managed')
  l.managed=true
  assert.equal(check(),'fleet_managed')
  assert.equal(check({causalStepId:'step',deskOnly:true}),'causal_rollback')
})

test('Focus saves the requested restore target, preserves unrelated state and applies changes in order',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mattie-pose-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=await openAttentionContractStore(dir)
  const [idle,focus]=[{phase:'idle'},{phase:'focus'}]
  await store.update({focusNote:'keep'})
  for(const posture of ['away','co_pilot','deep_work']){
    await store.applyFocus(idle,focus)
    const {contract}=await store.update({posture})
    assert.equal(contract.previousPostureBeforeFocus,posture)
    assert.equal(contract.posture,'deep_work')
    assert.equal(contract.focusNote,'keep')
    const done=await store.applyFocus(focus,idle)
    assert.equal(done.contract.posture,posture)
    assert.equal(done.contract.previousPostureBeforeFocus,undefined)
  }
  assert.equal(await store.update({posture:'away'},()=>false),null)
  assert.equal(store.get().posture,'deep_work')
})

test('real callback grants, approval retirement, reserved actor and concurrent deduplication',options,async t=>{
  const b=await open(t)
  const p=await ready(t,b)
  const desk=await designate(t,b)
  const hookResult=hook(b,'case-one')
  const card=await gate(p,d=>d.remoteAllowed)
  assert.deepEqual(card.allowedActions,['approve','abort','abort_with_guidance'])
  const pending=await desk.wait('slot',f=>f.slot?.pendingApproval)
  assert.ok(!JSON.stringify(last(p)).includes(pending.slot.pendingApproval.id))
  desk.send({type:'approve',actor:'veyra-mobile',approvalId:pending.slot.pendingApproval.id,id:'reserved'})
  assert.equal((await desk.wait('control.response',f=>f.id==='reserved')).status,403)
  assert.equal((await b.request('/api/attention/ledger',{type:'decision_approved',actor:'veyra-mobile'})).status,403)
  assert.ok((await ledger(b)).some(e=>e.type==='approval_requested'))
  const cmd=choice(p,card.approvalRef)
  p.send(cmd)
  p.send({...cmd})
  const replies=await until(()=>{
    const all=p.frames.filter(f=>f.commandId===cmd.commandId)
    return all.length===2 && all
  })
  assert.deepEqual(replies[0],replies[1])
  assert.equal(replies[0].status,'applied')
  assert.equal((await hookResult).decision,'approve')
  assert.equal((await receipt(p,cmd)).status,'applied')
  assert.equal((await receipt(p,{...cmd,action:'abort'})).reasonCode,'command_conflict')
  assert.equal((await receipt(p,choice(p,card.approvalRef))).status,'stale')
  assert.equal((await ledger(b)).filter(e=>e.actor==='veyra-mobile'&&e.type==='decision_approved').length,1)
})

test('reevaluation rotates refs, real CLI consumes recorded guidance only, unknown sources remain locked',options,async t=>{
  const b=await open(t)
  const p=await ready(t,b)
  const desk=await designate(t,b)
  let guidance
  const root='http://127.0.0.1:'+b.server.port
  const waiting=requestApproval({provider:'Codex',name:'Codex',sessionId:'real-hook',action:'edit',
    command:'Edit src/example.ts',paths:['src/example.ts'],summary:'Sample edit'},{
    bridgeUrl:root,timeoutMs:11000,onAdjustment:value=>{guidance=value}
  })
  const before=await gate(p,d=>d.remoteAllowed)
  const amend=await fetch(root+'/api/attention/contracts/'+encodeURIComponent('bridge:real-hook'),{
    method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({summary:'Only source edits',allowedPaths:['src/**']})
  })
  assert.equal(amend.status,200)
  const after=await gate(p,d=>d.remoteAllowed&&d.approvalRef!==before.approvalRef)
  assert.equal((await receipt(p,choice(p,before.approvalRef))).reasonCode,'stale_revision')
  const result=await receipt(p,choice(p,after.approvalRef,'abort',{guidance:'Check the tests.'}))
  assert.equal(result.status,'applied')
  assert.equal(await waiting,'abort')
  assert.equal(guidance,'Check the tests.')
  assert.equal((await ledger(b)).filter(e=>e.type==='decision_adjusted' && e.actor==='veyra-mobile').length,1)
  const other=hook(b,'unknown',{provider:'unknown',name:'unknown'})
  const denied=await gate(p,d=>!d.remoteAllowed)
  assert.equal(denied.approvalRef,null)
  assert.deepEqual(denied.allowedActions,[])
  const event=await desk.wait('slot',f=>f.slot?.provider==='unknown'&&f.slot.pendingApproval)
  desk.send({type:'abort',approvalId:event.slot.pendingApproval.id})
  await other
})

test('decision-only callback forbids suggestions, and a desktop winner makes the phone stale',options,async t=>{
  const b=await open(t)
  const peer=await ready(t,b)
  const desk=await designate(t,b)
  const wait=hook(b,'example-dsh',{provider:'DeepSeek Harness',name:'DeepSeek Harness'},'decision')
  const d=await gate(peer,x=>x.remoteAllowed)
  assert.deepEqual(d.allowedActions,['approve','abort'])
  const denied=await receipt(peer,choice(peer,d.approvalRef,'abort',{guidance:'Please retry.'}))
  assert.equal(denied.status,'forbidden')
  const frame=await desk.wait('slot',f=>f.slot.pendingApproval)
  desk.send({type:'abort',approvalId:frame.slot.pendingApproval.id})
  assert.equal((await wait).decision,'abort')
  assert.equal((await receipt(peer,choice(peer,d.approvalRef))).status,'stale')
})

test('request ledger failure never publishes an actionable reference',options,async t=>{
  const b=await open(t)
  const peer=await ready(t,b)
  await mkdir(join(b.dataDir,'attention-ledger.json'))
  const reply=await hook(b,'failed-request-audit')
  assert.equal(reply.decision,'abort')
  assert.equal(reply.reason,'attention-ledger-unavailable')
  await peer.wait(snap,f=>f.sessions.some(s=>s.status==='IDLE'))
  assert.ok(!peer.frames.some(f=>f.sessions?.some(s=>s.decision?.approvalRef)))
})

test('priority, safe metadata and no write before a queued Hook is promoted',options,async t=>{
  const b=await open(t)
  const p=await ready(t,b)
  for(let i=0;i<4;i++)await b.request('/api/event',{provider:'local',sessionId:'occupant-'+i,status:'CODING'})
  const waiter=hook(b,'queue-waiter')
  const locked=await gate(p,d=>d.blockedReason==='queued')
  assert.equal(locked.approvalRef,null)
  assert.equal(last(p).sessions[4].bridgeIndex,null)
  await b.request('/api/event',{provider:'local',sessionId:'occupant-2',status:'COMPLETED'})
  const allowed=await gate(p,d=>d.remoteAllowed)
  assert.ok(!JSON.stringify(last(p)).includes('src/example.ts'))
  assert.equal((await receipt(p,choice(p,allowed.approvalRef,'abort'))).status,'applied')
  assert.equal((await waiter).decision,'abort')
})

test('old generations cannot exercise a reference even if the same hook is still pending',options,async t=>{
  const b=await open(t)
  const p=await ready(t,b)
  const waiting=hook(b,'still-waiting')
  const first=await gate(p,d=>d.remoteAllowed)
  const next=await ready(t,b)
  const fresh=await gate(next,d=>d.remoteAllowed)
  assert.ok(first.approvalRef!==fresh.approvalRef)
  assert.equal((await receipt(next,choice(next,first.approvalRef))).status,'forbidden')
  assert.equal((await receipt(next,choice(next,fresh.approvalRef))).status,'applied')
  assert.equal((await waiting).decision,'approve')
})

test('ledger failure after claim aborts the HTTP waiter without unrecorded guidance',options,async t=>{
  const b=await open(t)
  const peer=await ready(t,b)
  const wait=hook(b,'io-failure')
  const d=await gate(peer,x=>x.remoteAllowed)
  const filename=join(b.dataDir,'attention-ledger.json')
  await rename(filename,filename+'.saved')
  await mkdir(filename)
  const r=await receipt(peer,choice(peer,d.approvalRef,'abort',{guidance:'Must never reach CLI.'}))
  assert.equal(r.status,'unavailable')
  assert.equal(r.reasonCode,'busy_or_unavailable')
  const reply=await wait
  assert.equal(reply.decision,'abort')
  assert.equal(reply.guidance,undefined)
  assert.equal(reply.reason,'attention-ledger-unavailable')
  assert.equal((await receipt(peer,choice(peer,d.approvalRef))).status,'stale')
})

test('concurrent posture commands share their result and respect four slots, desk offline and id conflicts',options,async t=>{
  const b=await open(t)
  const p=await ready(t,b,[POSTURE,READ])
  const cmd=posture(p,'away')
  const group=[cmd,cmd,...['deep_work','co_pilot','away','deep_work'].map(s=>posture(p,s))]
  for(const item of group)p.send(item)
  const all=await until(()=>{
    const replies=p.frames.filter(f=>f.type==='projection.receipt')
    return replies.length===group.length && replies
  })
  const first=all.filter(f=>f.commandId===cmd.commandId)
  assert.equal(first.length,2)
  assert.deepEqual(first[0],first[1])
  assert.equal(first[0].effectivePosture,null)
  assert.equal(first[0].configuredPosture,'away')
  assert.equal(all.filter(f=>f.status==='unavailable').length,1)
  assert.equal((await receipt(p,{...cmd,posture:'co_pilot'})).reasonCode,'command_conflict')
  assert.equal((await receipt(p,cmd)).configuredPosture,'away')
  const desk=await designate(t,b)
  desk.send({type:'desk.display',cameraFocus:'overview',stageVisible:true,effectivePosture:'away',activeSlotIndex:0,slots:[null,null,null,null]})
  await p.wait(snap,f=>f.desk.deskOnline)
  const confirmed=await receipt(p,posture(p,'co_pilot'))
  assert.equal(confirmed.effectivePosture,'co_pilot')
})

test('designated window only, target and receipt binding, no replay on window or peer replacement', {...options,...sharedV2},async t=>{
  const b=await open(t)
  const frame=await fixtureV2('veyra-to-mattie-decision')
  const first=await designate(t,b)
  const p=await authenticatePeer(t,b,{origin:frame.origin,epoch:frame.epoch,requested:full})
  const task=frame.tasks[0]
  frame.observedAt=new Date().toISOString()
  task.decision.expiresAt=new Date(Date.now()+50000).toISOString()
  p.send(frame)
  await first.wait('desk.veyra',f=>f.snapshot)
  const neg=(await fixtureV2('negative-cases-v2')).cases
  const payload=neg[20].payload
  const ordinary=dial(t,b.deskUrl)
  await ordinary.wait('snapshot')
  ordinary.send(payload)
  await ordinary.wait('error')
  assert.equal((await b.request('/api/mattie/decide',payload)).status,404)
  const req=(patch={})=>({...payload,requestId:id(),...patch})
  const stale=req({revision:task.revision+1})
  first.send(stale)
  assert.equal((await first.wait('desk.veyra.decide.receipt',f=>f.requestId===stale.requestId)).status,'stale')
  assert.equal(p.frames.some(f=>f.type==='projection.command'),false)
  first.send(payload)
  const submitted=await p.wait('projection.command')
  assert.notEqual(submitted.commandId,payload.requestId)
  const next=await designate(t,b)
  await first.wait('desk.detached')
  first.send(req())
  await first.wait('error')
  const answer=c=>({type:'projection.receipt',protocol:3,kind:'veyra_decision',direction:'veyra_to_mattie',
    commandId:c.commandId,taskId:c.taskId,status:'applied',reasonCode:'ok',revision:3,taskStatus:'queued'})
  p.send(answer(submitted))
  const reject=req({action:'reject'})
  next.send(reject)
  const second=await p.wait('projection.command',f=>f.action==='reject')
  p.send({...answer(second),taskStatus:'canceled'})
  const r=await next.wait('desk.veyra.decide.receipt',f=>f.requestId===reject.requestId)
  assert.equal(r.status,'applied')
  assert.ok(![...first.frames,...next.frames].some(f=>f.requestId===payload.requestId))
  assert.deepEqual(await ledger(b),[])
  const pending=req()
  next.send(pending)
  await until(()=>p.frames.filter(f=>f.type==='projection.command').length===3)
  const replacement=await authenticatePeer(t,b,{origin:frame.origin,epoch:frame.epoch,requested:full})
  const unknown=await next.wait('desk.veyra.decide.receipt',f=>f.requestId===pending.requestId)
  assert.equal(unknown.status,'unconfirmed')
  assert.ok(!replacement.frames.find(f=>f.type==='projection.command'))
  replacement.send({...frame,seq:2})
  await next.wait('desk.veyra',f=>f.snapshot?.seq===2)
  next.send(req())
  const mismatch=await replacement.wait('projection.command')
  replacement.send({...answer(mismatch),taskId:'ffffffffffff'})
  assert.equal(await replacement.closed,1008)
  assert.deepEqual(await ledger(b),[])
})
