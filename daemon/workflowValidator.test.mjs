import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { courseworkWorkflow } from './template.mjs'
import { createEngine } from './workflowEngine.mjs'
import { validateWorkflowGraph, upgradeLegacyWorkflow } from './workflowValidator.mjs'

const node = (id,type,config={})=>({id,type,label:id,position:{x:32,y:96},config})
const edge = (source,target,label)=>({id:[source,target,label].filter(Boolean).join('-'),source,target,...(label?{label}:{})})
const graph = (nodes,edges)=>({id:'edited',name:'Edited',nodes,edges})
const codes = workflow => validateWorkflowGraph(workflow).errors.map(error=>error.code)
const agent = (id,role,config={})=>node(id,'agent_run',{role,provider:'mock',promptTemplate:'Inspect {{title}}.',...config})

test('the canonical workflow and its nonmutating 4A upgrade validate',()=>{
  assert.deepEqual(validateWorkflowGraph(courseworkWorkflow),{valid:true,errors:[]})
  const legacy=structuredClone(courseworkWorkflow)
  for(const n of legacy.nodes){
    if(n.type==='agent_run') n.config={role:n.config.role}
    if(n.type==='approval_gate') n.config={}
  }
  delete legacy.edges.find(e=>e.source==='loop_guard').label
  const before=structuredClone(legacy)
  const upgraded=upgradeLegacyWorkflow(legacy)
  assert.deepEqual(legacy,before)
  assert.deepEqual(upgraded,courseworkWorkflow)
  assert.deepEqual(upgradeLegacyWorkflow(upgraded),upgraded)
})

test('structural errors identify duplicate IDs, missing endpoints, coordinates, self-loops and unreachable nodes',()=>{
  const fixture=graph([node('a','trigger'),node('b','trigger'),node('b','planner'),node('c','planner')],
    [edge('a','b'),edge('a','b'),edge('b','missing'),edge('b','b')])
  fixture.nodes[1].position.y=Infinity
  const errors=validateWorkflowGraph(fixture).errors
  for(const code of ['trigger_count','duplicate_node_id','duplicate_edge_id','dangling_edge','invalid_position','self_loop','unreachable_node']) {
    assert.ok(errors.some(e=>e.code===code && (e.edgeId||e.nodeId)),code)
  }
  assert.ok(codes(graph([node('x','planner')],[])).includes('trigger_count'))
  assert.ok(codes(graph([node('start','trigger'),node('x','shell')],[edge('start','x')])).includes('unknown_node_type'))
  assert.ok(codes(graph([node('toString','trigger')],[])).includes('invalid_node_id'))
})

test('agent provider, prompt, role, path, gate summary, conditions and guard bounds are validated',()=>{
  const base=structuredClone(courseworkWorkflow)
  function invalid(id,patch,code) {
    const copy=structuredClone(base)
    Object.assign(copy.nodes.find(n=>n.id===id).config,patch)
    assert.ok(validateWorkflowGraph(copy).errors.some(e=>e.code===code && e.nodeId===id))
  }
  invalid('spec_agent',{provider:'unknown'},'invalid_provider')
  invalid('spec_agent',{role:' '},'invalid_role')
  invalid('scaffold_agent',{promptTemplate:''},'invalid_prompt')
  invalid('spec_gate',{summary:' '},'invalid_gate_summary')
  invalid('test_check',{expression:'eval(lastStep)'},'invalid_expression')
  for(const maxRetries of [0,11,1.5]) invalid('loop_guard',{maxRetries},'invalid_retry_limit')
  for(const workingSubpath of ['..','x/../other','/tmp','C:relative','\\\\host\\share','foo/.hidden:stream','a./b','a\u0000b']) {
    invalid('spec_agent',{workingSubpath},'invalid_working_subpath')
  }
})

test('every cycle must consume a bounded retry, including a smaller cycle inside a guarded component',()=>{
  const guarded=graph([node('start','trigger'),node('guard','loop_guard',{maxRetries:1}),node('step','planner')],[
    edge('start','guard'),edge('guard','step','retry'),edge('step','guard')])
  assert.equal(validateWorkflowGraph(guarded).valid,true)
  const viaExhausted=structuredClone(guarded)
  viaExhausted.edges[1].label='exhausted'
  assert.ok(codes(viaExhausted).includes('unguarded_cycle'))
  const inner=graph([...guarded.nodes,node('branch','condition',{expression:'specFileExists'})],[
    edge('start','guard'),edge('guard','branch','retry'),edge('branch','step','true'),edge('branch','guard','false'),edge('step','branch')])
  const cycle=validateWorkflowGraph(inner).errors.find(e=>e.code==='unguarded_cycle')
  assert.ok(cycle.edgeId && cycle.nodeId)
  const noLabel=structuredClone(guarded)
  delete noLabel.edges[1].label
  assert.ok(codes(noLabel).includes('invalid_branch'))
  noLabel.edges[1].sourceHandle='retry'
  assert.equal(validateWorkflowGraph(noLabel).valid,true)
  noLabel.edges[1].label='exhausted'
  assert.ok(codes(noLabel).includes('invalid_branch'))
  const double=structuredClone(guarded)
  double.edges.push({...edge('guard','step','retry'),id:'second'})
  assert.ok(codes(double).includes('duplicate_branch'))
})

