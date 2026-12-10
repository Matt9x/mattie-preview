import { useEffect, useId, useRef } from 'react'
import { workflowInstaBoxProviders } from '../../../daemon/workflowValidator.mjs'
import ExecutionTargetControl from '../ExecutionTargetControl'
import { AgentIcon, providerLabel } from '../icons/AgentIcon'
import type { Run, Workflow } from '../workbenchClient'
import type { CanvasSelection } from './WorkflowCanvas'

type GraphNode = Workflow['nodes'][number]
export const nodeNames: Record<GraphNode['type'], string> = {
  trigger: 'Trigger', planner: 'Planner', agent_run: 'Agent Run', approval_gate: 'Approval Gate',
  condition: 'Condition', loop_guard: 'Loop Guard', github_sync: 'GitHub Sync', email_digest: 'Email Digest',
  email_send: 'Send Email', file_archive: 'File Archive', web_patrol: 'Web Patrol',
}
const providers = [
  ['claude', 'Claude'], ['codex', 'Codex'], ['zcode', 'ZCode'],
  ['dsh', 'DSH'], ['antigravity', 'Antigravity'], ['mock', 'Mock'],
] as const
const defaultsAvailable = (role?: string) => ['spec', 'scaffold', 'repair'].includes(role ?? '')
const expressions = [
  ['lastStep.exitCode === 0', 'Last step succeeded (exitCode === 0)'],
  ['lastStep.exitCode !== 0', 'Last step failed (exitCode !== 0)'],
  ['specFileExists', 'Spec file exists'],
]

function LogTail({ run, nodeId }: { run: Run; nodeId: string }) {
  const tail = useRef<HTMLPreElement>(null)
  const follows = useRef(true)
  const lines = run.nodeLogs?.[nodeId] ?? []
  useEffect(() => { follows.current = true }, [run.id, nodeId])
  useEffect(() => { if (tail.current && follows.current) tail.current.scrollTop = tail.current.scrollHeight }, [lines, nodeId])
  return <section className="ws-log-tail">
    <h4>Node output</h4>
    <pre ref={tail} tabIndex={0} onScroll={e => {
      const el = e.currentTarget
      follows.current = el.scrollHeight - el.scrollTop - el.clientHeight < 12
    }}>{lines.length ? lines.slice(-60).join('\n') : 'No output for this node yet.'}</pre>
  </section>
}

function ProviderKeys({ config, defaultAgents, onChange }: {
  config: GraphNode['config']
  defaultAgents?: Record<string, string>
  onChange: (provider: string) => void
}) {
  const name = useId()
  const selected = config.useDefaultProvider ? 'default' : config.provider
  const inherited = defaultAgents?.[config.role ?? ''] ?? (config.useDefaultProvider ? config.provider : undefined)
  const defaultTitle = inherited ? 'Workbench default · ' + providerLabel(inherited) : 'Workbench default'
  const remote = config.executionTarget === 'instabox'
  const choices = [['default', 'Default'], ...providers, ...(remote ? [['bash', 'Bash']] : [])]
  return <fieldset className="ws-provider-group">
    <legend>Provider</legend>
    <div className="ws-provider-keys">
      {choices.map(([id, label]) => {
        const isDefault = id === 'default'
        const title = isDefault ? defaultTitle : providerLabel(id)
        const allowsDefault = defaultsAvailable(config.role) || config.useDefaultProvider
        const supported = !remote || (isDefault ? !inherited || workflowInstaBoxProviders.includes(inherited) : workflowInstaBoxProviders.includes(id))
        const enabled = supported && (!isDefault || allowsDefault)
        return <label className={'ws-provider-key'+(isDefault?' ws-provider-default':'')} key={id}
          title={enabled ? title : !supported ? 'Choose a provider that runs on InstaBox' : 'Workbench defaults are available for spec, scaffold and repair roles'}>
          <input type="radio" name={name} value={id} checked={selected===id} disabled={!enabled}
            aria-label={title} onChange={() => onChange(id)}/>
          <span className="ws-provider-face" aria-hidden="true">
            <AgentIcon provider={id} title={title} variant="inline" size={19}/><span>{label}</span>
          </span>
        </label>
      })}
    </div>
  </fieldset>
}

const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean)

