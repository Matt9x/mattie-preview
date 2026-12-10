import { getSmoothStepPath, MarkerType, type Connection, type Edge, type Node, type XYPosition } from '@xyflow/react'
import type { Run, Workflow } from '../workbenchClient'

export type DefinitionNode = Workflow['nodes'][number]
export type DefinitionEdge = Workflow['edges'][number]
export type CanvasSelection = {kind:'node'|'edge';id:string} | null
export type FlowNode = Node<{
  definition: DefinitionNode; active: boolean; waiting: boolean; completed: boolean; retries: number; resolvedProvider?: string
  inputAliases:string[]
}, 'braun'>
export type FlowEdge = Edge<{definition: DefinitionEdge}>
export const CARD_WIDTH = 220
export const CARD_HEIGHT = 120
export const GRID = 16
export const snap = (n: number) => Math.round(n / GRID) * GRID

const liveStatuses = new Set(['running','waiting_approval'])

export function workflowEdgeGeometry(branch: string | null | undefined, ports: Parameters<typeof getSmoothStepPath>[0]) {
  const {sourceX,sourceY,targetX,targetY} = ports
  const retry = branch === 'retry'
  // A backward retry between cards on the same row runs below both of them.
  // The repair card's return wire can then rise from its output without sharing the label's lane.
  const centerY = retry && sourceX > targetX && Math.abs(sourceY - targetY) <= CARD_HEIGHT / 2
    ? Math.max(sourceY,targetY) + CARD_HEIGHT * .75 : undefined
  const [path,x,y] = getSmoothStepPath({...ports,centerY,offset:retry ? 30 : 26,borderRadius:8})
  return [path,branch === 'false' ? x + 38 : x,y - 10] as const
}

export function branchHandles(type?: string): string[] {
  if (type === 'condition') return ['true','false']
  if (type === 'loop_guard') return ['retry','exhausted']
  return []
}
function sourceHandle(edge: DefinitionEdge, source?: DefinitionNode) {
  const branches = branchHandles(source?.type)
  return edge.sourceHandle || (branches.includes(edge.label ?? '') ? edge.label : undefined)
}
function validPosition(p?: XYPosition): p is XYPosition {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y)
}

export function toFlowGraph(workflow: Workflow, run?: Run | null, selected: CanvasSelection = null, defaultAgents?:Record<string,string>) {
  const byId = new Map(workflow.nodes.map(n => [n.id,n]))
  const inputAliases=new Map<string,Set<string>>()
  for(const edge of workflow.edges){
    if(!edge.targetHandle || edge.targetHandle==='in')continue
    const ids=inputAliases.get(edge.target) ?? new Set<string>()
    ids.add(edge.targetHandle);inputAliases.set(edge.target,ids)
  }
  const activeId = run && liveStatuses.has(run.status) ? run.currentNodeId : undefined
  // Old persisted runs lack traversal markers. Only claim completion if an engine log records a successful step.
  const done = new Set(run?.completedNodeIds ?? Object.entries(run?.nodeLogs ?? {})
    .filter(([,lines]) => lines.some(line => /^Exit code 0(?:\b|$)|^Approved at the desk\./.test(line))).map(([id]) => id))
  const nodes: FlowNode[] = workflow.nodes.map((n,i) => ({
    id:n.id, type:'braun', position:validPosition(n.position) ? {...n.position} : {x:i*288,y:0},
    width:CARD_WIDTH, height:CARD_HEIGHT, measured:{width:CARD_WIDTH,height:CARD_HEIGHT},
    selected:selected?.kind==='node' && selected.id===n.id,
    deletable:n.type!=='trigger', ariaLabel:n.label+' ('+n.type.replaceAll('_',' ')+')',
    data:{definition:n,inputAliases:[...(inputAliases.get(n.id) ?? [])],active:n.id===activeId,waiting:n.id===activeId && run?.status==='waiting_approval',
      completed:done.has(n.id) && n.id!==activeId,retries:Math.max(0,run?.retryCounts?.[n.id] ?? 0),
      resolvedProvider:n.config.useDefaultProvider && typeof n.config.role==='string' ? defaultAgents?.[n.config.role] : undefined},
  }))
  const edges: FlowEdge[] = workflow.edges.map(e => {
    const handle = sourceHandle(e,byId.get(e.source))
    const active = !!activeId && (run?.activeEdgeId ? run.activeEdgeId===e.id : e.target===activeId)
    return {
      id:e.id,source:e.source,target:e.target,sourceHandle:handle,targetHandle:e.targetHandle,
      type:handle==='retry' || handle==='false' ? 'branch' : 'smoothstep',
      label:(e.label || (branchHandles(byId.get(e.source)?.type).length ? handle : undefined))?.toUpperCase(),labelBgPadding:[5,2],labelBgBorderRadius:2,
      selected:selected?.kind==='edge' && selected.id===e.id, animated:active, interactionWidth:22,
      className:active?'wf-active-edge':'',ariaLabel:'Connection from '+e.source+' to '+e.target+(handle?' · '+handle:''),
      markerEnd:{type:MarkerType.ArrowClosed,width:12,height:12,color:active?'#ff4f00':'#7a7872'},
      data:{definition:e},
    }
  })
  return {nodes,edges}
}

