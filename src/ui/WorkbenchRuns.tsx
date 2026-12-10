import { useEffect, useId, useRef, useState } from 'react'
import type { Board, Run, Workflow, WorkbenchClient } from './workbenchClient'
import { useDeskStore } from '../core/deskStore'
import type { AgentSlot } from '../core/types'
import { AgentIcon, providerLabel } from './icons/AgentIcon'

function Pipeline({workflow,run,slots,defaults}:{workflow:Workflow;run?:Run;slots:AgentSlot[];defaults:Board['settings']['defaultAgents']}) {
  const arrow=useId().replace(/:/g,'')
  const positions=workflow.nodes.map((node,i)=>{
    const role=node.config.role
    const configuredDefault=role==='spec'||role==='scaffold'||role==='repair' ? defaults[role] : undefined
    const live=run && slots.find(slot=>slot.id===run.id+'-'+node.id)
    const provider=node.type==='agent_run' ? live?.provider ??
      (node.config.useDefaultProvider ? (run ? undefined : configuredDefault ?? node.config.provider) : node.config.provider) : undefined
    return {id:node.id,label:node.label || node.id,provider,
      x:Number.isFinite(node.position?.x)?node.position!.x:i*175,y:Number.isFinite(node.position?.y)?node.position!.y:0}
  })
  if(!positions.length)return <p className="wb-muted">This workflow has no nodes.</p>
  const xMin=Math.min(...positions.map(p=>p.x)), yMin=Math.min(...positions.map(p=>p.y))
  const points=positions.map(p=>({...p,x:p.x-xMin+12,y:p.y-yMin+16}))
  const width=Math.max(...points.map(p=>p.x))+152, height=Math.max(...points.map(p=>p.y))+70
  return <div className="wb-graph-wrap">
    <svg width={width} height={height} viewBox={'0 0 '+width+' '+height} role="img" aria-label={'Read-only pipeline for '+workflow.name}>
      <defs><marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 8 4 0 8z" fill="#75786a"/></marker></defs>
      {workflow.edges.map((edge,i)=>{
        const a=points.find(p=>p.id===edge.source),b=points.find(p=>p.id===edge.target)
        if(!a || !b)return null
        const forward=b.x>=a.x, x1=a.x+(forward?130:0), x2=b.x+(forward?0:130), y1=a.y+19,y2=b.y+19
        const mid=(x1+x2)/2
        return <g key={edge.id || i}><title>{a.label+' → '+b.label+(edge.label?' · '+edge.label:'')}</title>
          <path d={'M'+x1+' '+y1+' C'+mid+' '+y1+' '+mid+' '+y2+' '+x2+' '+y2} fill="none" stroke="#75786a" strokeWidth="1.4" markerEnd={'url(#'+arrow+')'}/></g>
      })}
      {points.map(p=>{
        const textWidth=p.provider?16:19
        return <g key={p.id}><title>{p.provider?p.label+' · '+providerLabel(p.provider):p.label}</title>
          <rect x={p.x} y={p.y} width="130" height="38" rx="4"
            fill={p.id===run?.currentNodeId?'#E4DED2':'#FAF8F4'} stroke={p.id===run?.currentNodeId?'#7C7467':'#C8C4BA'}/>
          {p.provider && <g transform={`translate(${p.x+8} ${p.y+13})`} color="#1D1E21" aria-hidden="true">
            <AgentIcon provider={p.provider} size={12} variant="inline" />
          </g>}
          <text x={p.x+(p.provider?25:8)} y={p.y+23} fill="#1D1E21" fontSize="11">
            {p.label.length>textWidth?p.label.slice(0,textWidth-1)+'…':p.label}
          </text>
        </g>
      })}
    </svg>
  </div>
}
export default function WorkbenchRuns({board,client,initial,desk,openStudio}:{board:Board;client:WorkbenchClient;initial?:string;desk(id:string):void;openStudio(id:string,run?:string):void}) {
  const [selected,setSelected]=useState(initial)
  const [node,setNode]=useState('')
  const [graphId,setGraphId]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const lock=useRef(false)
  const tail=useRef<HTMLPreElement>(null)
  const followTail=useRef(true)
  const slots=useDeskStore(s=>s.logicalSessions)
  const run=board.runs.find(r=>r.id===selected) ?? board.runs.at(-1)
  const wf=run?.workflowSnapshot ?? board.workflows.find(w=>w.id===(run?.workflowId || graphId)) ?? board.workflows[0]
  const currentNode=run?.currentNodeId || ''
  const nodeIds=[...new Set([...(wf?.nodes.map(n=>n.id) ?? []), ...Object.keys(run?.nodeLogs ?? {}),...(currentNode?[currentNode]:[])])]
  const selectedNode=node && nodeIds.includes(node) ? node : currentNode || nodeIds[0] || ''
  const logs=run?.nodeLogs?.[selectedNode] ?? []
  useEffect(()=>{followTail.current=true},[run?.id,selectedNode])
  useEffect(()=>{
    if(tail.current && followTail.current)tail.current.scrollTop=tail.current.scrollHeight
  },[logs,selectedNode])
  const todo=board.todos.find(t=>t.id===run?.todoId)
  const active=run && !run.finishedAt && !['aborted','cancelled','canceled','failed','completed','succeeded','success'].includes(run.status.toLowerCase())
  const activeAgent=active && slots.find(slot=>(slot.upstreamSlotId ?? slot.id).startsWith(run.id+'-') && slot.status!=='IDLE' && slot.status!=='COMPLETED')
  const gateNode=wf?.nodes.find(n=>n.id===currentNode)
  const gate=active && /gate|approval|waiting.*approval/i.test([gateNode?.type,gateNode?.id,run.status].join(' '))
  async function abort(){
    if(!run || lock.current)return
    lock.current=true;setBusy(true);setError('')
    try{await client.request('POST','/api/runs/'+encodeURIComponent(run.id)+'/abort',{});await client.refresh()}
    catch(e){setError(e instanceof Error?e.message:'Could not abort the run.')}
    finally{lock.current=false;setBusy(false)}
  }
  return <div className="wb-stack">
    <div className="wb-section-heading"><h3>Runs <small>{board.runs.length}</small></h3>{run && <span className="wb-status">{run.status}</span>}</div>
    {run ? <>
      {board.runs.length>1 && <label>Choose run<select value={run.id} onChange={e=>{setSelected(e.target.value);setNode('')}}>
        {board.runs.map(r=><option key={r.id} value={r.id}>{board.todos.find(t=>t.id===r.todoId)?.title || r.title || r.id} · {r.status}</option>)}</select></label>}
      <div className="wb-run-title"><strong>{todo?.title || run.title || run.id}</strong><code>{run.targetDir}</code></div>
      {activeAgent && <span className="wb-active-provider" title={activeAgent.provider}>
        <AgentIcon provider={activeAgent.provider} size={13} variant="inline" />{activeAgent.provider}
      </span>}
      <div className="wb-actions">{active && <button disabled={busy} onClick={()=>void abort()}>Abort run</button>}
        {gate && <button className="wb-approve" onClick={()=>desk(run.id)}>Go to desk approval</button>}</div>
      {gate && <p className="wb-muted">Review the request on the desk and press its orange approval key to continue.</p>}
      {error && <p role="alert" className="wb-error">{error}</p>}
    </> : <p className="wb-muted">Approve a todo to start its workflow.</p>}
    {wf && <section className="wb-editor"><div className="wb-section-heading"><h3>Pipeline</h3><span className="wb-status">Read only</span></div>
      {run ? <p>{wf.name}</p> : <label>Workflow<select value={wf.id} onChange={e=>setGraphId(e.target.value)}>
        {board.workflows.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>}
      <button type="button" onClick={()=>openStudio(wf.id,run?.id)}>Open in Studio</button>
      <Pipeline workflow={wf} run={run} slots={slots} defaults={board.settings.defaultAgents}/>
      <details><summary>Connections · {wf.edges.length}</summary><ul className="wb-edge-list">{wf.edges.map((e,i)=><li key={e.id || i}>
        {wf.nodes.find(n=>n.id===e.source)?.label || e.source} → {wf.nodes.find(n=>n.id===e.target)?.label || e.target}{e.label?' · '+e.label:''}</li>)}</ul></details>
    </section>}
    {run && <section className="wb-editor"><div className="wb-section-heading"><h3>Node output</h3><span className="wb-status">Live tail</span></div>
      {nodeIds.length>0 && <label>Node<select value={selectedNode} onChange={e=>setNode(e.target.value)}>{nodeIds.map(id=><option key={id} value={id}>
        {wf?.nodes.find(n=>n.id===id)?.label || id}{id===currentNode?' · current':''} · {run.retryCounts?.[id] ?? 0} retries</option>)}</select></label>}
      <pre className="wb-log" tabIndex={0} ref={tail} onScroll={e=>{
        const el=e.currentTarget
        followTail.current=el.scrollHeight-el.scrollTop-el.clientHeight<12
      }}>{logs.length?logs.slice(-40).join('\n'):active?'Waiting for node output.':'No output for this node.'}</pre>
    </section>}
  </div>
}