function OpsFields({ type, config: cfg, update, defaultSnapshot }: {
  type: GraphNode['type']; config: GraphNode['config']; update(patch: Partial<GraphNode['config']>): void; defaultSnapshot?: boolean
}) {
  const modes = type === 'github_sync' ? ['auto', 'rest', 'cli', 'mock'] :
    type === 'email_send' || type === 'email_digest' ? ['live', 'mock'] :
      type === 'web_patrol' ? ['html', 'rss', 'instabox-browser', 'mock'] : []
  const modeField = modes.length > 0 && <label>Mode<select value={cfg.mode ?? modes[0]} onChange={e => {
    const mode = e.target.value
    update(type === 'web_patrol' ? { mode, executionTarget: mode === 'instabox-browser' ? 'instabox' : undefined,
      snapshotBeforeRun: mode === 'instabox-browser' ? cfg.snapshotBeforeRun : undefined } : { mode })
  }}>{modes.map(mode => <option key={mode} value={mode}>{mode === 'instabox-browser' ? 'InstaBox browser' : mode}</option>)}</select></label>
  const createTodos = <label className="wb-inline-check"><input type="checkbox" checked={cfg.createTodos ?? (type === 'github_sync')}
    onChange={e => update({ createTodos: e.target.checked })}/>Create todos from actionable items</label>
  const list = (key: 'repositories' | 'urls', name: string, placeholder: string) => <label>{name}
    <textarea rows={3} key={`${type}-${key}`} defaultValue={cfg[key]?.join('\n') ?? ''} placeholder={placeholder}
      onChange={e => update({ [key]: lines(e.target.value) })}/>
  </label>
  switch (type) {
    case 'github_sync': return <>{modeField}{list('repositories', 'Repositories', 'One owner/repo per line')}{createTodos}</>
    case 'email_digest': return <>{modeField}<label className="wb-inline-check">
      <input type="checkbox" checked={cfg.unreadOnly ?? true} onChange={e => update({ unreadOnly: e.target.checked })}/>Unread messages only</label>
      <label>Lookback days<input type="number" min="1" max="30" value={cfg.sinceDays ?? ''} placeholder="7"
        onChange={e => update({ sinceDays: e.target.value === '' ? undefined : Number(e.target.value) })}/></label>{createTodos}</>
    case 'email_send': return <>{modeField}<p className="wf-tier-note">Tier 1 · Orange Key approval required</p>
      <label>To<input type="email" value={cfg.to ?? ''} onChange={e => update({ to: e.target.value })}/></label>
      <label>Subject<input value={cfg.subject ?? ''} onChange={e => update({ subject: e.target.value })}/></label>
      <label>Message<textarea rows={5} value={cfg.body ?? ''} onChange={e => update({ body: e.target.value })}/></label></>
    case 'file_archive': return <><label>Source directory<input value={cfg.sourceDir ?? ''} spellCheck={false}
      placeholder="Configured downloads folder" onChange={e => update({ sourceDir: e.target.value || undefined })}/></label>
      <label className="wb-inline-check"><input type="checkbox" checked={cfg.dryRun ?? false}
        onChange={e => update({ dryRun: e.target.checked })}/>Dry run</label></>
    case 'web_patrol': return <>{modeField}{list('urls', 'URLs', 'One URL or feed per line')}
      {cfg.mode === 'instabox-browser' && <ExecutionTargetControl value={{ ...cfg, executionTarget: 'instabox' }}
        onChange={update} allowLocal={false} defaultSnapshot={defaultSnapshot}/>}</>
    default: return null
  }
}

interface Props {
  workflow: Workflow
  selection: CanvasSelection
  run?: Run
  defaultAgents?: Record<string, string>
  defaultSnapshot?: boolean
  readOnly: boolean
  onChange: (workflow: Workflow) => void
  onSelect: (selection: CanvasSelection) => void
}

