import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { authenticatePeer, fixture, shared, start, until } from './veyraFixtures.mjs'
import { projectVeyra } from '../src/core/adapters/veyraAdapter'
import { MultiSourceAggregator, type SourceAdapterSink } from '../src/core/adapters/multiSourceAggregator'
import { BridgeAdapter } from '../src/core/adapters/bridgeAdapter'
import { applyDeskEvent, connectDeskAdapter, emptySlot, getPeripheralState, selectVisibleDecisions, useDeskStore } from '../src/core/deskStore'
import { resolvePeripheralState } from '../src/peripheral/peripheralState'
import { defaultAttentionContract } from '../src/core/attention/attentionContract'
import { recordSlotAttention } from '../src/core/attention/returnBriefing'
import { blocksAttention } from '../src/core/attention/attentionStatus'
import { deskFrame, installDeskPublisher } from '../src/platform/deskPublisher'

const state = useDeskStore.getState
const settings = { bridgeUrl:'ws://127.0.0.1:4190/ws', t3Url:'ws://127.0.0.1:3773', t3Token:'' }
const output = { event:applyDeskEvent, focus() {}, leases() {}, report() {} }

test('rc2: 12 distinct read-only sessions despite alias collisions, no implicit approvals or ledger', shared, async () => {
  const frame = await fixture('veyra-to-mattie-states')
  const slots = projectVeyra(frame)
  assert.equal(slots.length,12)
  assert.equal(new Set(slots.map(s=>s.id)).size,12)
  assert.equal(new Set(slots.map(s=>s.veyra?.task.displayAlias)).size,2)
  assert.ok(slots.every(slot=>slot.source==='veyra' && slot.readOnly && !slot.pendingApproval))
  assert.ok(slots.every(slot=>!blocksAttention(slot)))
  assert.deepEqual(recordSlotAttention([],[],slots,true,10,50),[])
  const ready = slots.find(s=>s.veyra?.task.taskStatus==='ready')!
  const verified = slots.find(s=>s.veyra?.task.taskStatus==='verified')!
  const taken = slots.find(s=>s.veyra?.task.taskStatus==='taken_over')!
  assert.equal(ready.taskLabel,'Pending verification')
  assert.equal(ready.verificationState,'ready_unverified')
  assert.equal(verified.verificationState,'verified')
  assert.equal(taken.veyra?.task.budget.spent,22000)
  assert.match(taken.lastLog,/Up to/)
  const strip = resolvePeripheralState({ slots:[ready,verified,emptySlot(2),emptySlot(3)], logicalSessions:slots,
    contract:defaultAttentionContract(), focus:state().focus, now:Date.now(), reunionOpen:false })
  assert.deepEqual(strip.lights,['idle','delivered','idle','idle'])
  assert.equal(strip.breakthrough,false)
  assert.deepEqual(projectVeyra({ ...frame, availability:'unavailable' }),[])
  assert.deepEqual(projectVeyra({ ...frame, tasks:[{...frame.tasks[0],readOnly:false}] }),[])
})

