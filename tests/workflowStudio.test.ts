import assert from 'node:assert/strict'
import test from 'node:test'
import { Position } from '@xyflow/react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { builtInWorkflows, courseworkWorkflow } from '../daemon/template.mjs'
import { validateWorkflowGraph, workflowNodeTier } from '../daemon/workflowValidator.mjs'
import type { Run, Workflow } from '../src/ui/workbenchClient'
import NodeInspectorPanel from '../src/ui/workflow/NodeInspectorPanel'
import * as layout from '../src/ui/workflow/workflowLayout'
import { CARD_HEIGHT, CARD_WIDTH, createConnection, fromFlowGraph, GRID, tidyWorkflow, toFlowGraph } from '../src/ui/workflow/workflowLayout'

const template=()=>structuredClone(courseworkWorkflow) as Workflow

test('Daily Ops graph types and execution targets survive canvas conversion', () => {
  assert.deepEqual(builtInWorkflows.map(graph => graph.id), ['coursework-lab-pipeline', 'daily-briefing-pipeline'])
  const graph: Workflow = { id: 'daily-ops-copy', name: 'Daily Ops', description: '', nodes: [], edges: [] }
  const configs: [Workflow['nodes'][number]['type'], Workflow['nodes'][number]['config']][] = [
    ['trigger', {}], ['github_sync', { mode: 'mock' }], ['email_digest', { mode: 'mock' }],
    ['email_send', { mode: 'mock', to: 'fixture@example.test', subject: 'Fixture', body: 'Mock sample' }],
    ['file_archive', { dryRun: true }], ['web_patrol', { mode: 'mock', urls: ['https://example.test/feed'] }],
    ['agent_run', { role: 'spec', provider: 'mock', promptTemplate: 'Draft the fixture.', executionTarget: 'instabox', snapshotBeforeRun: true }],
    ['agent_run', { role: 'repair', provider: 'mock', promptTemplate: 'Review the fixture.', executionTarget: 'local' }],
  ]
  graph.nodes = configs.map(([type, config], index) => ({ id: `node-${index}`, type, label: type,
    config, position: { x: index * 240, y: 60 } }))
  graph.edges = graph.nodes.slice(1).map((node, index) => ({ id: `wire-${index}`, source: graph.nodes[index].id, target: node.id }))
  assert.deepEqual(validateWorkflowGraph(graph).errors, [])
  assert.equal(workflowNodeTier('email_send'), 'TIER_1_ORANGE_KEY_GATE')
  const { nodes, edges } = toFlowGraph(graph)
  const restored = fromFlowGraph(graph, nodes, edges)
  assert.deepEqual(restored, graph)
  function inspector(index: number) {
    return renderToStaticMarkup(createElement(NodeInspectorPanel, { workflow: restored,
      selection: { kind: 'node', id: graph.nodes[index].id }, readOnly: false, onChange() {}, onSelect() {} }))
  }
  const remote = inspector(6)
  assert.match(remote, /aria-pressed="true">InstaBox/)
  assert.match(remote, /checked=""\/>Snapshot before run/)
  assert.match(remote, />Antigravity<\/span>/)
  assert.match(remote, /aria-label="Bash"/)
  const local = inspector(7)
  assert.match(local, /aria-pressed="true">Local/)
  assert.doesNotMatch(local, /Snapshot before run/)
  assert.doesNotMatch(local, /aria-label="Bash"/)
})

