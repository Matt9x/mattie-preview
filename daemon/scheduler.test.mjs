import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cronMatches } from './scheduler.mjs'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { once } from 'node:events'
import WebSocket from 'ws'

test('5-field cron matches simple, step, list and weekday range patterns', () => {
  const date = new Date(2026, 11, 3, 8, 0)
  assert.ok(cronMatches('0 8 * * *',date))
  assert.ok(cronMatches('*/15 * * * *',date))
  assert.ok(cronMatches('0,30 7-9 * * 1-5',date))
  assert.equal(cronMatches('0 8 * * 6',date),false)
  assert.throws(() => cronMatches('0 24 * * *',date), { status:400 })
})

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(),'mattie-guardian-'))
  const root = path.join(dir,'coursework')
  await mkdir(root)
  let now = Date.parse('2026-12-03T01:00:00Z')
  const bridge = await startBridge({port:0,dataDir:dir,autopilotOptions:{now:()=>now}})
  t.after(async()=>{await bridge.close();await rm(dir,{recursive:true,force:true})})
  const base = 'http://127.0.0.1:'+bridge.port
  async function request(route,method='GET',body,headers={}) {
    const res = await fetch(base+route,{method,headers:{'Content-Type':'application/json',...headers},
      body:body===undefined?undefined:JSON.stringify(body)})
    const value = await res.json()
    assert.equal(res.status,200,JSON.stringify(value))
    return value
  }
  await request('/api/memory/courses','PUT',{content:[{code:'CS101',name:'Systems',lmsSource:'manual',
    workspaceRoot:root,defaultWorkflowId:'coursework-lab-pipeline',defaultTarget:'local',keywords:[]}]})
  const {todo} = await request('/api/ingest?sync=1','POST',{source:'manual',title:'Lab One',course:'CS101',
    body:'1. Implement the parser',rawDueText:new Date(now+20*3600000).toISOString()})
  const target = path.join(root,'cs101-lab-one')
  return {base,bridge,request,todo,target,dir,advance:hours=>{now+=hours*3600000}}
}

test('24h prep creates the SPEC once, binds the Todo and delivers a report to Inbox and Lead', {timeout:10000}, async t => {
  const {bridge,request,todo,target} = await fixture(t)
  assert.equal((await request('/api/schedules')).schedules.filter(x=>x.enabled).length,0)
  await bridge.tickDdl()
  const state = await request('/api/workbench')
  const updated = state.todos.find(x=>x.id===todo.id)
  assert.equal(updated.targetDir,target)
  assert.equal(updated.ddlPrepStatus,'drafted')
  assert.equal(typeof updated.ddlAlertsSent.h24,'string')
  assert.match(await readFile(path.join(target,'SPEC.md'),'utf8'),/Implement the parser/)
  assert.equal(state.inbox.filter(x=>x.title.startsWith('24h Auto-Prep Complete')).length,1)
  const chat=await request('/api/comms/rooms/dm-lead/messages')
  assert.match(JSON.stringify(chat),/24h Auto-Prep Complete/)
  await bridge.tickDdl()
  assert.equal((await request('/api/workbench')).inbox.filter(x=>x.title.startsWith('24h Auto-Prep Complete')).length,1)
})

test('the 3h guardian pulse is urgent and cannot repeat', {timeout:10000}, async t => {
  const {base,bridge,request,todo,advance}=await fixture(t)
  await bridge.tickDdl()
  const desk=new WebSocket(base.replace('http:','ws:')+'/ws')
  await once(desk,'open')
  t.after(()=>desk.terminate())
  const frames=[]
  desk.on('message',raw=>frames.push(JSON.parse(raw)))
  const subscribed=new Promise(resolve=>{
    function onFrame(raw) {
      if (JSON.parse(raw).type!=='workbench') return
      desk.off('message',onFrame)
      resolve()
    }
    desk.on('message',onFrame)
  })
  desk.send(JSON.stringify({type:'workbench.subscribe'}))
  await subscribed
  advance(18)
  await bridge.tickDdl()
  await bridge.tickDdl()
  const {todos}=await request('/api/workbench')
  assert.equal(todos.find(item=>item.id===todo.id).ddlUrgent,true)
  assert.equal(frames.filter(frame=>frame.type==='jarvis_alert'&&frame.payload.stage==='h3'&&frame.payload.urgent).length,1)
})

