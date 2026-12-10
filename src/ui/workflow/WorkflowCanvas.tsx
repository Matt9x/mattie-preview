import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import {
  Background, BackgroundVariant, BaseEdge, Panel, ReactFlow, ReactFlowProvider,
  useNodesInitialized, useReactFlow, useViewport, type Connection, type EdgeChange, type EdgeProps, type NodeChange,
} from '@xyflow/react'
import type { Run, Workflow } from '../workbenchClient'
import BraunNode from './BraunNode'
import { createConnection, GRID, snap, toFlowGraph, workflowEdgeGeometry, type CanvasSelection, type FlowEdge, type FlowNode } from './workflowLayout'

export type { CanvasSelection } from './workflowLayout'
interface Props {
  workflow: Workflow
  run?: Run | null
  selection: CanvasSelection
  onSelect(selection:CanvasSelection):void
  onChange(workflow:Workflow):void
  focusRequest?: {kind:'node'|'edge';id:string;nonce:number} | null
  fitKey?:number
  readOnly?:boolean
  defaultAgents?:Record<string,string>
}
const nodeTypes={braun:BraunNode}
const viewOptions={padding:0.13,minZoom:0.2,maxZoom:1}
const extent:[[number,number],[number,number]]=[[-1_000_000,-1_000_000],[1_000_000,1_000_000]]
const grid:[number,number]=[GRID,GRID]
const proOptions={hideAttribution:true}

function BranchEdge({id,sourceHandleId,sourceX,sourceY,sourcePosition,targetX,targetY,targetPosition,
  label,labelBgPadding,labelBgBorderRadius,markerEnd,interactionWidth}: EdgeProps<FlowEdge>) {
  const [path,labelX,labelY]=workflowEdgeGeometry(sourceHandleId,{sourceX,sourceY,sourcePosition,targetX,targetY,targetPosition})
  return <BaseEdge id={id} path={path} label={label} labelX={labelX} labelY={labelY}
    labelBgPadding={labelBgPadding} labelBgBorderRadius={labelBgBorderRadius} markerEnd={markerEnd} interactionWidth={interactionWidth}/>
}
const edgeTypes={branch:BranchEdge}