async function harness(t, definition, root, runner, askGate=async()=> 'approve') {
  const state={todos:[{id:'todo',title:'Greenhouse Lab',targetDir:root,workflowId:definition.id,status:'pending_approval',requirements:['Collect data']}],
    workflows:[definition],runs:[],settings:{defaultAgents:{spec:'mock',scaffold:'mock',repair:'mock'}}}
  const transitions=[]
  const store={read:()=>structuredClone(state),update:async fn=>{
    const value=fn(state)
    if(state.runs[0]) transitions.push({current:state.runs[0].currentNodeId,edge:state.runs[0].activeEdgeId})
    return structuredClone(value)
  }}
  const engine=createEngine({store,runner,askGate,reportSlot:async()=>{}})
  t.after(()=>engine.close())
  await engine.approve('todo')
  const deadline=Date.now()+5000
  while(!state.runs[0].finishedAt && Date.now()<deadline) await delay(10)
  assert.ok(state.runs[0].finishedAt)
  return {run:state.runs[0],transitions}
}

test('the engine executes edited prompts, scoped agent directories, named branches, gates and the saved snapshot',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'mattie-graph-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const lab=path.join(root,'lab')
  await mkdir(lab)
  const wf=graph([
    node('start','trigger'),agent('spec','spec',{provider:'codex',useDefaultProvider:true,workingSubpath:'lab'}),
    node('file','condition',{expression:'specFileExists'}),agent('check','reviewer',{provider:'zcode'}),
    node('failed','condition',{expression:'lastStep.exitCode !== 0'}),node('guard','loop_guard',{maxRetries:2}),
    node('gate','approval_gate',{summary:'Accept the two reviewed samples?'}),node('done','planner'),
  ],[edge('start','spec'),edge('spec','file'),edge('file','check','true'),edge('check','failed'),
    edge('failed','guard','true'),edge('guard','check','retry'),edge('guard','gate','exhausted'),edge('gate','done')])
  assert.deepEqual(validateWorkflowGraph(wf).errors,[])
  const calls=[],gates=[]
  const runner=async event=>{
    calls.push(event)
    if(event.role==='spec'){await writeFile(path.join(event.cwd,'SPEC.md'),'fixture');return {exitCode:0}}
    return {exitCode:9,output:'Synthetic failure'}
  }
  const {run,transitions}=await harness(t,wf,root,runner,async payload=>{gates.push(payload);return 'approve'})
  assert.equal(run.status,'completed')
  assert.equal(run.retryCounts.guard,2)
  assert.equal(calls.length,4)
  assert.deepEqual([calls[0].provider,calls[0].cwd],['mock',lab])
  assert.equal(calls[1].provider,'zcode')
  assert.match(calls[1].prompt,/Inspect Greenhouse Lab\./)
  assert.equal(gates[0].summary,'Accept the two reviewed samples?')
  assert.ok(transitions.some(s=>s.current==='gate' && s.edge==='guard-gate-exhausted'))
  assert.ok(run.completedNodeIds.includes('file') && run.completedNodeIds.includes('done'))
  assert.deepEqual(run.workflowSnapshot,wf)
  wf.name='Renamed afterwards'
  assert.equal(run.workflowSnapshot.name,'Edited')
})

test('a symlink or junction cannot move a configured agent subpath outside the approved target',async t=>{
  const parent=await mkdtemp(path.join(tmpdir(),'mattie-graph-scope-'))
  t.after(()=>rm(parent,{recursive:true,force:true}))
  const root=path.join(parent,'project'), outside=path.join(parent,'elsewhere')
  await Promise.all([mkdir(root),mkdir(outside)])
  await symlink(outside,path.join(root,'alias'),process.platform==='win32'?'junction':'dir')
  const wf=graph([node('start','trigger'),agent('a','reviewer',{workingSubpath:'alias'})],[edge('start','a')])
  const {run}=await harness(t,wf,root,()=>assert.fail('Out-of-scope agent launched'))
  assert.equal(run.status,'failed')
  assert.match(run.nodeLogs.a.at(-1),/leaves the approved workspace/)
})