test('flow conversion preserves definitions, optional handles, split outputs, custom config and precise positions',()=>{
  const graph=template()
  graph.revision=4
  graph.nodes[0].position={x:-32.5,y:65.125}
  graph.nodes[1].config.workingSubpath='lab'
  graph.edges[0].targetHandle=null
  graph.edges.push({id:'successful',source:'test_check',target:'spec_gate',sourceHandle:'true',targetHandle:'in',label:'true'},
    {id:'exhausted',source:'loop_guard',target:'spec_gate',sourceHandle:'exhausted',label:'exhausted'})
  const {nodes,edges}=toFlowGraph(graph)
  assert.equal(nodes[1].data.definition.config.workingSubpath,'lab')
  assert.deepEqual(edges.filter(e=>e.source==='test_check').map(e=>e.sourceHandle).sort(),['false','true'])
  assert.deepEqual(edges.filter(e=>e.source==='loop_guard').map(e=>e.sourceHandle).sort(),['exhausted','retry'])
  assert.equal(edges.find(e=>e.id==='successful')?.targetHandle,'in')
  assert.deepEqual(fromFlowGraph(graph,nodes,edges),graph)
  nodes[0].position={x:48,y:80}
  const edited=fromFlowGraph(graph,nodes,edges)
  assert.deepEqual(edited.nodes[0].position,{x:48,y:80})
  assert.deepEqual(graph.nodes[0].position,{x:-32.5,y:65.125})
})
test('connections use real branch IDs and reject self-links, missing nodes, duplicate wires and unnamed splits',()=>{
  const graph=template()
  const wire={source:'test_check',target:'spec_gate',sourceHandle:'true',targetHandle:null}
  const created=createConnection(graph,wire)
  assert.equal(created?.label,'true');assert.equal(created?.sourceHandle,'true')
  graph.edges.push(created!)
  assert.equal(createConnection(graph,wire),null)
  assert.equal(createConnection(graph,{...wire,target:'missing'}),null)
  assert.equal(createConnection(graph,{...wire,target:wire.source}),null)
  assert.equal(createConnection(graph,{...wire,sourceHandle:null}),null)
  assert.equal(createConnection(graph,{...wire,sourceHandle:'retry'}),null)
})
test('tidy is deterministic and idempotent with guarded cycles, branching, disconnected and invalid drafts',()=>{
  const graph=template()
  graph.nodes.push({id:'planner',label:'Intake plan',type:'planner',config:{},position:{x:NaN,y:Infinity}},
    {id:'extra',label:'Extra task',type:'agent_run',config:{role:'repair'},position:{x:0,y:0}})
  graph.edges.push({id:'dangling',source:'missing',target:'trigger'},
    {id:'branch',source:'test_check',target:'extra',label:'true'})
  const tidy=tidyWorkflow(graph)
  assert.equal(tidy.nodes.length,graph.nodes.length)
  assert.deepEqual(tidy.edges,graph.edges)
  assert.deepEqual(tidyWorkflow(tidy),tidy)
  const positionMap=(w:Workflow)=>Object.fromEntries(w.nodes.map(n=>[n.id,n.position]))
  assert.deepEqual(positionMap(tidyWorkflow({...graph,nodes:graph.nodes.slice().reverse(),edges:graph.edges.slice().reverse()})),positionMap(tidy))
  for (const [i,n] of tidy.nodes.entries()){
    assert.ok(Number.isFinite(n.position.x) && Number.isFinite(n.position.y))
    assert.equal(n.position.x%GRID,0);assert.equal(n.position.y%GRID,0)
    for (const other of tidy.nodes.slice(i+1)) assert.ok(Math.abs(n.position.x-other.position.x)>=CARD_WIDTH ||
      Math.abs(n.position.y-other.position.y)>=CARD_HEIGHT,n.id+' overlaps '+other.id)
  }
  const positions=positionMap(tidy)
  assert.ok(positions.trigger.x<positions.spec_agent.x)
  assert.ok(positions.spec_agent.x<positions.spec_gate.x)
  assert.ok(positions.spec_gate.x<positions.test_check.x)
  assert.deepEqual(tidyWorkflow({...graph,nodes:[],edges:[]}).nodes,[])
})
test('run projection shows the actual active edge and completed steps without marking skipped branches complete',()=>{
  const graph=template()
  const run:Run={id:'fixture',workflowId:graph.id,todoId:'t',targetDir:'/lab',status:'waiting_approval',currentNodeId:'spec_gate',
    startedAt:'2026-01-01',nodeLogs:{},retryCounts:{loop_guard:2},completedNodeIds:['trigger','spec_agent'],activeEdgeId:'spec_agent-spec_gate'}
  const projection=toFlowGraph(graph,run,{kind:'node',id:'spec_gate'},{spec:'mock'})
  assert.equal(projection.nodes.find(n=>n.id==='spec_gate')?.data.waiting,true)
  assert.equal(projection.nodes.find(n=>n.id==='spec_agent')?.data.completed,true)
  assert.equal(projection.nodes.find(n=>n.id==='spec_agent')?.data.resolvedProvider,'mock')
  assert.equal(projection.nodes.find(n=>n.id==='repair_agent')?.data.completed,false)
  assert.equal(projection.nodes.find(n=>n.id==='loop_guard')?.data.retries,2)
  assert.deepEqual(projection.edges.filter(e=>e.animated).map(e=>e.id),[run.activeEdgeId])
  assert.ok(toFlowGraph(graph,{...run,status:'aborted'}).edges.every(e=>!e.animated))
})

test('Tidy Layout leaves vertical room before the repair lane and routes the retry tag below the return wire',()=>{
  const graph=tidyWorkflow(template())
  const position=(id:string)=>graph.nodes.find(node=>node.id===id)!.position!
  const testNode=position('test_check'), repair=position('repair_agent'), guard=position('loop_guard')
  assert.equal(position('scaffold_agent').y,testNode.y)
  assert.equal(guard.y,repair.y)
  assert.ok(repair.y-testNode.y-CARD_HEIGHT>=96)
  assert.deepEqual(graph.edges,template().edges)
  const ports={sourcePosition:Position.Right,targetPosition:Position.Left}
  const retry=layout.workflowEdgeGeometry('retry',{...ports,sourceX:guard.x+CARD_WIDTH,sourceY:guard.y+76,targetX:repair.x,targetY:repair.y+64})
  const failed=layout.workflowEdgeGeometry('false',{...ports,sourceX:testNode.x+CARD_WIDTH,sourceY:testNode.y+103,targetX:guard.x,targetY:guard.y+64})
  assert.ok(retry[2] > guard.y+CARD_HEIGHT+16)
  assert.ok(failed[2] > testNode.y+CARD_HEIGHT && failed[2] < guard.y)
  assert.ok(failed[1] > repair.x+CARD_WIDTH+40)
  const wires=toFlowGraph(graph).edges
  assert.notEqual(wires.find(edge=>edge.id==='loop_guard-repair_agent')?.type,'smoothstep')
})

