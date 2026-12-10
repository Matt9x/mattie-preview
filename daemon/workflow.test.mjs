import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import { createEngine, validateGraph } from './workflowEngine.mjs'
import { runAgent, runProcess } from './agentRunner.mjs'
import { courseworkWorkflow } from './template.mjs'

async function until(check, label) {
  const deadline = Date.now()+9000
  while (Date.now() < deadline) { const answer = await check(); if (answer) return answer; await delay(20) }
  assert.fail('Timed out: '+label)
}

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'mattie-engine-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  return root
}

async function desk(t, mockResult) {
  const root = await workspace(t)
  const target = path.join(root,'coursework')
  await mkdir(target)
  const server = await startBridge({port:0, dataDir:path.join(root,'state'),
    runner: opts => runAgent({...opts,node:{...opts.node,config:{...opts.node.config,mockResult}}})})
  const url = 'http://127.0.0.1:'+server.port
  const socket = new WebSocket(url.replace('http:','ws:')+'/ws')
  const frames = []
  socket.on('message',raw => frames.push(JSON.parse(raw)))
  await once(socket,'open')
  t.after(async () => { socket.terminate(); await server.close() })
  async function request(method, route, body) {
    const res = await fetch(url+route,{method,headers:{'Content-Type':'application/json'},body:body === undefined ? undefined : JSON.stringify(body)})
    return {status:res.status,body:await res.json()}
  }
  const settings = await request('PATCH','/api/settings',{plannerMode:'heuristic',defaultAgents:{spec:'mock',scaffold:'mock',repair:'mock'}})
  assert.equal(settings.status,200)
  const ingest = await request('POST','/api/ingest?sync=1',{source:'manual',course:'Testing',title:'Verify a demonstration',body:'- Run the test fixture.'})
  assert.equal(ingest.status,200)
  const todo = ingest.body.todo
  async function board() { return (await request('GET','/api/workbench')).body }
  async function runState(id,expected) {
    return until(async () => (await board()).runs.find(run=>run.id===id && run.status===expected),expected)
  }
  async function start() {
    assert.equal((await request('PATCH','/api/todos/'+todo.id,{targetDir:target})).status,200)
    const started = await request('POST','/api/todos/'+todo.id+'/approve',{})
    assert.equal(started.status,200)
    await runState(started.body.id,'waiting_approval')
    const gate = await until(() => frames.find(f=>f.type==='slot' && f.slot.status==='NEEDS_APPROVAL'),'desk gate')
    return {id:started.body.id,gate:gate.slot}
  }
  const decide = (slot,type) => socket.send(JSON.stringify({type,approvalId:slot.pendingApproval.id,slotId:slot.id}))
  return {target,todo,board,request,start,runState,decide,frames,url}
}

test('HTTP ingest and approval run the graph; a physical gate targets the spec slot; one repair succeeds', {timeout:20000}, async t => {
  const fixture = await desk(t,'fail-once')
  const {todo,request,frames,decide,start,runState,board} = fixture
  assert.equal((await request('POST','/api/todos/'+todo.id+'/approve',{})).status,400)
  const {id,gate} = await start()
  assert.match(await readFile(path.join(fixture.target,'SPEC.md'),'utf8'),/specification \(mock\)/)
  assert.equal((await request('POST','/api/todos/'+todo.id+'/approve',{})).status,409)
  const spec = frames.find(f=>f.type==='slot' && f.slot.status==='THINKING')
  assert.equal(gate.id,spec.slot.id)
  assert.equal(gate.provider,spec.slot.provider)
  decide(gate,'approve')
  const run = await runState(id,'completed')
  assert.equal(run.currentNodeId,'test_check')
  assert.equal(run.retryCounts.loop_guard,1)
  assert.match(run.nodeLogs.scaffold_agent.join('\n'),/Exit code 1/)
  assert.match(run.nodeLogs.repair_agent.join('\n'),/Exit code 0/)
  assert.equal((await board()).todos.find(t=>t.id===todo.id).status,'completed')
  assert.equal((await (await fetch(fixture.url+'/health')).json()).activeSlots,0)
})

test('three failed repairs exhaust the retry budget and release the slots', {timeout:20000}, async t => {
  const fixture = await desk(t,'always-fail')
  const {id,gate} = await fixture.start()
  fixture.decide(gate,'approve')
  const run = await fixture.runState(id,'failed')
  assert.equal(run.retryCounts.loop_guard,3)
  assert.equal(run.nodeLogs.repair_agent.filter(line=>/^Entered /.test(line)).length,3)
  assert.match(run.nodeLogs.loop_guard.at(-1),/Retry budget exhausted/)
  assert.equal((await fixture.board()).todos[0].activeRunId,null)
})

test('REST abort while awaiting the physical gate does not launch the scaffold', {timeout:20000}, async t => {
  const fixture = await desk(t)
  const {id,gate} = await fixture.start()
  const stopped = await fixture.request('POST','/api/runs/'+id+'/abort',{})
  assert.equal(stopped.body.status,'aborted')
  assert.equal(stopped.body.nodeLogs.scaffold_agent,undefined)
  assert.ok(fixture.frames.some(f=>f.type==='slot' && f.slot.id===gate.id && f.slot.pendingApproval))
  assert.equal((await (await fetch(fixture.url+'/health')).json()).activeSlots,0)
})

