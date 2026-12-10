import { useEffect, useRef, useState } from 'react'
import type { Settings, WorkbenchClient } from '../workbenchClient'
import SecretVault from './SecretVault'
import VoiceAtmosphere from './VoiceAtmosphere'
import { FolderField } from './systemFields'

const roles = ['spec','scaffold','repair'] as const
export default function IntakePanel({settings,client}:{settings:Settings;client:WorkbenchClient}) {
  const [draft,setDraft]=useState(settings)
  const [apps,setApps]=useState((settings.notificationFilters?.apps ?? []).join('\n'))
  const [terms,setTerms]=useState((settings.notificationFilters?.keywords ?? []).join('\n'))
  const [dirty,setDirty]=useState(false)
  const [message,setMessage]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const lock=useRef(false)
  useEffect(()=>{
    if(dirty)return
    setDraft(settings);setApps((settings.notificationFilters?.apps ?? []).join('\n'));setTerms((settings.notificationFilters?.keywords ?? []).join('\n'))
  },[settings,dirty])
  function change<K extends keyof Settings>(key:K,value:Settings[K]){
    setDraft(old=>({...old,[key]:value}));setDirty(true);setMessage('')
  }
  async function perform(op:()=>Promise<void>){
    if(lock.current)return
    lock.current=true;setBusy(true);setError('');setMessage('')
    try{await op()}catch(e){setError(e instanceof Error?e.message:'The operation failed.')}
    finally{lock.current=false;setBusy(false)}
  }
  async function save(){
    const lines=(s:string)=>[...new Set(s.split(/[,\n]/).map(v=>v.trim()).filter(Boolean))]
    await client.request('PATCH','/api/settings',{plannerMode:draft.plannerMode,apiBaseUrl:draft.apiBaseUrl,apiModel:draft.apiModel,
      cliProvider:draft.cliProvider,defaultAgents:draft.defaultAgents,notificationFilters:{apps:lines(apps),keywords:lines(terms)},
      defaultWorkspaceRoot:draft.defaultWorkspaceRoot?.trim() ?? ''})
    await client.refresh();setDirty(false);setMessage('Settings saved.')
  }
  async function copyToken() {
    if(!navigator.clipboard?.writeText)throw new Error('Clipboard access is unavailable here. Open Mattie on localhost or in the desktop app.')
    const result=await client.request('GET','/api/ingest-token') as {token?:string} | null
    if(!result?.token)throw new Error('The bridge did not return an intake token.')
    try{await navigator.clipboard.writeText(result.token)}
    catch{throw new Error('Clipboard permission was denied. Allow copying and try again.')}
    setMessage('Intake token copied.')
  }
  return <div className="wb-stack"><form className="wb-stack" onSubmit={e=>{e.preventDefault();void perform(save)}}>
    <section className="wb-editor"><div className="wb-section-heading"><h3>Planner</h3></div>
      <label>Planning mode<select value={draft.plannerMode} onChange={e=>change('plannerMode',e.target.value as Settings['plannerMode'])}>
        <option value="heuristic">Local heuristic</option><option value="cli">Local CLI</option><option value="api">Model API</option></select></label>
      {draft.plannerMode==='cli' && <label>Planner CLI<select value={draft.cliProvider} onChange={e=>change('cliProvider',e.target.value as Settings['cliProvider'])}>
        <option value="claude">Claude Code</option><option value="codex">Codex</option></select></label>}
      {draft.plannerMode==='api' && <><label>API base URL<input type="url" placeholder="https://…" value={draft.apiBaseUrl ?? ''} onChange={e=>change('apiBaseUrl',e.target.value)}/></label>
        <label>Model name<input value={draft.apiModel ?? ''} onChange={e=>change('apiModel',e.target.value)}/></label>
        <p className="wb-muted">Set the API credential in the Local Secrets Vault below or in the bridge environment.</p></>}
      <h4>Default agents</h4>
      <div className="wb-agent-grid">{roles.map(role=><label key={role}>{role[0].toUpperCase()+role.slice(1)}
        <select aria-label={'Agent for '+role} value={draft.defaultAgents?.[role] ?? ''} onChange={e=>change('defaultAgents',{...draft.defaultAgents,[role]:e.target.value})}>
          {Object.entries({claude:'Claude Code',codex:'Codex',dsh:'DeepSeek Harness',antigravity:'Antigravity',zcode:'ZCode',mock:'Mock runner'}).map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </select></label>)}</div>
    </section>
    <section className="wb-editor"><h3>Workspace fallback</h3>
      <FolderField label="Default workspace root" value={draft.defaultWorkspaceRoot ?? ''}
        onChange={path => change('defaultWorkspaceRoot', path)} placeholder="Used when a todo has no matching course"/>
    </section>
    <section className="wb-editor"><h3>Notification filters</h3><p className="wb-muted">Enter one app or keyword per line.</p>
      <div className="wb-cols"><label>Apps<textarea rows={3} value={apps} onChange={e=>{setApps(e.target.value);setDirty(true)}}/></label>
        <label>Keywords<textarea rows={3} value={terms} onChange={e=>{setTerms(e.target.value);setDirty(true)}}/></label></div>
    </section>
    <div className="wb-actions"><button type="submit" className="wb-primary" disabled={busy || !dirty}>Save settings</button>
      <button type="button" disabled={busy} onClick={()=>void perform(copyToken)}>Copy intake token</button></div>
    {message && <p role="status" className="wb-muted">{message}</p>}{error && <p role="alert" className="wb-error">{error}</p>}
  </form><VoiceAtmosphere {...{ settings, client }}/><SecretVault client={client}/></div>
}
