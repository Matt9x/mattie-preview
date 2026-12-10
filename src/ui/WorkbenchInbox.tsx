import { useEffect, useRef, useState } from 'react'
import type { Board, Todo, WorkbenchClient } from './workbenchClient'
import { chooseTargetDirectory, isDesktopRuntime } from '../platform/desktop'
import { useDeskStore } from '../core/deskStore'
import { AgentIcon } from './icons/AgentIcon'
import DailyPlanCard from './DailyPlanCard'

type Props = { board: Board; client: WorkbenchClient; openRun(id?: string): void; openStudio(id:string):void }
type Action = (operation: () => Promise<void>) => Promise<void>
type RunPreflight = {ok:boolean;checks:{name:string;status:'ok'|'warn'|'error';detail:string}[]}
async function checkRun(client:WorkbenchClient,workflowId:string,targetDir:string) {
  return await client.request('POST','/api/runs/preflight',{workflowId,targetDir}) as RunPreflight
}
function directoryKey(endpoint: string) { return 'mattie.workbench.directories.v1:'+endpoint }
function directories(endpoint: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(directoryKey(endpoint)) ?? '[]')
    return Array.isArray(saved) ? saved.filter((v): v is string => typeof v==='string' && v.length>0).slice(0,8) : []
  } catch { return [] }
}
function localDate(value: string | null) {
  if (!value) return ''
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return ''
  return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16)
}
function safeLink(url?: string) {
  try { const link=new URL(url ?? ''); return ['https:','http:'].includes(link.protocol) ? link.href : undefined }
  catch { return undefined }
}
function draftFrom(todo: Todo) {
  return { requirements:todo.requirements ?? [], dueAt:localDate(todo.dueAt),
    targetDir:todo.targetDir ?? '', workflowId:todo.workflowId ?? '' }
}
function guardianLabel(todo: Todo) {
  switch (todo.ddlPrepStatus) {
    case 'drafted': return 'SPEC.md drafted'
    case 'needs_approval': return 'SPEC.md · approval required'
    case 'preparing': return '24h Auto-Prep running'
    case 'failed': return '24h Auto-Prep failed'
    case 'skipped': return '24h Auto-Prep skipped'
  }
  if (todo.ddlAlertsSent?.h3) return '3h · urgent'
  if (todo.ddlAlertsSent?.h24) return '24h · Auto-Prep alert sent'
  if (todo.ddlAlertsSent?.h72) return '72h · triage reminder sent'
}
function TodoForm({todo,board,client,action,busy,openRun,openStudio}:Props & {todo:Todo;action:Action;busy:boolean}) {
  const [draft,setDraft]=useState(()=>draftFrom(todo))
  const [dirty,setDirty]=useState(false)
  const [recent,setRecent]=useState(()=>directories(client.endpoint))
  const [preflight,setPreflight]=useState<{key:string;result:RunPreflight}>()
  const latestCheck=useRef(0)
  useEffect(()=>{if(!dirty)setDraft(draftFrom(todo))},[todo.updatedAt,todo.id,dirty])
  function change<K extends keyof typeof draft>(key:K, value:typeof draft[K]) {
    setDraft(old=>({...old,[key]:value}));setDirty(true)
  }
  const path='/api/todos/'+encodeURIComponent(todo.id)
  const active=!!todo.activeRunId && board.runs.some(r=>r.id===todo.activeRunId && !r.finishedAt && !['aborted','failed','completed','succeeded'].includes(r.status.toLowerCase()))
  const slots=useDeskStore(s=>s.logicalSessions)
  const activeProviders=active ? [...new Set(slots.filter(slot=>(slot.upstreamSlotId ?? slot.id).startsWith(todo.activeRunId+'-') &&
    slot.status!=='IDLE' && slot.status!=='COMPLETED').map(slot=>slot.provider))] : []
  const archived=!!todo.archived
  const guardian=guardianLabel(todo)
  const targetDir=draft.targetDir.trim()
  const workflowId=draft.workflowId || board.workflows[0]?.id || ''
  const revision=board.workflows.find(w=>w.id===workflowId)?.revision
  const {spec,scaffold,repair}=board.settings.defaultAgents
  const checkKey=JSON.stringify([workflowId,revision,targetDir,spec,scaffold,repair])
  const canDispatch=!!workflowId && !active && !archived && ['pending_approval','failed'].includes(todo.status)
  const warnings=canDispatch && preflight?.key===checkKey
    ? preflight.result.checks.filter(check=>check.status!=='ok') : []
  useEffect(()=>{
    if(!canDispatch || !targetDir)return
    let cancelled=false
    const timer=setTimeout(()=>{
      const check=++latestCheck.current
      void checkRun(client,workflowId,targetDir).then(result=>{
        if(!cancelled && check===latestCheck.current)setPreflight({key:checkKey,result})
      }).catch(()=>{})
    },350)
    return ()=>{cancelled=true;clearTimeout(timer)}
  },[canDispatch,checkKey,client,targetDir,workflowId])

  async function save(dispatch=false) {
    if(dispatch) {
      if(!targetDir)throw new Error('Enter an existing target directory before dispatching.')
      const check=++latestCheck.current
      const result=await checkRun(client,workflowId,targetDir)
      if(check===latestCheck.current)setPreflight({key:checkKey,result})
      if(!result.ok)return
    }
    const body={...draft,targetDir,workflowId:workflowId || undefined,
      requirements:draft.requirements.map(s=>s.trim()).filter(Boolean),
      dueAt:draft.dueAt===localDate(todo.dueAt)?todo.dueAt:draft.dueAt?new Date(draft.dueAt).toISOString():null}
    await client.request('PATCH',path,body)
    if(body.targetDir) {
      const updated=[body.targetDir,...recent.filter(v=>v!==body.targetDir)].slice(0,8)
      setRecent(updated);try{localStorage.setItem(directoryKey(client.endpoint),JSON.stringify(updated))}catch{}
    }
    setDirty(false)
    if(dispatch) {
      const result=await client.request('POST',path+'/approve',{})
      const data=result as {id?:string} | null
      openRun(data?.id)
    }
    await client.refresh()
  }
  return <article className="wb-editor">
    <div className="wb-section-heading"><h3>Review todo</h3><span className="wb-status">{todo.status}</span></div>
    <div className="wb-run-title"><strong>{todo.title}</strong><span className="wb-muted">{[todo.course,todo.priority+' priority',todo.source].filter(Boolean).join(' · ')}</span>
      {guardian && <span className="wb-ddl-pill" data-urgent={!!todo.ddlAlertsSent?.h3 || todo.ddlPrepStatus === 'needs_approval'}>{guardian}</span>}</div>
    <fieldset disabled={busy || active || archived}>
      <label>Due date<input type="datetime-local" value={draft.dueAt} onChange={e=>change('dueAt',e.target.value)}/></label>
      <div className="wb-section-heading"><h4>Requirements</h4><button type="button" onClick={()=>change('requirements',[...draft.requirements,''])}>Add item</button></div>
      {draft.requirements.map((text,i)=><div className="wb-check" key={i}><span aria-hidden="true">□</span>
        <input aria-label={'Requirement '+(i+1)} value={text} onChange={e=>change('requirements',draft.requirements.map((v,j)=>i===j?e.target.value:v))}/>
        <button type="button" aria-label={'Remove requirement '+(i+1)} onClick={()=>change('requirements',draft.requirements.filter((_,j)=>i!==j))}>×</button></div>)}
      <label>Target directory<input list="wb-recent-dirs" value={draft.targetDir} spellCheck={false} placeholder="Existing directory on the bridge computer"
        onChange={e=>change('targetDir',e.target.value)}/></label>
      {isDesktopRuntime() && <div><button type="button" onClick={()=>void action(async()=>{
        const dir=await chooseTargetDirectory()
        if(dir)change('targetDir',dir)
      })}>Browse for folder…</button></div>}
      <datalist id="wb-recent-dirs">{recent.map(dir=><option key={dir} value={dir}/>)}</datalist>
      <label>Workflow<select value={workflowId} onChange={e=>change('workflowId',e.target.value)}>
        {board.workflows.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
      {warnings.length>0 && <div role="status" className="wb-error wb-muted">
        {warnings.map(check=><p key={check.name}>{check.detail}</p>)}
      </div>}
      <div className="wb-actions">
        <button type="button" className="wb-approve" disabled={!canDispatch} onClick={()=>void action(()=>save(true))}>Approve &amp; dispatch</button>
        <button type="button" disabled={!dirty} onClick={()=>void action(()=>save())}>Save changes</button>
        <button type="button" onClick={()=>void action(async()=>{await client.request('PATCH',path,{archived:true});await client.refresh()})}>Archive</button>
      </div>
    </fieldset>
    <button type="button" onClick={()=>openStudio(draft.workflowId || board.workflows[0]?.id)}>Open in Studio</button>
    {active && <button className="wb-provider-action" type="button" aria-label="View active run"
      aria-description={activeProviders.length ? activeProviders.join(', ') : undefined} onClick={()=>openRun(todo.activeRunId ?? undefined)}>
      {activeProviders.map(provider=><AgentIcon key={provider} provider={provider} size={13} variant="inline" title={provider}/>)}
      View active run
    </button>}
  </article>
}

export default function WorkbenchInbox({board,client,openRun,openStudio}:Props) {
  const view = client.snapshot()
  const [selected,setSelected]=useState('')
  const [capture,setCapture]=useState(false)
  const [history,setHistory]=useState(false)
  const [title,setTitle]=useState('')
  const [body,setBody]=useState('')
  const [course,setCourse]=useState('')
  const [due,setDue]=useState('')
  const [busy,setBusy]=useState(false)
  const lock=useRef(false)
  const [error,setError]=useState('')
  const todos=board.todos.filter(t=>history===!!t.archived).slice().reverse()
  const todo=todos.find(t=>t.id===selected) ?? todos[0]
  const action:Action=async operation=>{
    if(lock.current)return
    lock.current=true;setBusy(true);setError('')
    try{await operation()}catch(e){setError(e instanceof Error?e.message:'The operation failed.')}
    finally{lock.current=false;setBusy(false)}
  }
  async function ingest() {
    if(!title.trim() && !body.trim())throw new Error('Enter a title or assignment text.')
    const result=await client.request('POST','/api/ingest?sync=1',{source:'manual',title:title.trim() || body.trim().split('\n')[0].slice(0,160),
      body:body.trim(),course:course.trim(),rawDueText:due.trim()})
    const response=result as {todo?:{id:string};todoId?:string} | null
    setTitle('');setBody('');setCourse('');setDue('');setCapture(false);setHistory(false)
    setSelected(response?.todo?.id ?? response?.todoId ?? '')
    await client.refresh()
  }
  return <div className="wb-stack">
    <DailyPlanCard client={client} nudge={view.blockNudge}/>
    <div className="wb-section-heading"><h3>Inbox <small>{board.inbox.length}</small></h3>
      <button type="button" aria-expanded={capture} onClick={()=>setCapture(s=>!s)}>{capture?'Close capture':'New capture'}</button></div>
    {capture && <form className="wb-editor" onSubmit={e=>{e.preventDefault();void action(ingest)}}>
      <fieldset disabled={busy}><label>Title<input autoFocus value={title} onChange={e=>setTitle(e.target.value)} maxLength={300}/></label>
        <label>Assignment text<textarea rows={4} value={body} onChange={e=>setBody(e.target.value)}/></label>
        <div className="wb-cols"><label>Course<input value={course} onChange={e=>setCourse(e.target.value)}/></label>
          <label>Due as written<input value={due} onChange={e=>setDue(e.target.value)} placeholder="e.g. Friday at 17:00"/></label></div>
        <div><button className="wb-primary" type="submit">{busy?'Capturing…':'Capture assignment'}</button></div>
      </fieldset></form>}
    {!board.inbox.length && !capture && <p className="wb-muted">Capture an assignment or send one through a connected intake source.</p>}
    {board.inbox.length>0 && <details className="wb-inbox-history"><summary>Captured items</summary><ul>
      {board.inbox.map(item=><li key={item.id}><strong>{item.title}</strong><span>{[item.source,item.course,item.status].filter(Boolean).join(' · ')}</span>
        {item.body && <p>{item.body}</p>}{item.rawDueText && <p>Due · {item.rawDueText}</p>}
        {safeLink(item.url) && <a href={safeLink(item.url)} target="_blank" rel="noreferrer">Open source</a>}
        {item.attachments?.map((file,i)=><div key={i}>{safeLink(file.url)?<a href={safeLink(file.url)} target="_blank" rel="noreferrer">{file.name}</a>:file.name}</div>)}
      </li>)}</ul></details>}
    <div className="wb-section-heading wb-rule"><h3>Todos <small>{todos.length}</small></h3>
      <button aria-pressed={history} onClick={()=>setHistory(v=>!v)}>{history?'Show active':'Show archive'}</button></div>
    {error && <p role="alert" className="wb-error">{error}</p>}
    {busy && <p role="status" className="wb-muted">Waiting for the bridge…</p>}
    {todo ? <>{todos.length>1 && <label>Choose todo<select value={todo.id} onChange={e=>setSelected(e.target.value)}>
      {todos.map(t=><option key={t.id} value={t.id}>{t.title} · {t.status}</option>)}</select></label>}
      <TodoForm key={todo.id} {...{todo,board,client,action,busy,openRun,openStudio}}/></> :
      <p className="wb-muted">{history?'No archived todos.':'Captured assignments appear here for review.'}</p>}
  </div>
}
