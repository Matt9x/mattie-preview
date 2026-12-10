import { memo } from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { AgentIcon, providerLabel } from '../icons/AgentIcon'
import { dailyOpsCodes } from './dailyOpsCodes'
import { branchHandles, type FlowNode } from './workflowLayout'

const modules:Record<string,{code:string;type:string}> = {
  trigger:{code:'TRG',type:'Trigger'}, planner:{code:'PLN',type:'Planner'}, agent_run:{code:'AGT',type:'Agent'},
  approval_gate:{code:'GAT',type:'Approval gate'}, condition:{code:'CND',type:'Condition'}, loop_guard:{code:'LOP',type:'Loop guard'},
  github_sync:{code:dailyOpsCodes.github_sync!,type:'GitHub sync'}, email_digest:{code:dailyOpsCodes.email_digest!,type:'Email digest'},
  email_send:{code:dailyOpsCodes.email_send!,type:'Send email'}, file_archive:{code:dailyOpsCodes.file_archive!,type:'File archive'},
  web_patrol:{code:dailyOpsCodes.web_patrol!,type:'Web patrol'},
}
function Mark({type}:{type:string}) {
  const path:Record<string,string> = {
    trigger:'M4 3.5 11.5 8 4 12.5z',
    planner:'M3 4h10M3 8h7M3 12h9',
    approval_gate:'M5 6h6l1 4H4l1-4ZM6.5 4.5h3M3.5 11.5h9',
    condition:'M2 8h4l3-4h4M6 8l3 4h4',
    loop_guard:'M5 4h5a3.5 3.5 0 0 1 0 7H4 M6.5 8.5 4 11l2.5 2.5',
    github_sync:'M5 4v8m6-8v2a2 2 0 0 1-2 2H5m0-5v2m6-2v2m-6 6v2',
    email_digest:'M2.5 4.5h11v7h-11zm0 .5L8 8.5 13.5 5',
    email_send:'M4.5 7h7v6h-7zm1.5 0V5a2 2 0 1 1 4 0v2m-2 2.5V11',
    file_archive:'M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6 9h4',
    web_patrol:'M8 13a5 5 0 1 1 0-10 5 5 0 0 1 0 10Zm-4.5-5h9M8 3c2 2 2 8 0 10m0-10c-2 2-2 8 0 10',
  }
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d={path[type]}/></svg>
}
function BraunNode({data,selected,isConnectable}: NodeProps<FlowNode>) {
  const {definition:n,active,waiting,completed,retries,resolvedProvider}=data
  const {code,type}=modules[n.type] ?? {code:'MOD',type:'Module'}
  const cfg=n.config
  const providerId=resolvedProvider ?? cfg.provider
  const provider=providerId ? providerLabel(providerId) : 'Provider unset'
  const providerTitle=cfg.useDefaultProvider ? provider+' · Workbench default' : provider
  const role=cfg.role || 'Agent'
  const branches=branchHandles(n.type)
  let metadata=''
  switch(n.type) {
    case 'trigger': metadata='On todo approval';break
    case 'planner': metadata='Prepare assignment context';break
    case 'agent_run': metadata=role+(cfg.useDefaultProvider?' · Default':providerId?' · Override':' · Provider unset');break
    case 'approval_gate': metadata='3D Orange Key';break
    case 'condition': metadata=String(cfg.expression ?? 'Choose a condition').replace(/^lastStep\./,'');break
    case 'loop_guard': metadata='maxRetries: '+String(cfg.maxRetries ?? '—');break
    case 'github_sync': metadata='Notifications, issues and reviews';break
    case 'email_digest': metadata='Read-only mail digest';break
    case 'email_send': metadata='Tier 1 · Orange Key';break
    case 'file_archive': metadata=cfg.dryRun === true ? 'Dry-run preview' : 'Move with undo journal';break
    case 'web_patrol': metadata=cfg.mode === 'instabox-browser' ? 'InstaBox browser' : 'Report changed sources';break
  }
  return <article className="wf-card" data-type={n.type} data-active={active} data-selected={selected}>
    <Handle aria-label="Input" type="target" id="in" position={Position.Left} className="wf-port wf-input" isConnectable={isConnectable}/>
    {data.inputAliases.map(id=><Handle key={id} type="target" id={id} position={Position.Left}
      className="wf-port wf-input" style={{visibility:'hidden'}} isConnectable={false}/>)}
    <div className="wf-card-head">
      {n.type==='agent_run'
        ? <><AgentIcon provider={providerId} title={providerTitle} variant="oled" size={24}/><span className="wf-agent-index" title="Agent run">{code}</span></>
        : <span className="wf-card-kind"><span className={n.type==='approval_gate' || n.type==='email_send' ? 'wf-gate-key' : undefined}><Mark type={n.type}/></span><span>{type}</span></span>}
      {n.type!=='agent_run' && <span className="wf-code">{code}</span>}
    </div>
    <div className="wf-card-main"><strong className="wf-card-title" title={n.label}>{n.label}</strong>
      <span className="wf-card-meta" title={metadata}>{metadata}</span>
      <div className="wf-card-status">
        {active ? <span className="wf-executing">{waiting?'Waiting 3D key':'Running'}</span> :
          completed ? <span className="wf-completed"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5.5" fill="#697f68"/><path d="m3.2 6 1.9 1.9 3.7-4" fill="none" stroke="white" strokeWidth="1.3"/></svg> Done</span> : null}
        {n.type==='loop_guard' && <span className="wf-retries" aria-label={retries+' retries out of '+cfg.maxRetries}>{retries}/{String(cfg.maxRetries ?? '—')}</span>}
      </div>
    </div>
    {branches.length ? branches.map((branch,i)=><div key={branch} className={'wf-output-branch lane-'+i}>
      <span aria-hidden="true">{branch}</span>
      <Handle aria-label={branch+' output'} type="source" position={Position.Right} id={branch} isConnectable={isConnectable} className="wf-port"/>
    </div>) : <Handle aria-label="Output" type="source" id="out" position={Position.Right} className="wf-port wf-output" isConnectable={isConnectable}/>}
  </article>
}

export default memo(BraunNode)