export default function NodeInspectorPanel({ workflow, selection, run, defaultAgents, defaultSnapshot, readOnly, onChange, onSelect }: Props) {
  const node = selection?.kind === 'node' ? workflow.nodes.find(n => n.id === selection.id) : undefined
  const edge = selection?.kind === 'edge' ? workflow.edges.find(e => e.id === selection.id) : undefined
  const source = edge && workflow.nodes.find(n => n.id === edge.source)
  const target = edge && workflow.nodes.find(n => n.id === edge.target)
  const branchValues = source?.type === 'condition' ? ['true', 'false'] : source?.type === 'loop_guard' ? ['retry', 'exhausted'] : []
  const cfg = node?.config ?? {}
  function updateNode(patch: Partial<GraphNode>) {
    if (node && !readOnly) onChange({ ...workflow, nodes: workflow.nodes.map(n => n.id === node.id ? { ...n, ...patch } : n) })
  }
  function updateConfig(patch: Partial<NonNullable<GraphNode['config']>>) { updateNode({ config: { ...cfg, ...patch } }) }
  function updateTarget(patch: Pick<GraphNode['config'], 'executionTarget' | 'snapshotBeforeRun'>) {
    if (patch.executionTarget !== cfg.executionTarget) {
      const provider = cfg.useDefaultProvider ? defaultAgents?.[cfg.role ?? ''] ?? cfg.provider : cfg.provider
      if ((patch.executionTarget === 'instabox' && provider && !workflowInstaBoxProviders.includes(provider)) ||
          (patch.executionTarget === 'local' && provider === 'bash')) {
        updateConfig({ ...patch, provider: 'codex', useDefaultProvider: false })
        return
      }
    }
    updateConfig(patch)
  }
  function remove() {
    if (readOnly || node?.type === 'trigger') return
    if (node) onChange({ ...workflow, nodes: workflow.nodes.filter(n => n.id !== node.id),
      edges: workflow.edges.filter(e => e.source !== node.id && e.target !== node.id) })
    else if (edge) onChange({ ...workflow, edges: workflow.edges.filter(e => e.id !== edge.id) })
    onSelect(null)
  }
  return <aside className="ws-inspector" aria-label="Property inspector">
    <div className="ws-inspector-head">
      <h3>{node ? nodeNames[node.type] : edge ? 'Connection' : 'Workflow'}</h3>
      {selection && <button type="button" aria-label="Show workflow properties" title="Show workflow properties" onClick={() => onSelect(null)}>×</button>}
    </div>
    {node && <fieldset className={node.type === 'agent_run' ? 'ws-agent-fields' : undefined} disabled={readOnly}>
      <label>Label<input value={node.label} onChange={e => updateNode({ label: e.target.value })} /></label>
      {node.type === 'agent_run' && <>
        <ProviderKeys config={cfg} defaultAgents={defaultAgents} onChange={provider => {
          if (provider === 'default') updateConfig({ useDefaultProvider: true })
          else updateConfig({ provider, useDefaultProvider: false })
        }}/>
        <label>Role / task label<input value={cfg.role ?? ''} onChange={e => {
          const role = e.target.value
          updateConfig({ role, ...(!defaultsAvailable(role) ? { useDefaultProvider: false } : {}) })
        }} /></label>
        <label>{cfg.provider === 'bash' && !cfg.useDefaultProvider ? 'Bash command' : 'Prompt template'}
          <textarea rows={3} value={cfg.promptTemplate ?? ''} onChange={e => updateConfig({ promptTemplate: e.target.value })} /></label>
        {cfg.provider === 'bash' && !cfg.useDefaultProvider && <p className="wf-tier-note">Tier 1 · Orange Key approval required</p>}
        <label>Working sub-path <small>optional</small><input placeholder="Project root" value={cfg.workingSubpath ?? ''} onChange={e => updateConfig({ workingSubpath: e.target.value })} /></label>
        <ExecutionTargetControl value={cfg} onChange={updateTarget} defaultSnapshot={defaultSnapshot}/>
      </>}
      <OpsFields key={`${workflow.id}:${node.id}`} type={node.type} config={cfg} update={updateConfig} defaultSnapshot={defaultSnapshot}/>
      {node.type === 'approval_gate' && <label>Approval prompt<textarea rows={4} value={cfg.summary ?? ''} onChange={e => updateConfig({ summary: e.target.value })} /></label>}
      {node.type === 'condition' && <label>Expression<select value={cfg.expression ?? ''} onChange={e => updateConfig({ expression: e.target.value })}>
        {!expressions.some(([value]) => value === cfg.expression) && <option value="">Choose preset</option>}
        {expressions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>}
      {node.type === 'loop_guard' && <label>Max retries<input type="number" min="1" max="10" step="1" value={cfg.maxRetries ?? ''}
        onChange={e => updateConfig({ maxRetries: e.target.value === '' ? undefined : Number(e.target.value) })} /></label>}
      {!readOnly && <button type="button" disabled={node.type === 'trigger'} onClick={remove}>Delete Node</button>}
    </fieldset>}
    {edge && <fieldset disabled={readOnly}>
      <dl className="ws-inspector-dl"><dt>From</dt><dd>{source?.label ?? edge.source}</dd><dt>To</dt><dd>{target?.label ?? edge.target}</dd></dl>
      {branchValues.length > 0 && <label>Branch<select value={edge.sourceHandle || edge.label || ''} onChange={e => {
        const value = e.target.value
        onChange({ ...workflow, edges: workflow.edges.map(v => v.id === edge.id ? { ...v, label: value, sourceHandle: value } : v) })
      }}><option value="" disabled>Choose branch</option>{branchValues.map(v => <option key={v}>{v}</option>)}</select></label>}
      {!readOnly && <button type="button" onClick={remove}>Delete Connection</button>}
    </fieldset>}
    {!node && !edge && <fieldset disabled={readOnly}>
      <label>Workflow name<input value={workflow.name} onChange={e => onChange({ ...workflow, name: e.target.value })} /></label>
      <label>Description<textarea rows={4} value={workflow.description ?? ''} onChange={e => onChange({ ...workflow, description: e.target.value })} /></label>
      <p className="ws-counts">{workflow.nodes.length} nodes · {workflow.edges.length} connections</p>
    </fieldset>}
    {run && node && <LogTail run={run} nodeId={node.id} />}
  </aside>
}
