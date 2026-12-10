import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once, on } from 'node:events'
import WebSocket from 'ws'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { openStore, defaultSettings } from './store.mjs'
import { heuristicPlan, planItem } from './planner.mjs'
import { courseworkWorkflow } from './template.mjs'

const moodle={source:'scnu-moodle',title:'实验报告',course:'操作系统',url:'https://moodle.scnu.edu.cn/mod/assign/view.php?id=42',
  rawDueText:'截止时间：2026-12-15 23:59',body:'1. 完成实验\n2. 提交报告',capturedAt:'2026-12-01T09:00:00Z'}

test('CLI planner reads structured stdout and falls back when a local CLI times out',async t=>{
  const dir=await temp(t), original=process.env.PATH
  const plan={title:'Parsed through stdin',priority:'low',dueAt:null,course:'OS',requirements:['Write report'],recommendedWorkflowId:courseworkWorkflow.id}
  const script=process.platform==='win32'?join(dir,'fixture.cjs'):join(dir,'claude')
  const header=process.platform==='win32'?'':'#!'+process.execPath+'\n'
  const result=JSON.stringify({result:JSON.stringify(plan)})
  await writeFile(script,header+`let text='';process.stdin.on('data',c=>text+=c);process.stdin.on('end',()=>{if(text.includes('实验报告'))console.log(${JSON.stringify(result)})});`,{mode:0o700})
  if(process.platform==='win32')await writeFile(join(dir,'claude.cmd'),`@"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`)
  process.env.PATH=dir
  t.after(()=>{process.env.PATH=original})
  const settings={...defaultSettings,plannerMode:'cli'}
  assert.equal((await planItem(moodle,settings,[courseworkWorkflow],{timeoutMs:3000})).title,plan.title)
  await writeFile(script,header+'setTimeout(()=>{},10000)')
  assert.equal((await planItem(moodle,settings,[courseworkWorkflow],{timeoutMs:120})).title,moodle.title)
})
async function temp(t){const dir=await mkdtemp(join(tmpdir(),'mattie-store-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir}
async function fixture(t){
  const dir=await temp(t),bridge=await startBridge({port:0,dataDir:dir});t.after(()=>bridge.close())
  const base='http://127.0.0.1:'+bridge.port
  const call=async(path,method='GET',body,headers={})=>{
    const r=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)})
    return {status:r.status,data:await r.json()}
  }
  return {base,call,dir,bridge}
}

test('atomic store serializes concurrent updates, rolls back rejected mutations, reopens and recovers interrupted runs',async t=>{
  const dir=await temp(t),store=await openStore(dir)
  try {
    await assert.rejects(openStore(dir))
    await Promise.all(Array.from({length:16},(_,i)=>store.update(d=>{d.inbox.push({id:String(i),status:'new'})})))
    await assert.rejects(store.update(d=>{d.inbox=[];throw Error('cancel update')}))
    assert.equal(store.read().inbox.length,16)
    await store.update(d=>{
      d.todos.push({id:'t',status:'running',activeRunId:'r'})
      d.runs.push({id:'r',todoId:'t',status:'waiting_approval',currentNodeId:'gate',nodeLogs:{}})
    })
  } finally {await store.close()}
  const reopened=await openStore(dir)
  try{
    assert.equal(reopened.read().runs[0].status,'failed')
    assert.equal(reopened.read().todos[0].activeRunId,null)
    assert.equal(JSON.parse(await readFile(join(dir,'workbench.json'),'utf8')).inbox.length,16)
    assert.ok(!(await readdir(dir)).some(f=>f.endsWith('.tmp')))
  }finally{await reopened.close()}
})

test('concurrent sync/async captures normalize source URL, deduplicate, triage and archive',async t=>{
  const {call}=await fixture(t)
  const tasks=await Promise.all([call('/api/ingest','POST',moodle),call('/api/ingest?sync=1','POST',{...moodle,url:moodle.url+'&utm_source=test#description'})])
  assert.equal(tasks.filter(r=>r.data.duplicate).length,1)
  const {data}=await call('/api/workbench')
  assert.equal(data.inbox.length,1); assert.equal(data.todos.length,1)
  const todo=data.todos[0]
  assert.deepEqual(todo.requirements,['完成实验','提交报告'])
  assert.equal(todo.course,'操作系统')
  assert.equal(todo.dueAt,'2026-12-15T15:59:00.000Z')
  assert.equal(todo.status,'pending_approval')
  assert.equal((await call('/api/todos/'+todo.id+'/approve','POST',{})).status,400)
  assert.equal((await call('/api/settings','PATCH',{apiKey:'fixture-only'})).status,400)
  assert.equal((await call('/api/todos/'+todo.id,'PATCH',{archived:true})).data.archived,true)
  assert.equal((await call('/api/workbench')).data.inbox[0].status,'archived')
})

