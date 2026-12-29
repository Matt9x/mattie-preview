import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import { useDeskStore } from '../core/deskStore'
import type { SlotIndex } from '../core/types'
import type { WorkbenchClient } from './workbenchClient'
import { AgentIcon } from './icons/AgentIcon'
import SlotStrip from './SlotStrip'
import { reviewDecision } from './reviewDecision'
import WorkbenchInbox from './WorkbenchInbox'
import WorkbenchRuns from './WorkbenchRuns'
import './workbench.css'

const Studio=lazy(()=>import('./workflow/WorkflowStudio'))
const CommsStudio=lazy(()=>import('./comms/CommsStudio'))
const System=lazy(()=>import('./WorkbenchSettings'))
const tabs = [
  { id:0, text:'Inbox', label:'Inbox & Todos' },
  { id:1, text:'Runs', label:'Runs & Pipeline' },
  { id:3, text:'Studio', label:'Studio' },
  { id:4, text:'Comms', label:'Comms' },
  { id:5, text:'Fleet', label:'Fleet' },
  { id:2, text:'System', label:'System' },
]
export default function WorkbenchDrawer({client,close,dirty,tab,selectTab,commsTarget,onVoiceHost}:{
  client:WorkbenchClient;close():boolean;dirty:MutableRefObject<boolean>;tab:number;selectTab(value:number):boolean
  commsTarget?:{roomId?:string;messageId?:string};onVoiceHost?(value:HTMLDivElement|null):void
}) {
  const view=useSyncExternalStore(client.subscribe,client.snapshot)
  const source=useDeskStore(s=>s.dataSource)
  const bridgeEnabled=useDeskStore(s=>s.dataSource !== 'mock' && s.activeSources.bridge)
  const sessions=useDeskStore(s=>s.logicalSessions)
  const [studioTarget,setStudioTarget]=useState<{workflow?:string;run?:string}>({})
  useEffect(()=>{if(tab!==3)setStudioTarget({})},[tab])
  function openStudio(workflow:string,run?:string){
    if(!selectTab(3))return
    // Quick actions refer to a graph already selected in the local workbench.
    if(!bridgeEnabled)useDeskStore.getState().setLiveSource('bridge', true)
    setStudioTarget({workflow,run})
  }
  const [runId,setRunId]=useState<string>()
  const [gateRun,setGateRun]=useState<string>()
  const dialog=useRef<HTMLDialogElement>(null)
  const tablist=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if(tab!==5)return
    const { setStageCovered }=useDeskStore.getState()
    setStageCovered(true)
    return ()=>setStageCovered(false)
  },[tab])
  useEffect(()=>{
    client.setReadingSettings(tab===2)
    if(tab===2)void client.refresh()
    return ()=>client.setReadingSettings(false)
  },[client,tab])
  useEffect(()=>{
    const element=dialog.current
    element?.showModal()
    tablist.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus({preventScroll:true})
    return ()=>{element?.close()}
  },[])
  useEffect(()=>{
    if(!gateRun)return
    let selected=false
    function selectGate(){
      const desk=useDeskStore.getState()
      const owner=desk.logicalSessions.find(s=>s.source==='bridge' && s.pendingApproval && (s.upstreamSlotId ?? s.id).startsWith(gateRun+'-'))
      if(selected || !desk.activeSources.bridge || desk.sourceConnections.bridge.status!=='connected' || !owner)return
      if(!close())return
      selected=true
      if(owner.physicalSlotIndex===undefined)reviewDecision(owner)
      else {desk.setActiveSlot(owner.physicalSlotIndex);desk.setCameraFocus('deck')}
    }
    const off=useDeskStore.subscribe(selectGate)
    selectGate()
    return off
  },[gateRun,close])
  function goToDesk(id:string){
    if(!useDeskStore.getState().activeSources.bridge)useDeskStore.getState().setLiveSource('bridge', true)
    setGateRun(id)
  }
  function inspectSlot(index:SlotIndex){
    if(!close())return
    const desk=useDeskStore.getState()
    desk.setActiveSlot(index)
    desk.setCameraFocus('terminal')
  }
  const connected=view.status==='connected'
  const sandbox=!bridgeEnabled
  const wide=tab>=3
  const preview=(tab===3 || tab===5) && sandbox || source==='mock' && (tab===4 || tab===2 && !view.board)
  const connection=preview?'Sandbox':connected?'Local Bridge':view.status==='error'?'Bridge unavailable':bridgeEnabled?'Connecting':'Standby'
  const decisions=tab===0 ? sessions.filter(session=>session.status==='NEEDS_APPROVAL' && session.pendingApproval) : []
  return createPortal(<dialog ref={dialog} className={'workbench'+(wide?' wb-wide':'')+(tab===4?' wb-comms':tab===5?' wb-fleet':'')}
    data-studio-open={wide?'wide':'drawer'} aria-label={tab===5?'Fleet':tab===4?'Comms':tab===3?'Workflow Studio':'Workbench'}
    onCancel={e=>{e.preventDefault();if(tab===3 && document.activeElement?.matches('input, textarea, select, [contenteditable=true]')){(document.activeElement as HTMLElement).blur();return}close()}} onClick={e=>{
      if(e.target!==e.currentTarget)return
      const bounds=e.currentTarget.getBoundingClientRect()
      if(e.clientX<bounds.left || e.clientX>bounds.right || e.clientY<bounds.top || e.clientY>bounds.bottom)close()
    }}>
    <header className="wb-bezel">
      <span className="wb-bezel-brand" aria-hidden="true"><AgentIcon provider="lead" size={17} title="Mattie"/><b>MATTIE</b></span>
      <div className="wb-tabs" role="tablist" ref={tablist} aria-label="Workbench sections" onKeyDown={e=>{
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return
        e.preventDefault()
        const current=tabs.findIndex(item=>item.id===tab)
        const next=e.key==='Home'?0:e.key==='End'?tabs.length-1:(current+(e.key==='ArrowLeft'?tabs.length-1:1))%tabs.length
        if(selectTab(tabs[next].id))tablist.current?.querySelectorAll('button')[next]?.focus()
      }}>{tabs.map(({id,text,label})=><button type="button" role="tab" id={'wb-tab-'+id} aria-controls="wb-panel"
        aria-label={label} aria-selected={tab===id} tabIndex={tab===id?0:-1} key={id} onClick={()=>selectTab(id)}>{text}</button>)}</div>
      <div className="wb-telemetry">
        {wide && <SlotStrip inspect variant="bezel" onInspect={inspectSlot}/>}
        <span className="wb-connection" role="status" aria-label={connection} title={connection}
          data-connection={preview?'sandbox':connected?'connected':view.status==='error'?'error':'connecting'}>
          <i aria-hidden="true"/><span>{connection}</span>
        </span>
      </div>
      <button type="button" className="wb-close" aria-label="Close workbench" aria-keyshortcuts="Escape" title="Close workbench (Esc)" onClick={close}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" aria-hidden="true"><path d="M4 4l8 8m0-8-8 8"/></svg>
        <kbd aria-hidden="true">ESC</kbd>
      </button>
    </header>
    <div className="wb-scroll" role="tabpanel" id="wb-panel" aria-labelledby={'wb-tab-'+tab}>
      {gateRun && <p className="wb-muted" role="status">Waiting for this run’s approval… <button onClick={()=>setGateRun(undefined)}>Cancel</button></p>}
      {decisions.length>0 && <section className="wb-editor" aria-label="Pending decisions">
        <div className="wb-section-heading"><h3>Pending decisions <small>{decisions.length}</small></h3></div>
        {decisions.map(session=><div className="wb-run-title" key={session.id}>
          <strong>{session.name}</strong><span className="wb-muted">{session.pendingApproval?.summary}</span>
          <button type="button" onClick={()=>{if(close())reviewDecision(session)}}>Review Decision</button>
        </div>)}
      </section>}
      {view.error && (tab<3 || tab===3 && !sandbox) && <div className="wb-error" role="alert">{view.error}{connected && <button onClick={()=>void client.refresh()}>Refresh</button>}</div>}
      {tab===4 || tab===5 ? <Suspense fallback={<p className="wb-muted">Opening workspace…</p>}>
        <CommsStudio client={client} defaultSnapshot={sandbox ? undefined : view.board?.settings.instaboxAutoSnapshot}
          fleet={tab===5} dirty={dirty} onOpenComms={()=>selectTab(4)} onOpenFleet={()=>selectTab(5)}
          wechatStatus={bridgeEnabled ? view.wechatStatus?.status : undefined}
          onOpenInbox={()=>selectTab(0)} target={commsTarget}/>
      </Suspense> : tab===3 ? <Suspense fallback={<p className="wb-muted">Opening studio…</p>}>
        <Studio client={client} board={sandbox?null:view.board} sandbox={sandbox}
          initialWorkflowId={studioTarget.workflow} initialRunId={studioTarget.run} onDirtyChange={value=>{dirty.current=value}}/>
      </Suspense> : tab===2 && (view.board || source==='mock') ?
        <Suspense fallback={<p className="wb-muted" role="status">Opening System…</p>}>
          <System settings={view.board?.settings} workflows={view.board?.workflows} client={client} wechatPreview={source==='mock'}/>
        </Suspense> : !view.board ? <section className="wb-empty"><h3>{!bridgeEnabled?'Local Bridge is in standby':connected?'Reading workbench…':view.status==='error'?'Check bridge settings':'Waiting for the local bridge'}</h3>
        <p>{!bridgeEnabled?'Enable Local Bridge in Connection & mode to load your inbox and runs.':connected?'The bridge supplies the inbox, todos and runs.':view.status==='error'?'Close the workbench and update the endpoint in Connection & mode.':'Start Mattie Bridge or check the endpoint in Connection & mode. The connection will retry automatically.'}</p>
      </section> :
        tab===0 ? <WorkbenchInbox board={view.board} client={client} openRun={id=>{setRunId(id);selectTab(1)}} openStudio={openStudio}/> :
        <WorkbenchRuns board={view.board} client={client} initial={runId} desk={goToDesk} openStudio={openStudio}/>}
    </div>
    <div className="voice-pill-host" ref={onVoiceHost}/>
  </dialog>,document.body)
}