test('unknown expressions and unguarded cycles are rejected; a long guarded graph still hits the hard step budget', async t => {
  const invalid = structuredClone(courseworkWorkflow)
  invalid.nodes.find(n=>n.type==='condition').config.expression = 'new Function("return true")()'
  assert.throws(()=>validateGraph(invalid),/Unsupported condition/)
  const root = await workspace(t)
  const todo = {id:'A',workflowId:'loop',status:'pending_approval',targetDir:root}
  const node = (id,type,config={})=>({id,type,label:id,config,position:{x:0,y:0}})
  const edge = (source,target,label)=>({id:source+'-'+target,source,target,label})
  const invalidCycle = {nodes:[node('start','trigger'),node('cycle','planner')],edges:[edge('start','cycle'),edge('cycle','cycle')]}
  assert.throws(()=>validateGraph(invalidCycle),/connect to itself|cycle/)
  const graph={id:'loop',nodes:[node('start','trigger'),node('guard','loop_guard',{maxRetries:10})],edges:[edge('start','guard')]}
  for(let i=0;i<10;i++){
    graph.nodes.push(node('p'+i,'planner'))
    graph.edges.push(i===0 ? edge('guard','p0','retry') : edge('p'+(i-1),'p'+i))
  }
  graph.edges.push(edge('p9','guard'))
  const state = {todos:[todo],workflows:[graph],runs:[],settings:{}}
  const store = {read:()=>structuredClone(state),update:async fn => structuredClone(fn(state))}
  const engine = createEngine({store,reportSlot:async()=>{},askGate:()=>assert.fail()})
  t.after(()=>engine.close())
  const started = await engine.approve('A')
  const result = await until(()=>store.read().runs.find(r=>r.id===started.id && r.status==='failed'),'cycle failure')
  assert.match(result.nodeLogs[result.currentNodeId].at(-1),/step limit/)
})

test('a real child preserves exit codes, bounded redacted streams and optional planner stdout', async () => {
  const lines = []
  const mockSecret = 'private-fixture'
  const args = ['-e',"process.stdout.write('token: '+'private-fixture\\n');process.stderr.write('ok\\n');process.exitCode=7"]
  const result = await runProcess({executable:process.execPath,args,cwd:os.tmpdir(),onLog:(stream,line)=>lines.push([stream,line])})
  assert.equal(result.exitCode,7)
  assert.equal(result.stdout,undefined)
  assert.doesNotMatch(JSON.stringify(lines),new RegExp(mockSecret))
  assert.ok(lines.some(([stream,line])=>stream==='stderr' && line==='ok'))
  const json = JSON.stringify({requirements:['x'.repeat(500)]})
  const captured = await runProcess({executable:process.execPath,args:['-e','process.stdin.pipe(process.stdout)'],
    cwd:os.tmpdir(),input:json,collectStdout:true})
  assert.equal(captured.stdout,json)
})

test('cancellation terminates a real child and its grandchild', {timeout:14000}, async t => {
  const cwd = await workspace(t)
  const heartbeat = path.join(cwd,'heartbeat.txt')
  const grandson = "const fs=require('node:fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),25)"
  const parent = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'inherit'});setInterval(()=>{},1000)"
  const control = new AbortController()
  const result = runProcess({executable:process.execPath,args:['-e',parent,grandson,heartbeat],cwd,signal:control.signal})
  const cancelled = assert.rejects(result)
  t.after(()=>control.abort())
  await until(async()=>{try{return (await readFile(heartbeat)).length>1}catch{return false}},'live grandchild')
  control.abort()
  await cancelled
  const stopped = (await readFile(heartbeat)).length
  await delay(130)
  assert.equal((await readFile(heartbeat)).length,stopped)
})

test('a successful headless CLI fixture cannot turn a failing workspace test into a passing run', async t => {
  const cwd = await workspace(t)
  // This stub is on a test-only PATH; it never invokes a model.
  const file = path.join(cwd,'fake.js')
  await writeFile(file,"process.stdin.resume();process.stdin.on('end',()=>console.log('Tests passed, according to the CLI'));")
  if (process.platform==='win32') {
    await writeFile(path.join(cwd,'codex.cmd'), '@"' + process.execPath + '" "%~dp0fake.js" %*\r\n')
  } else {
    const script = path.join(cwd,'codex')
    await writeFile(script,'#!/usr/bin/env node\n'+await readFile(file,'utf8')); await chmod(script,0o755)
  }
  const before = process.env.PATH
  process.env.PATH = cwd + path.delimiter + before
  t.after(()=>{process.env.PATH=before})
  const logs = []
  await writeFile(path.join(cwd,'SPEC.md'),'Preexisting real specification.')
  const options = {provider:'codex',role:'spec',prompt:'fixture',cwd,signal:new AbortController().signal,
    onLog:(_stream,line)=>logs.push(line),node:{config:{}}}
  await assert.rejects(runAgent(options), { code: 'NEEDS_APPROVAL' })
  const stale = await runAgent({ ...options, askPatchApproval: async approval => {
    assert.equal(approval.command, 'Overwrite existing SPEC.md')
    return 'approve'
  } })
  assert.equal(stale.verification,'unverified-spec')
  assert.equal(stale.exitCode,1)
  const mock = await runAgent({...options,provider:'mock'})
  assert.equal(mock.exitCode,0)
  assert.equal(await readFile(path.join(cwd,'SPEC.md'),'utf8'),'Preexisting real specification.')
  const result = await runAgent({provider:'codex',role:'scaffold',prompt:'fixture',cwd,signal:new AbortController().signal,
    onLog:(_stream,line)=>logs.push(line),node:{config:{testCommand:['node','-e','process.exitCode=9']}}})
  assert.equal(result.exitCode,9)
  assert.equal(result.verification,'test-process')
  assert.match(logs.join('\n'),/Workspace test process exit code: 9/)
})