/** Keep optional wire handles, configuration and custom edge labels exactly as stored during a layout edit. */
export function fromFlowGraph(workflow: Workflow, nodes: FlowNode[], edges: FlowEdge[]): Workflow {
  const byId = new Map(nodes.map(n=>[n.id,n.data.definition]))
  return {...workflow,
    nodes:nodes.map(n=>({...n.data.definition,id:n.id,position:validPosition(n.position)?{...n.position}:{x:0,y:0}})),
    edges:edges.map(e=>{
      const old=e.data?.definition
      const result:DefinitionEdge={...old,id:e.id,source:e.source,target:e.target}
      if (!old || sourceHandle(old,byId.get(old.source))!==(e.sourceHandle || undefined)) {
        if(e.sourceHandle)result.sourceHandle=e.sourceHandle
        else delete result.sourceHandle
        if(branchHandles(byId.get(e.source)?.type).includes(e.sourceHandle ?? ''))result.label=e.sourceHandle!
      }
      if((e.targetHandle ?? undefined)!==(old?.targetHandle ?? undefined)) {
        if(e.targetHandle)result.targetHandle=e.targetHandle
        else delete result.targetHandle
      }
      return result
    }),
  }
}

export function createConnection(workflow:Workflow, wire:Connection):DefinitionEdge | null {
  const source=workflow.nodes.find(n=>n.id===wire.source),target=workflow.nodes.find(n=>n.id===wire.target)
  if(!source || !target || source.id===target.id)return null
  const handles=branchHandles(source.type)
  const branch=wire.sourceHandle || undefined
  if(handles.length && !handles.includes(branch ?? ''))return null
  if(!handles.length && branch && branch!=='out')return null
  if(workflow.edges.some(e=>e.source===wire.source && e.target===wire.target &&
    (!handles.length || sourceHandle(e,source)===branch)))return null
  const edge:DefinitionEdge={id:'edge-'+crypto.randomUUID(),source:source.id,target:target.id}
  if(branch)edge.sourceHandle=branch
  if(handles.length)edge.label=branch
  if(wire.targetHandle)edge.targetHandle=wire.targetHandle
  return edge
}

/** Lay out the acyclic graph of strongly connected components. Each repair loop gets its own return lane. */
export function tidyWorkflow(workflow: Workflow): Workflow {
  const ids=workflow.nodes.map(n=>n.id).sort()
  const outgoing=new Map(ids.map(id=>[id,[] as string[]])), incoming=new Map(ids.map(id=>[id,[] as string[]]))
  for(const {source,target} of workflow.edges){
    if(!outgoing.has(source) || !incoming.has(target))continue
    outgoing.get(source)!.push(target);incoming.get(target)!.push(source)
  }
  for(const edges of [...outgoing.values(),...incoming.values()])edges.sort()
  const seen=new Set<string>(), finish:string[]=[]
  function visit(id:string, graph:Map<string,string[]>, result:string[]) {
    if(seen.has(id))return
    seen.add(id)
    for(const next of graph.get(id) ?? [])visit(next,graph,result)
    result.push(id)
  }
  for(const id of ids)visit(id,outgoing,finish)
  seen.clear()
  const groups:string[][]=[],owner=new Map<string,number>()
  for(const id of finish.reverse()){
    if(seen.has(id))continue
    const members:string[]=[]
    visit(id,incoming,members)
    for(const m of members)owner.set(m,groups.length)
    groups.push(members)
  }
  const children=groups.map(()=>new Set<number>()), degree=groups.map(()=>0), column=groups.map(()=>0)
  const entries=new Set<string>()
  for(const e of workflow.edges){
    const a=owner.get(e.source),b=owner.get(e.target)
    if(a===undefined || b===undefined || a===b)continue
    entries.add(e.target)
    if(!children[a].has(b)){children[a].add(b);degree[b]++}
  }
  const index=new Map(workflow.nodes.map(n=>[n.id,n]))
  for(const group of groups)group.sort((a,b)=>Number(entries.has(b))-Number(entries.has(a)) ||
    Number(index.get(b)?.type==='condition')-Number(index.get(a)?.type==='condition') || (a<b?-1:a>b?1:0))
  const available=groups.map((_,i)=>i).filter(i=>degree[i]===0)
  const positions=new Map<string,XYPosition>(), floor=new Map<number,number>()
  while(available.length){
    available.sort((a,b)=>Number(index.get(groups[b][0])?.type==='trigger')-Number(index.get(groups[a][0])?.type==='trigger') ||
      (groups[a][0]<groups[b][0]?-1:1))
    const i=available.shift()!,members=groups[i], col=column[i], span=members.length>1?2:1
    const row=Math.max(...Array.from({length:span},(_,j)=>floor.get(col+j) ?? 0))
    for(const [j,id] of members.entries()){
      const x=col+(j%2), y=row+Math.ceil(j/2)
      positions.set(id,{x:32+x*288,y:32+y*224})
      floor.set(x,Math.max(floor.get(x) ?? 0,y+1))
    }
    for(const next of children[i]){
      column[next]=Math.max(column[next],col+span)
      if(--degree[next]===0)available.push(next)
    }
  }
  return {...workflow,nodes:workflow.nodes.map(n=>({...n,position:positions.get(n.id) ?? {x:0,y:0}}))}
}