test('English coursework triage uses metadata and handles missing or invalid dates',()=>{
  const item={...moodle,source:'abdn-blackboard',title:'Systems lab',course:'',rawDueText:'Due: 15 Dec 2026',
    body:'Module: CS101\n- Implement the parser\n• Submit tests'}
  const p=heuristicPlan(item)
  assert.equal(p.dueAt,'2026-12-15T23:59:00.000Z');assert.equal(p.course,'CS101')
  assert.deepEqual(p.requirements,['Implement the parser','Submit tests'])
  assert.equal(heuristicPlan({...item,rawDueText:'31 Feb 2026'}).dueAt,null)
})

test('LMS deadlines normalize Chinese and UK wall times independently of the daemon timezone', () => {
  for (const rawDueText of ['2026年12月15日 星期二 23:59', '2026-12-15 23:59']) {
    assert.equal(heuristicPlan({ ...moodle, rawDueText }).dueAt, '2026-12-15T15:59:00.000Z')
  }
  const uk = { ...moodle, source: 'abdn-blackboard' }
  for (const rawDueText of ['15 Dec 2026, 17:00', '15 December 2026 at 17:00', '15/12/2026 17:00']) {
    assert.equal(heuristicPlan({ ...uk, rawDueText }).dueAt, '2026-12-15T17:00:00.000Z')
  }
  assert.equal(heuristicPlan({ ...uk, rawDueText: '15/07/2026 17:00' }).dueAt, '2026-07-15T16:00:00.000Z')
  assert.equal(heuristicPlan({ ...uk, rawDueText: '2026-12-15T17:00:00-05:00' }).dueAt, '2026-12-15T22:00:00.000Z')
  assert.equal(heuristicPlan({ ...uk, rawDueText: '31/02/2026 17:00' }).dueAt, null)
  assert.equal(heuristicPlan({ ...uk, rawDueText: '', body: 'Closes: 15 Dec 2026, 17:00' }).dueAt, '2026-12-15T17:00:00.000Z')
})

test('workflow HTTP CRUD persists, reports graph errors, protects active runs and streams graph revisions', {timeout:15000},async t=>{
  const {base,call,dir,bridge}=await fixture(t)
  const graph=structuredClone(courseworkWorkflow)
  const stock='/api/workflows/'+graph.id
  const custom='/api/workflows/lesson'
  const desk=new WebSocket(base.replace('http:','ws:')+'/ws')
  const frames=on(desk,'message')
  await once(desk,'open');t.after(()=>desk.terminate())
  desk.send(JSON.stringify({type:'workbench.subscribe'}))
  for await(const [raw] of frames){if(JSON.parse(raw).type==='workbench')break}
  const pushes=on(desk,'message')
  // Two clients submitting the same ID cannot both acquire it.
  const results=await Promise.all([1,2].map(()=>call('/api/workflows','POST',{...graph,id:'lesson'})))
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409])
  let saved=results.find(r=>r.status===200).data
  const update=(await pushes.next()).value
  assert.ok(JSON.parse(update[0]).workflows.some(w=>w.id==='lesson'))
  await pushes.return()
  assert.equal((await call(custom,'PUT',{...saved,name:'Lab notes'})).data.name,'Lab notes')
  assert.equal((await call(custom,'PUT',{...saved,name:'Old edit'})).status,409)
  for(const bad of [
    w=>{w.nodes=w.nodes.filter(n=>n.type!=='trigger')},w=>w.nodes.push({...w.nodes[0],id:'other-trigger'}),
    w=>{w.nodes.find(n=>n.type==='agent_run').config.provider='unsupported'},
    w=>{w.nodes.find(n=>n.type==='loop_guard').config.maxRetries=11},w=>{w.edges[0].target='missing'},
  ]){
    const w=structuredClone(graph);bad(w)
    const response=await call(custom,'PUT',{...w,id:'lesson'})
    assert.equal(response.status,400);assert.ok(response.data.errors.length)
  }
  const clone=await call(stock+'/duplicate','POST',{})
  assert.equal(clone.status,200);assert.notEqual(clone.data.id,graph.id)
  assert.equal((await call(stock,'DELETE',{})).status,409)
  assert.equal((await call(stock,'PUT',{...graph,name:'Edited stock'})).status,200)
  assert.equal((await call(stock+'/reset','POST',{})).data.name,graph.name)
  const todo=(await call('/api/ingest?sync=1','POST',moodle)).data.todo
  await call('/api/settings','PATCH',{defaultAgents:{spec:'mock',scaffold:'mock',repair:'mock'}})
  await call('/api/todos/'+todo.id,'PATCH',{targetDir:dir,workflowId:'lesson'})
  const run=await call('/api/todos/'+todo.id+'/approve','POST',{})
  assert.equal(run.status,200)
  assert.equal((await call(custom,'DELETE',{})).status,409)
  assert.equal((await call('/api/runs/'+run.data.id+'/abort','POST',{})).status,200)
  assert.equal((await call(custom,'DELETE',{})).status,200)
  assert.equal((await call('/api/workflows/'+clone.data.id+'/reset','POST',{})).status,409)
  assert.equal((await call(custom,'DELETE',{})).status,404)
  await bridge.close()
  const reopened=await openStore(dir)
  try{
    assert.ok(reopened.read().workflows.some(w=>w.id===clone.data.id))
    assert.ok(!reopened.read().workflows.some(w=>w.id==='lesson'))
    assert.equal(reopened.read().runs.at(-1).workflowSnapshot.name,'Lab notes')
  }finally{await reopened.close()}
})

