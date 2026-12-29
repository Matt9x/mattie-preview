import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import { fleetOrder, validateFleet, type FleetPlan, type FleetTask } from '../../../daemon/comms/fleet.mjs'
import { useDeskStore } from '../../core/deskStore'
import { AgentBadge } from '../icons/AgentIcon'
import { agentProfiles, type AgentId, type CommsClient, type CommsRoom, type CommsView } from './commsTypes'
import FleetRun from './FleetRun'
import FleetOrder from './FleetOrder'
import { omitTurns, reassign } from './fleetPlan'
import './fleet.css'

interface Props {
  comms: CommsClient
  room?: CommsRoom
  view: CommsView
  sandbox: boolean
  dirty: MutableRefObject<boolean>
  onSelect(id: string): void
  onSettings(): void
  onCreate(): void
  initialPlan?: string
  onComms(id?: string): void
}

function assignment(agent: AgentId): FleetTask {
  return { agent, task: '', paths: [''] }
}

function draftFor(room: CommsRoom, sample: boolean): FleetPlan {
  if (sample && room.id === 'coursework-lab' && room.members.includes('claude') && room.members.includes('codex')) {
    return { mode: 'parallel', goal: 'Keep search results when navigating back', tasks: [
      { agent: 'codex', task: 'Restore the query and scroll position when returning from a result.', paths: ['src/Search.tsx'] },
      { agent: 'claude', task: 'Cover browser back, an empty query and a deleted result.', paths: ['tests/search.spec.ts'] },
    ] }
  }
  return { mode: 'parallel', goal: '', tasks: room.members.filter(agent => agent !== 'lead').slice(0, 2).map(assignment) }
}

const time = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function WaitFor({ task, earlier, waits, onChange }: {
  task: FleetTask
  earlier: FleetTask[]
  waits: ReturnType<typeof fleetOrder>[number]['waits']
  onChange(after: AgentId[]): void
}) {
  const after = task.after ?? []
  return <div className="fleet-links" role="group" aria-label={'Prerequisites for @' + task.agent}>
    <span>Wait for</span>
    {earlier.map(({ agent }, index) => {
      const path = waits.find(wait => wait.index === index)?.path
      const linked = after.includes(agent)
      const automatic = Boolean(path && !linked)
      return <label key={agent} data-checked={linked || automatic} title={path ? 'Shared path · ' + path : undefined}>
        <input type="checkbox" checked={linked || automatic} disabled={automatic}
          aria-label={'Wait for @' + agent + ' before @' + task.agent}
          onChange={event => onChange(event.target.checked ? [...after, agent] : after.filter(id => id !== agent))}/>
        @{agent}
        {path && <small>{automatic ? 'shared path' : 'also shares a path'}</small>}
      </label>
    })}
  </div>
}