test('Veyra behind Bridge never becomes an adapter command owner, pinned positions win, publisher stops', shared, async t => {
  const frame = await fixture('veyra-to-mattie-states')
  const sinks = new Map<string, SourceAdapterSink>()
  const calls: string[] = []
  const live = new MultiSourceAggregator((source, _, sink) => {
    sinks.set(source,sink)
    return {
      connect() {sink.report('connected')}, disconnect() {},
      approve() {calls.push('approve')}, pause() {calls.push('pause')}, abort() {calls.push('abort')},
      setIntentScope() {calls.push('scope')},
    }
  },output)
  useDeskStore.setState({ dataSource:'bridge', activeSources:{bridge:true,t3:true} })
  const disconnect=connectDeskAdapter(live)
  t.after(()=>{disconnect();useDeskStore.setState(useDeskStore.getInitialState(), true)})
  live.configure({bridge:true,t3:true},settings)
  assert.deepEqual([...sinks.keys()],['bridge','t3'])
  const ready = frame.tasks.find((item: {taskStatus:string})=>item.taskStatus==='ready')
  const name = ready.displayAlias
  const same = frame.origin + ':' + ready.taskId
  const local = { ...emptySlot(0), name, id:same, provider:'Codex', status:'CODING' as const }
  sinks.get('bridge')!.event({type:'slots.snapshot',slots:[{...local,projectionRef:'public_ref'}]})
  sinks.get('t3')!.event({type:'slots.snapshot',slots:[local]})
  const localLedger = state().attentionLedger
  assert.deepEqual(localLedger.map(event=>event.sessionKey), ['bridge:'+same,'t3:'+same])
  sinks.get('bridge')!.projection!(frame)
  assert.equal(state().logicalSessions.length,14)
  const mirror = state().logicalSessions.find(s=>s.verificationState==='ready_unverified')!
  assert.equal(new Set(state().logicalSessions.map(s=>s.id)).size,14)
  assert.doesNotMatch(mirror.attentionReason,/delivered/i)
  assert.equal(selectVisibleDecisions(state()).length,0)
  assert.deepEqual(state().attentionLedger,localLedger)
  const published: unknown[] = []
  const release = installDeskPublisher(value=>{published.push(value);return true})
  state().pinSession(mirror.id,3)
  state().setActiveSlot(3)
  await delay(0)
  const last = deskFrame(state())!
  assert.deepEqual(published.at(-1),last)
  assert.deepEqual(last.slots[3],{kind:'veyra_ref',origin:frame.origin,taskId:ready.taskId})
  assert.ok(last.slots.some(item=>item?.kind==='restricted' && item.source==='t3'))
  assert.equal(last.activeSlotIndex,3)
  assert.equal(getPeripheralState(state()).lights[3],'idle')
  assert.ok(!JSON.stringify(last).includes('Codex'))
  state().pause(mirror.id)
  state().abort(mirror.id)
  live.pause(mirror.id)
  live.abort(mirror.id)
  live.approve(mirror.id)
  live.setIntentScope(mirror.id,{summary:'not permitted'})
  await assert.rejects(state().amendIntentContract(3,{summary:'not permitted'}),/read only/)
  assert.deepEqual(calls,[])
  assert.deepEqual(state().attentionLedger,localLedger)
  state().setStageCovered(true)
  assert.equal(deskFrame(state())?.stageVisible,false)
  state().setStageCovered(false)
  state().setPeripheralMode(true)
  assert.equal(deskFrame(state())?.stageVisible,false)
  state().setPeripheralMode(false)
  useDeskStore.setState({workbenchOpen:true})
  assert.equal(deskFrame(state())?.stageVisible,false)
  release()
  const sent = published.length
  useDeskStore.setState({workbenchOpen:false})
  const old = sinks.get('bridge')!
  live.configure({bridge:false,t3:true},settings)
  old.projection!(frame)
  await delay(0)
  assert.equal(published.length,sent)
  assert.equal(state().logicalSessions.length,1)
  assert.equal(state().logicalSessions[0].source,'t3')
})

test('a single Bridge keeps its existing approval, attention history and command target on projection attach', shared, async t => {
  let source!: SourceAdapterSink
  const commands: string[][] = []
  const live = new MultiSourceAggregator((_, _settings, sink) => {
    source = sink
    return {
      connect() { sink.report('connected') }, disconnect() {}, pause() {}, abort() {},
      approve(id, target) { commands.push([id, target!]) },
    }
  }, output)
  useDeskStore.setState({ dataSource: 'bridge', activeSources: { bridge: true, t3: false } })
  const disconnect = connectDeskAdapter(live)
  t.after(() => { disconnect(); useDeskStore.setState(useDeskStore.getInitialState(), true) })
  live.configure(state().activeSources, settings)
  source.event({ type:'slots.snapshot', slots: [{ ...emptySlot(0), id:'existing', provider:'codex',
    status:'NEEDS_APPROVAL', pendingApproval:{id:'gate',summary:'Review?',command:'check'} }] })
  const previous = state().attentionLedger
  const frame = await fixture('veyra-to-mattie-states')
  source.projection!(frame)
  assert.deepEqual(state().attentionLedger, previous)
  assert.equal(selectVisibleDecisions(state())[0]?.pendingApproval?.id, 'gate')
  live.approve('gate')
  assert.deepEqual(commands, [['gate','existing']])
  const collision = state().logicalSessions.find(s=>s.veyra)!.id
  source.event({ type:'slots.snapshot', slots:[{ ...emptySlot(0), id:collision, provider:'codex',status:'CODING' }] })
  assert.equal(new Set(state().logicalSessions.map(s=>s.id)).size, 13)
  source.projection!(null)
  assert.equal(state().logicalSessions.length,1)
})