function ToolGlyph({action}:{action:'fit'|'plus'|'minus'}) {
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <path d={action==='fit'?'M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4':action==='plus'?'M3 8h10M8 3v10':'M3 8h10'}/></svg>
}
function ViewControls(){
  const {zoomIn,zoomOut,fitView}=useReactFlow<FlowNode,FlowEdge>()
  const {zoom}=useViewport()
  return <Panel position="bottom-left" className="wf-view-tools nodrag nopan">
    <button type="button" title="Zoom out" aria-label="Zoom out" onClick={()=>void zoomOut({duration:120})}><ToolGlyph action="minus"/></button>
    <output aria-label="Canvas zoom">{Math.round(100*zoom)}%</output>
    <button type="button" title="Zoom in" aria-label="Zoom in" onClick={()=>void zoomIn({duration:120})}><ToolGlyph action="plus"/></button>
    <button type="button" title="Fit workflow to view" aria-label="Fit workflow to view" onClick={()=>void fitView({...viewOptions,duration:0})}><ToolGlyph action="fit"/></button>
  </Panel>
}
function Canvas({workflow,run,selection,onSelect,onChange,focusRequest,fitKey=0,readOnly=false,defaultAgents}: Props) {
  const wrapper=useRef<HTMLDivElement>(null)
  const {fitView}=useReactFlow<FlowNode,FlowEdge>()
  const initialized=useNodesInitialized()
  const {nodes,edges}=useMemo(()=>toFlowGraph(workflow,run,selection,defaultAgents),[workflow,run,selection,defaultAgents])
  const lastFit=useRef<string>()
  const lastFocus=useRef<number>()
  useEffect(()=>{
    const host=wrapper.current
    if(!host || !initialized)return
    // The drawer transitions from a narrow panel to a wide studio after this graph mounts.
    // Fit to the settled canvas size instead of retaining the first, much smaller viewport.
    let timer:ReturnType<typeof setTimeout> | undefined
    const observer=new ResizeObserver(()=>{
      clearTimeout(timer)
      timer=setTimeout(()=>{void fitView({...viewOptions,duration:0})},100)
    })
    observer.observe(host)
    return ()=>{observer.disconnect();clearTimeout(timer)}
  },[fitView,initialized])
  useEffect(()=>{
    const key=workflow.id+' '+fitKey
    if(!initialized || lastFit.current===key)return
    lastFit.current=key
    void fitView({...viewOptions,duration:0})
  },[initialized,fitView,workflow.id,fitKey])
  useEffect(()=>{
    if(!initialized || !focusRequest || lastFocus.current===focusRequest.nonce)return
    const e=workflow.edges.find(edge=>edge.id===focusRequest.id)
    const ids=focusRequest.kind==='node'?[focusRequest.id]:e?[e.source,e.target]:[]
    if(!ids.length)return
    lastFocus.current=focusRequest.nonce
    void fitView({nodes:ids.map(id=>({id})),padding:0.32,maxZoom:1,minZoom:0.2,duration:0})
  },[focusRequest,initialized,workflow.edges,fitView])
  function select(value:CanvasSelection) {
    onSelect(value);wrapper.current?.focus({preventScroll:true})
  }
  function updateNodes(changes:NodeChange<FlowNode>[]) {
    const picked=changes.find(c=>c.type==='select' && c.selected)
    if(picked && 'id' in picked)onSelect({kind:'node',id:picked.id})
    if(readOnly)return
    const moved=new Map<string,{x:number;y:number}>()
    for(const change of changes) {
      if(change.type==='position' && change.position && Number.isFinite(change.position.x) && Number.isFinite(change.position.y))
        moved.set(change.id,{x:snap(change.position.x),y:snap(change.position.y)})
    }
    if(!moved.size)return
    let changed=false
    const next=workflow.nodes.map(n=>{
      const pos=moved.get(n.id)
      if(!pos || (pos.x===n.position.x && pos.y===n.position.y))return n
      changed=true;return {...n,position:pos}
    })
    if(changed)onChange({...workflow,nodes:next})
  }
  function updateEdges(changes:EdgeChange<FlowEdge>[]) {
    const picked=changes.find(c=>c.type==='select' && c.selected)
    if(picked && 'id' in picked)onSelect({kind:'edge',id:picked.id})
  }
  function connect(wire:Connection) {
    if(readOnly)return
    const edge=createConnection(workflow,wire)
    if(edge){onChange({...workflow,edges:[...workflow.edges,edge]});select({kind:'edge',id:edge.id})}
  }
  function remove(e:KeyboardEvent<HTMLDivElement>) {
    if(readOnly || !selection || e.defaultPrevented || e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey ||
        (e.key!=='Delete' && e.key!=='Backspace'))return
    const target=e.target
    if(target instanceof HTMLElement && (target.isContentEditable || target.closest('input,textarea,select,button,[role="textbox"]')))return
    e.preventDefault();e.stopPropagation()
    if(selection.kind==='edge')onChange({...workflow,edges:workflow.edges.filter(edge=>edge.id!==selection.id)})
    else {
      if(workflow.nodes.find(n=>n.id===selection.id)?.type==='trigger')return
      onChange({...workflow,nodes:workflow.nodes.filter(n=>n.id!==selection.id),
        edges:workflow.edges.filter(e=>e.source!==selection.id && e.target!==selection.id)})
    }
    onSelect(null)
  }
  return <div className="wf-canvas" role="region" aria-label="Workflow graph canvas" ref={wrapper} tabIndex={0} onKeyDown={remove}>
    <ReactFlow<FlowNode,FlowEdge> nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={updateNodes} onEdgesChange={updateEdges}
      onConnect={connect} onNodeClick={(_,n)=>select({kind:'node',id:n.id})} onEdgeClick={(_,e)=>select({kind:'edge',id:e.id})}
      onPaneClick={()=>select(null)} nodesDraggable={!readOnly} nodesConnectable={!readOnly} edgesReconnectable={false}
      snapToGrid snapGrid={grid} nodeExtent={extent} panOnDrag zoomOnScroll zoomOnPinch zoomOnDoubleClick={false}
      minZoom={0.12} maxZoom={1.8} fitView fitViewOptions={viewOptions} proOptions={proOptions}
      multiSelectionKeyCode={null} selectionKeyCode={null} deleteKeyCode={null}
      connectionLineStyle={{stroke:'#625e54',strokeWidth:1.8}}>
      <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="#c9c4b8" bgColor="#ece9e2"/>
      <ViewControls/>
    </ReactFlow>
  </div>
}
export default function WorkflowCanvas(props:Props) {
  return <ReactFlowProvider><Canvas {...props}/></ReactFlowProvider>
}
