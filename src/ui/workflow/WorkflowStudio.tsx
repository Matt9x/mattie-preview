import { useEffect, useMemo, useRef, useState } from 'react'
import '@xyflow/react/dist/style.css'
import './workflowStudio.css'
import './studioShell.css'
import { builtInWorkflows, courseworkWorkflow } from '../../../daemon/template.mjs'
import { validateWorkflowGraph } from '../../../daemon/workflowValidator.mjs'
import type { Board, Run, Workflow, WorkbenchClient } from '../workbenchClient'
import WorkflowCanvas, { type CanvasSelection } from './WorkflowCanvas'
import { tidyWorkflow } from './workflowLayout'
import NodeInspectorPanel, { nodeNames } from './NodeInspectorPanel'
import { dailyOpsCodes } from './dailyOpsCodes'

type GraphNode = Workflow['nodes'][number]
type Issue = { code: string; message: string; nodeId?: string; edgeId?: string }
type Draft = { graph: Workflow; base?: Workflow }
type Shelf = {
  id: string; runId: string; selection: CanvasSelection; drafts: Record<string, Draft>
  recent: Record<string, Workflow>; notice: string; remoteIssues: Issue[]
}
interface Props {
  client: WorkbenchClient; board: Board | null; sandbox: boolean; initialWorkflowId?: string
  initialRunId?: string; onDirtyChange?: (value: boolean) => void
}
const builtin = courseworkWorkflow.id
const protectedIds = new Set(builtInWorkflows.map(graph => graph.id))
const addTypes: Exclude<GraphNode['type'], 'trigger'>[] = ['agent_run', 'approval_gate', 'condition', 'loop_guard', 'planner',
  'github_sync', 'email_digest', 'email_send', 'file_archive', 'web_patrol']
const configFor = (type: GraphNode['type']): NonNullable<GraphNode['config']> => {
  if (type === 'agent_run') return { provider: 'mock', role: 'task', promptTemplate: 'Complete the assignment using the available specification.' }
  if (type === 'condition') return { expression: 'lastStep.exitCode === 0' }
  if (type === 'approval_gate') return { summary: 'Review the work at the desk before continuing.' }
  if (type === 'loop_guard') return { maxRetries: 3 }
  if (type === 'file_archive') return { dryRun: true }
  return {}
}
const newId = (prefix: string) => prefix + '-' + (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2))
const active = (run: Run) => !run.finishedAt && !['aborted', 'cancelled', 'canceled', 'failed', 'completed', 'succeeded', 'success'].includes(run.status.toLowerCase())
const same = (a: Workflow, b: Workflow) => JSON.stringify(a) === JSON.stringify(b)
function without<T,>(map: Record<string, T>, id: string) {
  const copy = { ...map }; delete copy[id]; return copy
}
function cleanSelection(selection: CanvasSelection, graph: Workflow): CanvasSelection {
  if (selection?.kind === 'node' && graph.nodes.some(n => n.id === selection.id)) return selection
  if (selection?.kind === 'edge' && graph.edges.some(e => e.id === selection.id)) return selection
  return null
}