test('schedule endpoints safely run a local mock and persist across restart', {timeout:10000}, async t => {
  const {dir,bridge,request}=await fixture(t)
  const schedule=await request('/api/schedules','POST',{name:'Test patrol',id:'local-patrol',jobType:'web_patrol',
    enabled:false,cron:'0 8 * * *',config:{mode:'mock',urls:['https://example.org/feed']}})
  assert.equal(schedule.nextRunAt,null)
  const edited=await request('/api/schedules/local-patrol','PATCH',{cron:null,intervalMinutes:15,enabled:true})
  assert.equal(edited.nextRunAt,'2026-12-03T01:15:00.000Z')
  await request('/api/schedules/local-patrol/run-now','POST')
  for (let attempt=0;attempt<30;attempt++) {
    const list=await request('/api/schedules')
    if (list.schedules.find(job=>job.id==='local-patrol').lastStatus!=='running') break
    await new Promise(resolve=>setTimeout(resolve,15))
  }
  assert.equal((await request('/api/schedules')).schedules.find(job=>job.id==='local-patrol').lastStatus,'completed')
  await bridge.close()
  const restarted=await startBridge({port:0,dataDir:dir})
  try {
    const endpoint='http://127.0.0.1:'+restarted.port+'/api/schedules'
    const {schedules}=await (await fetch(endpoint)).json()
    assert.equal(schedules.find(job=>job.id==='local-patrol').lastStatus,'completed')
    assert.equal((await fetch(endpoint+'/local-patrol',{method:'DELETE'})).status,200)
  } finally { await restarted.close() }
})

test('vault endpoints redact credentials and keep them out of memory and workbench files', async t => {
  const {base,request,dir}=await fixture(t)
  const raw='phase6-fixture-token-9120'
  const status=await request('/api/secrets/githubToken','PUT',{value:raw})
  assert.deepEqual(status.githubToken,{configured:true,source:'file',hint:'…9120'})
  assert.doesNotMatch(JSON.stringify(await request('/api/secrets')),new RegExp(raw))
  const bypass=await fetch(base+'/api/secrets',{headers:{Origin:'https://untrusted.example'}})
  assert.equal(bypass.status,403)
  const response=await fetch(base+'/api/memory/profile',{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({content:'Accidentally pasted '+raw})})
  assert.equal(response.status,400)
  assert.doesNotMatch(await readFile(path.join(dir,'memory','profile.md'),'utf8'),new RegExp(raw))
  const {todo}=await request('/api/ingest?sync=1','POST',{source:'manual',title:'Config example',body:'Accidentally pasted '+raw})
  assert.match(todo.requirements[0],/\[redacted\]/)
  assert.doesNotMatch(await readFile(path.join(dir,'workbench.json'),'utf8'),new RegExp(raw))
  assert.equal((await request('/api/secrets/githubToken','DELETE')).githubToken.configured,false)
})

async function openSpecGate(t) {
  const {base,bridge,request,todo,target} = await fixture(t)
  await mkdir(target)
  const file=path.join(target,'SPEC.md')
  await writeFile(file,'Human draft')
  const desk=new WebSocket(base.replace('http:','ws:')+'/ws')
  await once(desk,'open')
  t.after(()=>desk.terminate())
  const pending = new Promise(resolve=>desk.on('message',raw=>{
    const text=JSON.parse(raw)
    if(text.type==='slot' && text.slot?.status==='NEEDS_APPROVAL')resolve(text.slot)
    for (const slot of (text.slots ?? [])) if(slot.status==='NEEDS_APPROVAL')resolve(slot)
  }))
  const tick=bridge.tickDdl()
  const slot=await pending
  const decide=decision=>desk.send(JSON.stringify({type:decision,approvalId:slot.pendingApproval.id,slotId:slot.id}))
  return {request,todo,file,tick,decide}
}

test('existing SPEC pauses at the Orange Key and abort preserves original bytes', {timeout:10000}, async t => {
  const {request,todo,file,tick,decide}=await openSpecGate(t)
  assert.equal(await readFile(file,'utf8'),'Human draft')
  assert.equal((await request('/api/workbench')).todos.find(x=>x.id===todo.id).ddlPrepStatus,'needs_approval')
  decide('abort')
  await tick
  assert.equal(await readFile(file,'utf8'),'Human draft')
})

test('Orange Key approval replaces the inspected SPEC and links the Todo', {timeout:10000}, async t => {
  const {request,todo,file,tick,decide}=await openSpecGate(t)
  decide('approve')
  await tick
  assert.match(await readFile(file,'utf8'),/Implement the parser/)
  const prepared=(await request('/api/workbench')).todos.find(x=>x.id===todo.id)
  assert.equal(prepared.ddlPrepStatus,'drafted')
  assert.equal(prepared.targetDir,path.dirname(file))
})

test('editing SPEC while the Orange Key is pending preserves the concurrent draft', {timeout:10000}, async t => {
  const {request,todo,file,tick,decide}=await openSpecGate(t)
  await writeFile(file,'Edited during approval')
  decide('approve')
  await tick
  assert.equal(await readFile(file,'utf8'),'Edited during approval')
  assert.equal((await request('/api/workbench')).todos.find(x=>x.id===todo.id).ddlPrepStatus,'skipped')
})