export default function Fleet({ comms, room, view, sandbox, dirty, onSelect, onSettings, onCreate, onComms, initialPlan }: Props) {
  const [drafts, setDrafts] = useState<Record<string, FleetPlan>>({})
  const [selections, setSelections] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const locked = useRef(false)
  const workspace = useRef<HTMLElement>(null)
  const endpoint = useDeskStore(s => s.bridgeUrl)
  const connected = view.status === 'connected'
  const workspaces = view.rooms.filter(item => item.roomType === 'workspace')
  const current = room?.roomType === 'workspace' ? room : workspaces[0]
  const activeId = current?.id
  const messages = activeId ? view.messages[activeId] ?? [] : []
  const plans = messages.filter(message => message.fleet).reverse()
  const selected = activeId ? selections[activeId] ?? initialPlan : undefined
  const run = selected === 'draft' ? undefined : plans.find(item => item.id === selected) ?? plans[0]
  useLayoutEffect(() => {
    // Mobile has a single scroll container. A dispatch from its bottom should show the new queue.
    if (workspace.current) workspace.current.scrollTop = 0
  }, [activeId, run?.id])
  useEffect(() => {
    if (activeId && activeId !== room?.id) onSelect(activeId)
  }, [activeId, room?.id, onSelect])
  useEffect(() => {
    dirty.current = Object.keys(drafts).length > 0
    const guard = (event: BeforeUnloadEvent) => {
      if (dirty.current) { event.preventDefault(); event.returnValue = true }
    }
    window.addEventListener('beforeunload', guard)
    return () => { dirty.current = false; window.removeEventListener('beforeunload', guard) }
  }, [dirty, drafts])

  async function act(action: () => Promise<unknown>) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    setError('')
    try { await action() }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Check the workspace and try again.') }
    finally { setBusy(false); locked.current = false }
  }

  function switchSource() {
    if (dirty.current && !window.confirm('Discard unsent plans and switch connection?')) return
    const desk = useDeskStore.getState()
    if (sandbox) desk.setLiveSource('bridge', true)
    else if (desk.activeSources.t3) desk.setLiveSource('bridge', false)
    else desk.setDataSource('mock')
  }

  if (!current) return <section className="fleet fleet-empty">
    <h2>{connected ? 'Choose a workspace' : 'Connecting to Local Bridge'}</h2>
    <p role="status">{view.error || (connected ? 'Create a workspace group to assign files.' : endpoint)}</p>
    {connected && <button type="button" onClick={onCreate}>New workspace</button>}
    {!sandbox && <button type="button" onClick={switchSource}>Return to sandbox</button>}
  </section>

  const roomId = current.id
  const nextGate = view.activeRoomRuns.find(item => item.fleetId && item.fleetId !== run?.id && item.pendingCount)
  const nextRoom = workspaces.find(item => item.id === nextGate?.roomId)
  const draft = drafts[current.id] ?? draftFor(current, sandbox && !plans.length)
  const plan = { ...draft, tasks: draft.tasks.map(task => ({ ...task, paths: task.paths.filter(path => path.trim()) })) }
  const order = fleetOrder(plan)
  const first = order.filter(step => !step.waits.length).map(step => '@' + step.agent)
  const members = current.members.filter(agent => agent !== 'lead')
  const available = members.filter(agent => !plan.tasks.some(item => item.agent === agent))
  const waiting = !connected || busy
  const blocked = waiting || Boolean(current.activeRunId)
  const pending = messages.filter(message => message.fleetId && message.cards?.some(card => card.type === 'approval' && card.status === 'pending'))
  let issue = '', conflicts: string[] = []
  try { conflicts = validateFleet(current, plan).conflicts }
  catch (reason) { issue = (reason as Error).message }
  const scopeSummary = issue || conflicts.join('. ') || (plan.mode !== 'auto' ? 'No overlapping paths in this plan.' : '')

  function select(id: string) {
    setSelections(old => ({ ...old, [roomId]: id }))
    setError('')
  }
  function jump(index: number) {
    const turn = workspace.current?.querySelectorAll<HTMLElement>('.fleet-task, .fleet-turn')[index]
    const target = turn?.querySelector<HTMLElement>('.fleet-gate') ?? turn
    target?.scrollIntoView({ block: 'nearest' })
    const focus = turn?.querySelector('textarea') ?? turn
    focus?.focus({ preventScroll: true })
  }
  function edit(next: FleetPlan) {
    setDrafts(old => ({ ...old, [roomId]: next }))
    setError('')
  }
  function change(index: number, patch: Partial<FleetTask>) {
    edit({ ...draft, tasks: draft.tasks.map((item, i) => index === i ? { ...item, ...patch } : item) })
  }
  function changeMode(mode: FleetPlan['mode']) {
    if (mode === draft.mode) return
    if (draft.tasks.some(task => task.after?.length)) {
      const name = mode === 'parallel' ? 'Parallel' : 'Sequential'
      if (!window.confirm('Switch to ' + name + ' and clear the manual dependencies?')) return
    }
    edit({ ...draft, mode, tasks: draft.tasks.map(({ after, ...task }) => task) })
  }
  function remove(agent: AgentId) {
    const linked = draft.tasks.filter(task => task.after?.includes(agent)).map(task => '@' + task.agent)
    if (linked.length && !window.confirm('Remove @' + agent + '? ' + linked.join(', ') + ' will no longer wait for this turn.')) return
    edit(omitTurns(draft, new Set([agent])))
  }
  function clearDraft() {
    setDrafts(old => {
      const next = { ...old }
      delete next[roomId]
      return next
    })
  }
  function duplicate(next: FleetPlan) {
    if (drafts[roomId] && !window.confirm('Replace the current draft?')) return
    edit(next)
    select('draft')
  }

  return <section className="fleet" aria-label="Fleet workspace" ref={workspace}>
    <div className="fleet-bar">
      <h2>Fleet</h2>
      <select aria-label="Workspace" disabled={waiting} value={current.id} onChange={e => { setError(''); onSelect(e.target.value) }}>
        {workspaces.map(item => {
          const active = view.activeRoomRuns.find(run => run.roomId === item.id)
          return <option key={item.id} value={item.id}>{item.name}{active?.pendingCount ? ' · ' + active.pendingCount + ' pending' :
            active?.phase === 'waiting' ? ' · Waiting' : item.activeRunId ? ' · Running' : ''}</option>
        })}
      </select>
      <button type="button" onClick={onCreate} disabled={waiting}>New workspace</button>
      <button type="button" onClick={onSettings} disabled={waiting}>Settings</button>
      <span className="fleet-location" title={current.workspaceDir ?? undefined}>{current.workspaceDir || 'Directory not set'}</span>
      {nextRoom && nextGate?.fleetId && <button type="button" className="fleet-next" disabled={waiting}
        title={nextRoom.name} onClick={()=>{
          onSelect(nextRoom.id)
          setSelections(old=>({ ...old, [nextRoom.id]: nextGate.fleetId! }))
        }}>Review {nextGate.pendingCount} pending · {nextRoom.name}</button>}
      <button type="button" onClick={()=>onComms(run?.id)}>Open chat</button>
    </div>
    {(error || view.error) && <p className="fleet-warning" role="alert">{error || view.error}</p>}
    <div className="fleet-grid">
      <aside className="fleet-rail">
        <button className="fleet-new" type="button" aria-pressed={!run} onClick={()=>select('draft')}>
          {drafts[current.id] ? 'Resume draft' : 'New plan'}
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 2v12M2 8h12" stroke="currentColor" strokeWidth="1.5"/></svg>
        </button>
        <FleetOrder plan={run?.fleet ?? plan} turns={run ? messages.filter(message => message.fleetId === run.id) : undefined}
          onJump={jump}/>
        <h3>Recent plans</h3>
        {!plans.length && <p>Dispatched plans will appear here.</p>}
        {plans.map(message => <button type="button" key={message.id} aria-pressed={message.id === run?.id} onClick={()=>select(message.id)}>
          <span>{message.fleet!.goal}</span>
          <small>{pending.some(item => item.fleetId === message.id) ? 'Approval needed' :
            message.finishedAt ? time.format(message.createdAt) : current.activeRunId === message.fleetRunId ? 'In progress' : 'Interrupted'}</small>
        </button>)}
      </aside>
      {run ? <FleetRun key={run.id} room={current} planMessage={run} messages={messages} comms={comms} busy={waiting}
        phase={view.activeRoomRuns.find(item=>item.fleetId === run.id)?.phase}
        act={act} onDuplicate={duplicate} onJump={jump} sandbox={sandbox}/> :
      <form className="fleet-plan" onSubmit={event => {
        event.preventDefault()
        if (blocked || issue) return
        void act(async () => {
          const id = await comms.dispatchFleet(current, plan)
          clearDraft()
          select(id)
        })
      }}>
        <div className="fleet-sheet">
          <div className="fleet-heading">
            <h3>Assign work</h3>
            <button type="button" disabled={busy} onClick={() => {
              if (!drafts[current.id] || window.confirm('Clear this plan?')) edit(draftFor(current, false))
            }}>Clear</button>
          </div>
          <fieldset disabled={busy}>
            <label className="fleet-goal">Shared goal
              <textarea rows={2} required maxLength={500} value={plan.goal} placeholder="What should work when the team is done?"
                onChange={e => edit({ ...draft, goal: e.target.value })}/>
            </label>
            {draft.tasks.map((task, index) => <div key={task.agent} className="fleet-task">
              <div className="fleet-agent">
                <AgentBadge provider={task.agent} size={32}/>
                <select aria-label={'Agent ' + (index + 1)} value={task.agent}
                  onChange={e => edit(reassign(draft, task.agent, e.target.value as AgentId))}>
                  {[task.agent, ...available].map(agent => <option key={agent} value={agent}>{agentProfiles[agent].name}</option>)}
                </select>
                {plan.mode !== 'parallel' && <small>Turn {index + 1}</small>}
                {index > 0 && plan.mode !== 'parallel' && <button type="button"
                  disabled={task.after?.includes(draft.tasks[index - 1].agent)}
                  title={task.after?.includes(draft.tasks[index - 1].agent) ? 'Clear this dependency before moving the turn.' : undefined}
                  onClick={() => {
                    const tasks = [...draft.tasks]
                    tasks.splice(index - 1, 0, ...tasks.splice(index, 1))
                    edit({ ...draft, tasks })
                  }}>Move up</button>}
                <button type="button" className="fleet-remove" aria-label={'Remove ' + agentProfiles[task.agent].name}
                  disabled={plan.tasks.length < 2} onClick={()=>remove(task.agent)}>Remove</button>
              </div>
              <div className="fleet-fields">
                <label>Assignment<textarea required rows={3} maxLength={1200} placeholder="Describe this agent’s change"
                  value={task.task} onChange={e => change(index, { task: e.target.value })}/></label>
                <label>Files or folders<textarea required rows={3} spellCheck={false} placeholder="One relative path per line"
                  value={task.paths.join('\n')} onChange={e => change(index, { paths: e.target.value.split('\n') })}/></label>
              </div>
              {plan.mode === 'auto' && index > 0 && <WaitFor task={task} earlier={draft.tasks.slice(0, index)}
                waits={order[index].waits} onChange={after => change(index, { after })}/>}
            </div>)}
            {available.length > 0 && plan.tasks.length < 4 && <button type="button" onClick={() => edit({ ...plan,
              tasks: [...draft.tasks, assignment(available[0])] })}>Add agent</button>}
          </fieldset>
        </div>
        <aside className="fleet-side">
          <h3>Execution</h3>
          <div className="fleet-choice">{(['parallel','auto','serial'] as const).map(mode =>
            <button type="button" key={mode} aria-pressed={mode === plan.mode} disabled={busy}
              onClick={()=>changeMode(mode)}>{mode === 'parallel' ? 'Parallel' : mode === 'auto' ? 'Auto' : 'Sequential'}</button>)}</div>
          <p>{plan.mode === 'parallel' ? 'Agents share one checkout. Give each a separate edit scope.' :
            plan.mode === 'auto' ? 'Use Wait for to link turns. Shared paths add a wait automatically. Independent turns can run together.' :
            'Each turn waits for the last. A failed or declined turn stops the queue.'}</p>
          <div className="fleet-check" data-issue={Boolean(issue || conflicts.length)} role="status">
            <strong>{issue ? 'Check plan' : conflicts.length ? 'Shared paths' : 'Ready for approval'}</strong>
            {scopeSummary && <p>{scopeSummary}</p>}
            {!issue && plan.mode === 'auto' && <p>First to start · {first.join(', ')}</p>}
          </div>
          <h4>File assignments</h4>
          <ul className="fleet-map">{plan.tasks.flatMap(({ agent, paths }) => paths.filter(Boolean).map((path, index) =>
            <li key={agent + index}><code>{path}</code><span>@{agent}</span></li>))}</ul>
          <p>Scopes guide agents. They do not restrict filesystem access.</p>
          {current.activeRunId && <p className="fleet-warning">This workspace has an active run. Open its plan or chat to continue.</p>}
          <div className="fleet-dispatch">
            <p>{sandbox ? 'Sandbox simulates each turn. No files or accounts are used.' :
              'Each CLI needs approval.' + (current.gitSafety.autoBranch ? ' Approval can create a local branch.' : '')}</p>
            <button className="fleet-primary" disabled={blocked || Boolean(issue)} type="submit">
              {busy ? 'Sending…' : sandbox ? 'Run simulation' : 'Request approval'}<span>{plan.tasks.length}</span>
            </button>
          </div>
        </aside>
      </form>}
    </div>
    <footer className="fleet-status">
      <strong>{sandbox ? 'Sandbox' : 'Local Bridge'}</strong>
      <span>{sandbox ? 'Simulated agents' : view.status}</span>
      <span>{view.activeRoomRuns.length} active {view.activeRoomRuns.length === 1 ? 'run' : 'runs'}</span>
      <button type="button" disabled={busy || Boolean(view.activeRoomRuns.length)} onClick={switchSource}
        title={sandbox ? endpoint : undefined}>{sandbox ? 'Connect Local Bridge' : 'Disconnect Bridge'}</button>
    </footer>
  </section>
}