export default function WorkflowStudio({ client, board, sandbox, initialWorkflowId, initialRunId, onDirtyChange }: Props) {
  const scope = sandbox ? 'sandbox' : 'bridge:' + client.endpoint
  const seed = useMemo<Shelf>(() => ({ id: initialWorkflowId || builtin, runId: initialRunId || '', selection: null,
    drafts: {}, recent: {}, notice: '', remoteIssues: [] }), [initialWorkflowId, initialRunId])
  const [shelves, setShelves] = useState<Record<string, Shelf>>({})
  const shelf = shelves[scope] ?? seed
  function update(fn: (prev: Shelf) => Shelf) {
    setShelves(all => ({ ...all, [scope]: fn(all[scope] ?? seed) }))
  }
  const dirty = Object.values(shelves).some(s => Object.keys(s.drafts).length > 0)
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  const navigation = useRef({ initialWorkflowId, initialRunId })
  useEffect(() => {
    if (initialWorkflowId === navigation.current.initialWorkflowId && initialRunId === navigation.current.initialRunId) return
    navigation.current = { initialWorkflowId, initialRunId }
    if (initialWorkflowId || initialRunId) setShelves(all => ({ ...all, [scope]: {
      ...(all[scope] ?? seed), id: initialWorkflowId || builtin, runId: initialRunId || '', selection: null, notice: '', remoteIssues: [],
    } }))
  }, [initialWorkflowId, initialRunId, scope, seed])

  const [menu, setMenu] = useState<'add' | 'issues' | null>(null)
  const [confirm, setConfirm] = useState<{ type: 'delete' | 'reset' | 'discard'; id: string; scope: string } | null>(null)
  const [focusRequest, setFocus] = useState<{ kind: 'node' | 'edge'; id: string; nonce: number } | null>(null)
  const [fitKey, setFitKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const counter = useRef(0)
  const runs = sandbox ? [] : board?.runs ?? []
  const run = runs.find(r => r.id === shelf.runId)
  const persisted = sandbox ? builtInWorkflows : board?.workflows ?? []
  useEffect(() => {
    if (sandbox || !board || !Object.keys(shelf.recent).length) return
    const acknowledged = board.workflows.filter(g => g.id in shelf.recent && (g.revision ?? 0) >= (shelf.recent[g.id].revision ?? 0))
    if (acknowledged.length) setShelves(all => {
      const state = all[scope]
      if (!state) return all
      const recent = { ...state.recent }
      for (const g of acknowledged) if ((g.revision ?? 0) >= (recent[g.id]?.revision ?? Infinity)) delete recent[g.id]
      return { ...all, [scope]: { ...state, recent } }
    })
  }, [board, sandbox, scope, shelf.recent])
  const graphs = new Map<string, Workflow>(Object.values(shelf.recent).map(g => [g.id, g]))
  for (const g of persisted) graphs.set(g.id, g)
  for (const { graph } of Object.values(shelf.drafts)) graphs.set(graph.id, graph)
  const workflowId = run?.workflowId || shelf.id
  const graph = run?.workflowSnapshot ?? (run ? persisted.find(g => g.id === workflowId) : graphs.get(workflowId))
    ?? (!run ? [...graphs.values()][0] : undefined)
  const draft = graph && !run ? shelf.drafts[graph.id] : undefined
  const readonly = !!run || busy
  const requestedSelection = !shelves[scope] && run?.currentNodeId
    ? { kind: 'node' as const, id: run.currentNodeId } : shelf.selection
  const selection = graph ? cleanSelection(requestedSelection, graph) : null
  const validation = useMemo(() => graph ? validateWorkflowGraph(graph) : { valid: true, errors: [] }, [graph])
  const issues: Issue[] = [...validation.errors, ...shelf.remoteIssues]
  const runActive = graph && runs.some(r => r.workflowId === graph.id && active(r))
  const available = sandbox || !!board
  const defaultAgents = sandbox ? undefined : board?.settings.defaultAgents

  function choose(id: string, runId = '', selected: CanvasSelection = null) {
    setMenu(null); setConfirm(null); setFocus(null); setFitKey(key => key + 1)
    update(s => ({ ...s, id, runId, selection: selected, notice: '', remoteIssues: [] }))
  }
  function select(value: CanvasSelection) { update(s => ({ ...s, selection: value })) }
  function change(next: Workflow) {
    if (!graph || readonly) return
    update(s => {
      const before = s.drafts[next.id]
      const base = before ? before.base : graph
      const drafts = base && same(base, next) ? without(s.drafts, next.id) : { ...s.drafts, [next.id]: { graph: next, base } }
      return { ...s, drafts, notice: '', remoteIssues: [] }
    })
  }
  function localDraft(next: Workflow) {
    choose(next.id)
    update(s => ({ ...s, drafts: { ...s.drafts, [next.id]: { graph: next } } }))
  }
  function fresh() {
    localDraft({ id: newId('workflow'), name: 'Untitled workflow', description: '',
      nodes: [{ id: 'trigger', type: 'trigger', label: 'Approved assignment', position: { x: 32, y: 96 }, config: {} }], edges: [] })
  }
  function addNode(type: Exclude<GraphNode['type'], 'trigger'>) {
    if (!graph || readonly) return
    const predecessor = graph.nodes.find(n => selection?.kind === 'node' && n.id === selection.id) ?? graph.nodes.at(-1)
    const x = Math.round(((predecessor?.position.x ?? 0) + 256) / 16) * 16
    let y = Math.round((predecessor?.position.y ?? 96) / 16) * 16
    while (graph.nodes.some(n => Math.abs(n.position.x - x) < 220 && Math.abs(n.position.y - y) < 100)) y += 144
    const added = { id: newId(type), type, label: nodeNames[type], position: { x, y }, config: configFor(type) }
    change({ ...graph, nodes: [...graph.nodes, added] })
    const target = { kind: 'node' as const, id: added.id }
    select(target); setFocus({ ...target, nonce: ++counter.current }); setMenu(null)
  }
  function focus(issue: Issue) {
    const target = issue.edgeId && graph?.edges.some(e => e.id === issue.edgeId) ? { kind: 'edge' as const, id: issue.edgeId }
      : issue.nodeId && graph?.nodes.some(n => n.id === issue.nodeId) ? { kind: 'node' as const, id: issue.nodeId } : null
    select(target)
    if (target) setFocus({ ...target, nonce: ++counter.current })
    setMenu(null)
  }
  async function perform(operation: () => Promise<void>) {
    if (lock.current) return
    lock.current = true; setBusy(true); setMenu(null); setConfirm(null)
    try { await operation() }
    catch (error) {
      const details = (error as { errors?: Issue[] })?.errors
      update(s => ({ ...s, notice: error instanceof Error ? error.message : 'The bridge could not complete the request.',
        remoteIssues: Array.isArray(details) ? details.filter(i => i && typeof i.message === 'string') : [] }))
      if (details?.length) setMenu('issues')
    } finally { lock.current = false; setBusy(false) }
  }
  async function accept(result: unknown, id: string, notice: string, removeDraft = true) {
    if (!result || typeof result !== 'object' || !('nodes' in result) || !('id' in result)) throw new Error('The bridge returned an invalid workflow.')
    const saved = result as Workflow
    await client.refresh()
    update(s => ({ ...s, id: saved.id, runId: '', drafts: removeDraft ? without(s.drafts, id) : s.drafts,
      recent: { ...s.recent, [saved.id]: saved }, selection: cleanSelection(s.selection, saved), notice, remoteIssues: [] }))
  }
  function save() {
    if (!graph || !draft || sandbox || !available || !validation.valid || readonly) return
    const create = !draft.base
    void perform(async () => {
      const result = await client.request(create ? 'POST' : 'PUT', create ? '/api/workflows' : '/api/workflows/' + encodeURIComponent(graph.id), graph)
      await accept(result, graph.id, 'Workflow saved.')
    })
  }
  function duplicate() {
    if (!graph || readonly) return
    if (sandbox || draft) {
      const copy = structuredClone(graph)
      delete copy.revision
      localDraft({ ...copy, id: newId('workflow'), name: (graph.name || 'Untitled workflow') + ' (copy)' })
    } else void perform(async () => {
      const result = await client.request('POST', '/api/workflows/' + encodeURIComponent(graph.id) + '/duplicate', {})
      await accept(result, graph.id, 'Workflow duplicated.', false)
      setFitKey(key => key + 1)
    })
  }
  function confirmAction() {
    if (!graph || !confirm || confirm.id !== graph.id || confirm.scope !== scope || readonly) return
    const command = confirm.type
    if (command === 'discard') {
      update(s => ({ ...s, drafts: without(s.drafts, graph.id), selection: null,
        id: draft?.base ? graph.id : builtin, notice: 'Draft discarded.', remoteIssues: [] }))
      setConfirm(null); setFitKey(key => key + 1)
      return
    }
    if (command === 'delete' && (protectedIds.has(graph.id) || runActive)) return
    if (command === 'reset' && !protectedIds.has(graph.id)) return
    void perform(async () => {
      const path = '/api/workflows/' + encodeURIComponent(graph.id)
      const revision = graph.revision
      if (command === 'reset' && !sandbox) {
        await accept(await client.request('POST', path + '/reset', { revision }), graph.id, 'Built-in workflow restored.')
      } else {
        if (command === 'delete' && !sandbox && (!draft || draft.base)) {
          await client.request('DELETE', path, { revision }); await client.refresh()
        }
        update(s => ({ ...s, id: command === 'reset' ? graph.id : builtin, runId: '', selection: null, drafts: without(s.drafts, graph.id),
          recent: without(s.recent, graph.id), notice: command === 'reset' ? 'Built-in layout restored.' : 'Workflow deleted.', remoteIssues: [] }))
      }
      setFitKey(key => key + 1)
    })
  }
  const isBuiltIn = !!graph && protectedIds.has(graph.id)
  return <section className="ws-studio" aria-label="Workflow Studio">
    <div className="ws-commandbar" role="toolbar" aria-label="Workflow tools">
      <div className="ws-tool-bank" role="group" aria-label="Manage workflows">
        <select aria-label="Workflow" title={graph?.name || 'Choose workflow'} value={graph?.id ?? ''} disabled={busy || !graphs.size}
          onChange={e => choose(e.target.value)}>
          {!graphs.size && <option value="">Choose workflow</option>}
          {run && graph && !graphs.has(graph.id) && <option value={graph.id}>{graph.name}</option>}
          {[...graphs.values()].map(g => <option key={g.id} value={g.id}>{g.name || 'Untitled workflow'}{shelf.drafts[g.id] ? ' *' : ''}</option>)}
        </select>
        <button type="button" disabled={busy || !available} onClick={fresh}>+ New</button>
        <button type="button" disabled={readonly || !graph || !available} onClick={duplicate}>Duplicate</button>
        <button type="button" disabled={readonly || !graph || isBuiltIn || !!runActive || !available}
          title={isBuiltIn ? 'The built-in workflow is protected' : runActive ? 'A run is active' : 'Delete this workflow'}
          onClick={() => { setMenu(null); setConfirm({ type: 'delete', id: graph!.id, scope }) }}>Delete</button>
        <button type="button" disabled={readonly || !isBuiltIn || !available} onClick={() => {
          if (graph) { setMenu(null); setConfirm({ type: 'reset', id: graph.id, scope }) }
        }}>Reset Built-in</button>
      </div>
      <div className="ws-tool-bank ws-graph-tools" role="group" aria-label="Edit graph">
        <div className="ws-tool-anchor">
          <button type="button" disabled={readonly || !graph} aria-expanded={menu === 'add'} onClick={() => {
            setConfirm(null); setMenu(menu === 'add' ? null : 'add')
          }}>+ Add Node</button>
          {menu === 'add' && !readonly && <div className="ws-flyout ws-add-menu" role="group" aria-label="Add node type">
            {addTypes.map(type => <button type="button" key={type} onClick={() => addNode(type)} aria-description={type === 'email_send' ? 'Tier 1 · Orange Key approval required' : undefined}>
              {nodeNames[type]}{dailyOpsCodes[type] && <span className="ws-node-type-code" data-gated={type === 'email_send'} aria-hidden="true">{dailyOpsCodes[type]}</span>}
            </button>)}
            <button type="button" onClick={() => setMenu(null)}>Cancel</button>
          </div>}
        </div>
        <button type="button" disabled={readonly || !graph} onClick={() => {
          if (graph) { change(tidyWorkflow(graph)); setFitKey(key => key + 1) }
        }}>Tidy Layout</button>
        <div className="ws-tool-anchor">
          <button type="button" className="ws-validation" data-invalid={issues.length > 0} disabled={!graph || !issues.length} aria-expanded={menu === 'issues'}
            onClick={() => { setConfirm(null); setMenu(menu === 'issues' ? null : 'issues') }}>
            {!graph ? 'No graph' : issues.length ? issues.length + (issues.length === 1 ? ' issue' : ' issues') : 'Valid Graph'}
          </button>
          {menu === 'issues' && <div className="ws-flyout ws-issues" role="group" aria-label="Graph validation issues">
            {issues.map((issue, i) => <button type="button" key={issue.code + i} onClick={() => focus(issue)}>{issue.message}</button>)}
            <button type="button" onClick={() => setMenu(null)}>Close</button>
          </div>}
        </div>
        {!sandbox && runs.length > 0 && <select className="ws-run-select" aria-label="Run telemetry" value={run?.id ?? ''} disabled={busy}
          onChange={e => {
            const next = runs.find(r => r.id === e.target.value)
            choose(next?.workflowId || graph?.id || builtin, next?.id || '', next?.currentNodeId ? { kind: 'node', id: next.currentNodeId } : null)
          }}>
          <option value="">Edit workflow</option>
          {[...runs].reverse().map(r => <option key={r.id} value={r.id}>{board?.todos.find(t => t.id === r.todoId)?.title || r.title || r.id} · {r.status}</option>)}
        </select>}
      </div>
      <button type="button" className="ws-save" disabled={readonly || !draft || !validation.valid || sandbox || !available}
        title={sandbox ? 'Connect Local Bridge to save' : 'Save workflow to the local bridge'} onClick={save}>Save Workflow</button>
    </div>
    {confirm && confirm.id === graph?.id && confirm.scope === scope && <div className="ws-confirm" role="group" aria-label="Confirm workflow change">
      <span>{confirm.type === 'reset' ? 'Restore the built-in definition and discard edits?' : confirm.type === 'discard'
        ? 'Discard your unsaved edits to this workflow?' : 'Delete “' + (graph.name || 'Untitled workflow') + '”?'}</span>
      <button type="button" disabled={busy || (confirm.type === 'delete' && !!runActive)} onClick={confirmAction}>
        {confirm.type === 'reset' ? 'Restore workflow' : confirm.type === 'discard' ? 'Confirm discard' : 'Confirm delete'}
      </button>
      <button type="button" autoFocus onClick={() => setConfirm(null)}>Cancel</button>
    </div>}
    {graph ? <div className="ws-workspace">
      <div className="ws-canvas-host"><WorkflowCanvas key={scope + ':' + graph.id + ':' + (run?.id ?? '')}
        workflow={graph} run={run} selection={selection} onSelect={select} onChange={change} readOnly={readonly}
        defaultAgents={defaultAgents} focusRequest={focusRequest} fitKey={fitKey} /></div>
      <NodeInspectorPanel workflow={graph} selection={selection} run={run} defaultAgents={defaultAgents}
        defaultSnapshot={board?.settings.instaboxAutoSnapshot} readOnly={readonly} onChange={change} onSelect={select} />
    </div> : <p className="ws-offline">{board ? 'Choose a workflow to edit.' : 'Waiting for the local bridge…'}</p>}
    <footer className="ws-statusbar" role="status">
      <span>{sandbox ? 'Sandbox · Connect Local Bridge to save' : run ? 'Run · ' + run.status.replaceAll('_', ' ') : draft ? 'Unsaved draft' : 'Local Bridge'}</span>
      {shelf.notice && <span>{shelf.notice}</span>}
      {draft && !readonly && <button type="button" onClick={() => { setMenu(null); setConfirm({ type: 'discard', id: graph!.id, scope }) }}>Discard draft</button>}
    </footer>
  </section>
}