test('compatible planner accepts structured JSON from a local fixture and falls back on invalid response or missing key',async t=>{
  const before=process.env.MATTIE_PLANNER_API_KEY;process.env.MATTIE_PLANNER_API_KEY='local-test-value'
  t.after(()=>{if(before===undefined)delete process.env.MATTIE_PLANNER_API_KEY;else process.env.MATTIE_PLANNER_API_KEY=before})
  let malformed=false
  const server=createServer(async(req,res)=>{
    assert.equal(req.url,'/v1/chat/completions')
    const chunks=[];for await(const c of req)chunks.push(c)
    assert.equal(JSON.parse(Buffer.concat(chunks)).response_format.type,'json_object')
    res.end(JSON.stringify({choices:[{message:{content:malformed?'{}':JSON.stringify({title:'Parsed lab',priority:'low',dueAt:null,course:'OS',requirements:['Submit'],recommendedWorkflowId:courseworkWorkflow.id})}}]}))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r))})
  const settings={...defaultSettings,plannerMode:'api',apiBaseUrl:'http://127.0.0.1:'+server.address().port,apiModel:'fixture'}
  assert.equal((await planItem(moodle,settings,[courseworkWorkflow])).title,'Parsed lab')
  malformed=true
  assert.equal((await planItem(moodle,settings,[courseworkWorkflow])).title,moodle.title)
  delete process.env.MATTIE_PLANNER_API_KEY
  assert.equal((await planItem(moodle,settings,[courseworkWorkflow])).title,moodle.title)
})

test('extension token permits intake only, while a native desk can subscribe and use the drawer transport',async t=>{
  const {base,call}=await fixture(t)
  const origin='chrome-extension://'+'a'.repeat(32)
  const {token}=(await call('/api/ingest-token')).data
  assert.ok(token.length>20)
  assert.equal((await call('/api/ingest-token','GET',undefined,{Origin:origin})).status,403)
  assert.equal((await call('/api/ingest','POST',moodle,{Origin:origin})).status,401)
  assert.equal((await call('/api/ingest','POST',moodle,{Origin:origin,Authorization:'Bearer '+token})).status,200)
  const ws=new WebSocket(base.replace('http:','ws:')+'/ws',{origin})
  const stream=on(ws,'message');await once(ws,'open');t.after(()=>ws.terminate())
  ws.send(JSON.stringify({type:'ingest.auth',token}))
  const next=async()=>JSON.parse((await stream.next()).value[0])
  assert.deepEqual(await next(),{type:'ingest.ready'})
  ws.send(JSON.stringify({type:'ingest',id:'k',body:moodle}))
  const receipt=await next();assert.equal(receipt.body.duplicate,true);assert.equal(receipt.body.todo,undefined)
  const desk=new WebSocket(base.replace('http:','ws:')+'/ws')
  const updates=on(desk,'message');await once(desk,'open');t.after(()=>desk.terminate())
  assert.equal(JSON.parse((await updates.next()).value[0]).type,'snapshot')
  desk.send(JSON.stringify({type:'workbench.subscribe',countsOnly:true}))
  const counts=JSON.parse((await updates.next()).value[0]);assert.equal(counts.pendingTodoCount,1);assert.equal(counts.todos,undefined)
  desk.send(JSON.stringify({type:'workbench.request',id:'read',method:'GET',path:'/api/workbench'}))
  const board=JSON.parse((await updates.next()).value[0])
  assert.equal(board.body.todos.length,1);assert.equal(JSON.stringify(board).includes(token),false)
})
