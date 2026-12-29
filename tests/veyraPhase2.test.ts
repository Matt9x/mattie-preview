import test from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { authenticatePeer, fixtureV2, sharedV2, start, until } from './veyraFixtures.mjs'
import { allCapabilities } from '../bridge/veyraSchema.mjs'
import { decisionTarget, projectVeyra } from '../src/core/adapters/veyraAdapter'
import { MultiSourceAggregator } from '../src/core/adapters/multiSourceAggregator'
import { BridgeAdapter } from '../src/core/adapters/bridgeAdapter'
import { applyDeskEvent, connectDeskAdapter, decideVeyra, selectVisibleDecisions, useDeskStore } from '../src/core/deskStore'

test('only a live decision view can decide, read-only slot semantics never change',sharedV2,async()=>{
  const frame=await fixtureV2('veyra-to-mattie-decision')
  assert.deepEqual(projectVeyra(frame),[])
  const slots=projectVeyra(frame,allCapabilities)
  assert.equal(slots.length,4)
  assert.ok(slots.every(slot=>slot.readOnly && !slot.pendingApproval))
  const at=Date.parse(frame.observedAt)
  const authorized=slots.filter(s=>decisionTarget(s,at))
  assert.equal(authorized.length,1)
  assert.equal(decisionTarget(authorized[0],at)?.epoch,frame.epoch)
  assert.equal(decisionTarget(authorized[0],Date.parse(frame.tasks[0].decision.expiresAt)),undefined)
  assert.equal(slots[2].verificationState,'ready_unverified')
})

test('real adapter: recheck selection, reject-only action, no optimistic updates, no secondary events', {...sharedV2,timeout:15000},async t=>{
  const bridge=await start(t,{projectionCapabilities:allCapabilities})
  const saved=globalThis.WebSocket
  class DesktopSocket extends WebSocket {
    constructor(endpoint:string){super(endpoint,{origin:'http://tauri.localhost'})}
  }
  globalThis.WebSocket=DesktopSocket as unknown as typeof globalThis.WebSocket
  const live=new MultiSourceAggregator((_,config,sink)=>new BridgeAdapter(config.bridgeUrl,sink,async (_url,nonce)=>{
    bridge.desktopInput.write(nonce+'\n')
    return true
  }),{ event:applyDeskEvent,focus(){},leases(){},report(){} })
  useDeskStore.setState({dataSource:'bridge',bridgeUrl:bridge.deskUrl,activeSources:{bridge:true,t3:false}})
  const state=useDeskStore.getState
  const stop=connectDeskAdapter(live)
  t.after(()=>{stop();globalThis.WebSocket=saved;useDeskStore.setState(useDeskStore.getInitialState(),true)})
  live.configure(state().activeSources,state())
  const f=await fixtureV2('veyra-to-mattie-decision')
  const p=await authenticatePeer(t,bridge,{origin:f.origin,epoch:f.epoch,requested:allCapabilities})
  const task=f.tasks[0]
  task.decision.expiresAt=new Date(Date.now()+40000).toISOString()
  task.decision.allowedActions=['reject']
  f.observedAt=new Date().toISOString()
  p.send(f)
  const slot=await until(()=>state().slots.find(s=>s.veyra?.task.decision))
  const target=decisionTarget(slot)!
  state().setActiveSlot(slot.slotIndex===0?1:0)
  assert.equal(await decideVeyra(target,'reject'),'stale')
  state().setActiveSlot(slot.slotIndex)
  assert.equal(await decideVeyra(target,'approve'),'forbidden')
  assert.equal(await decideVeyra({...target,revision:target.revision+1},'reject'),'stale')
  assert.equal(await decideVeyra({...target,epoch:target.epoch+1},'reject'),'stale')
  assert.equal(state().attentionLedger.length,0)
  assert.equal(selectVisibleDecisions(state()).length,0)
  const result=decideVeyra(target,'reject')
  const cmd=await p.wait('projection.command')
  assert.equal(cmd.action,'reject')
  assert.equal(state().slots[slot.slotIndex].veyra?.task.taskStatus,'awaiting')
  assert.equal(p.frames.filter((i:any)=>i.type==='projection.command').length,1)
  p.send({type:'projection.receipt',protocol:3,direction:'veyra_to_mattie',kind:'veyra_decision',
    commandId:cmd.commandId,taskId:cmd.taskId,revision:cmd.revision+1,taskStatus:'canceled',status:'applied',reasonCode:'ok'})
  assert.equal(await result,'applied')
  assert.equal(state().slots[slot.slotIndex].veyra?.task.taskStatus,'awaiting')
  const {decision,...prior}=task
  p.send({...f,seq:2,tasks:[{...prior,taskStatus:'canceled',revision:task.revision+1,animationStatus:'IDLE',
    verificationState:'canceled',readOnly:true,needsDecision:false,failureCategory:'user_canceled'}]})
  await until(()=>state().logicalSessions.some(s=>s.veyra?.task.taskStatus==='canceled'))
  assert.equal(await decideVeyra(target,'reject'),'stale')
  assert.deepEqual(state().attentionLedger,[])
  assert.deepEqual((await (await bridge.request('/api/attention/ledger')).json()).events,[])
})