test('real loopback → BridgeAdapter → store → designated desktop frame; ordering and teardown', { ...shared,timeout:15000 }, async t => {
  const bridge = await start(t)
  const saved = globalThis.WebSocket
  class DesktopSocket extends WebSocket {
    constructor(endpoint:string) { super(endpoint,{origin:'http://tauri.localhost'}) }
  }
  globalThis.WebSocket = DesktopSocket as unknown as typeof globalThis.WebSocket
  const live = new MultiSourceAggregator((_,config,sink) =>
    new BridgeAdapter(config.bridgeUrl,sink,async (_url,nonce)=>{
      bridge.desktopInput.write(nonce+'\n')
      return true
    }),output)
  useDeskStore.setState({dataSource:'bridge',bridgeUrl:bridge.deskUrl,activeSources:{bridge:true,t3:false}})
  const disconnect=connectDeskAdapter(live)
  t.after(()=>{
    disconnect()
    globalThis.WebSocket=saved
    useDeskStore.setState(useDeskStore.getInitialState(),true)
  })
  live.configure(state().activeSources,state())
  const frame = await fixture('veyra-to-mattie-states')
  const peer = await authenticatePeer(t,bridge,{origin:frame.origin,epoch:frame.epoch})
  await peer.wait('projection.snapshot', (s: any)=>s.availability==='online')
  const rows = ['awaiting','paused','taken_over','ready','verified']
  const taskId = '0123456789ab'
  for (const [i,status] of rows.entries()) {
    const task = frame.tasks.find((s:any)=>s.taskStatus===status)
    peer.send({ ...frame, seq:i+1, tasks:[{ ...task, taskId, revision:i+1, displayAlias:'private alias' }] })
    await until(()=>state().logicalSessions[0]?.veyra?.task.taskStatus===status)
    const slot=state().logicalSessions[0]
    assert.equal(state().logicalSessions.length,1)
    assert.equal(state().pausedSlotIds.includes(slot.id),task.paused)
    assert.equal(slot.pendingApproval,undefined)
    assert.equal(slot.veyra?.task.displayAlias,'Veyra · 012345')
    assert.equal(state().attentionLedger.length,0)
    assert.equal(state().logs.length,0)
  }
  const visible = await peer.wait('projection.snapshot',(f:any)=>f.desk.slots.some((s:any)=>s?.taskId===taskId))
  assert.ok(!JSON.stringify(visible).includes('private alias'))
  await bridge.request('/api/event',{ provider:'codex', sessionId:'opaque-private-id', status:'CODING' })
  const mixed = await peer.wait('projection.snapshot',(f:any)=>f.desk.slots.some((s:any)=>s?.kind==='session'))
  assert.equal(mixed.desk.slots.find((s:any)=>s?.kind==='session').sessionRef,mixed.sessions[0].sessionRef)
  assert.ok(!JSON.stringify(mixed).includes('opaque-private-id'))
  state().setStageCovered(true)
  await peer.wait('projection.snapshot', (s:any)=>s.availability==='stage_hidden')
  peer.socket.terminate()
  await until(()=>!state().logicalSessions.some(s=>s.veyra))
  assert.equal(state().logicalSessions.length,1)
  assert.equal(state().logicalSessions[0].source,'bridge')
})
