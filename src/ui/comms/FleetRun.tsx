import { useState } from 'react'
import { containsPath, type FleetPlan } from '../../../daemon/comms/fleet.mjs'
import { fleetSteps, omitTurns } from './fleetPlan'
import { AgentBadge } from '../icons/AgentIcon'
import { diffRows } from './fleetDiff'
import FleetNote from './FleetNote'
import FleetQueue from './FleetQueue'
import { agentProfiles, type CommsClient, type CommsMessage, type CommsRoom } from './commsTypes'

interface Props {
  phase?: 'waiting' | 'running' | 'comparing'
  room: CommsRoom
  planMessage: CommsMessage
  messages: CommsMessage[]
  sandbox: boolean
  busy: boolean
  comms: CommsClient
  act(action: () => Promise<unknown>): Promise<void>
  onDuplicate(plan: FleetPlan): void
  onJump(index: number): void
}

export default function FleetRun({ room, planMessage, messages, sandbox, busy, comms, act, onDuplicate, onJump, phase }: Props) {
  const [selection, setSelection] = useState<number>()
  const [search, setSearch] = useState('')
  const [unread, setUnread] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [editing, setEditing] = useState<{ index: number; version: number; note?: string }>()
  const plan = planMessage.fleet!
  const active = Boolean(room.activeRunId && room.activeRunId === planMessage.fleetRunId)
  const finished = Boolean(planMessage.finishedAt)
  const turns = messages.filter(message => message.fleetId === planMessage.id)
  const order = fleetSteps(plan, turns)
  const completed = new Set(order.filter(step => step.reply?.status === 'done').map(step => step.agent))
  const done = completed.size
  const review = planMessage.review
  const files = review?.files ?? []
  const reviewed = files.filter(file => file.reviewed).length
  const filtered = files.map((file, index) => ({ ...file, index,
    owners: plan.tasks.filter(task => task.paths.some(path => containsPath(path, file.path))),
  })).filter(file => (!unread || !file.reviewed) && file.path.toLowerCase().includes(search.trim().toLowerCase()))
  const current = filtered.find(file => file.index === selection) ?? filtered[0]
  const delegate = current?.owners.find(task => room.members.includes(task.agent))?.agent ??
    room.members.find(agent => agent !== 'lead')

  return <div className="fleet-run">
    <div className="fleet-sheet">
      <div className="fleet-heading">
        <h3>{plan.goal}</h3>
        {active && !stopping && <button type="button" disabled={busy} onClick={()=>setStopping(true)}>Stop run</button>}
        {!active && <button type="button" onClick={()=>onDuplicate(plan)}>Duplicate plan</button>}
      </div>
      {active && stopping && <div className="fleet-actions">
        <p>Stop all remaining turns? Existing edits stay in the workspace.</p>
        <button type="button" onClick={()=>setStopping(false)}>Keep running</button>
        <button type="button" className="fleet-primary" disabled={busy}
          onClick={()=>void act(()=>comms.stop(room.id, planMessage.fleetRunId))}>Stop remaining turns</button>
      </div>}
      <p className="fleet-progress" role="status">{plan.mode === 'serial' ? 'Sequential' : plan.mode === 'auto' ? 'Auto' : 'Parallel'} · {done} of {plan.tasks.length} completed
        {active ? phase === 'waiting' ? ' · Waiting for workspace' : phase === 'comparing' ? ' · Comparing changes' : ' · In progress' :
          !finished ? ' · Interrupted' : done < plan.tasks.length ? ' · Incomplete' : ' · Finished'}</p>
      {turns.filter(turn => turn.role === 'system' && turn.cards?.some(card => card.type === 'error')).map(turn =>
        <p key={turn.id} role="alert" className="fleet-warning">{turn.content}</p>)}
      {plan.tasks.map((task, index) => {
        const { reply, approval, blockedBy, waitingFor, waits } = order[index]
        const summary = reply?.cards?.find(card => card.type === 'summary')
        const status = approval ? 'Needs approval' : reply?.status === 'streaming' ? 'Running' :
          reply?.status ?? (active && !blockedBy.length ? 'Queued' : 'Not started')
        return <section key={task.agent} className="fleet-turn" tabIndex={-1} aria-label={agentProfiles[task.agent].name}>
          <div className="fleet-agent">
            <AgentBadge provider={task.agent} size={32}/>
            <strong>{agentProfiles[task.agent].name}</strong>
            <span className="fleet-state" data-state={status}>{status}</span>
          </div>
          <p>{task.task}</p>
          <code>{task.paths.join('  ·  ')}</code>
          {!reply && blockedBy.length > 0 ?
            <p className="fleet-blocked">Blocked by @{blockedBy.join(', @')}. A required turn did not finish successfully.</p> :
            !reply && active && waitingFor.length > 0 ?
              <p className="fleet-checks">Waiting for @{waitingFor.join(', @')}</p> :
              waits.length > 0 && <p className="fleet-checks">Depends on {waits.map(wait =>
                '@' + plan.tasks[wait.index].agent).join(', ')}</p>}
          {approval?.type === 'approval' && <div className="fleet-gate">
            <strong>{approval.command}</strong>
            <p>{approval.summary}</p>
            {approval.deskOnly ? <p>Use the orange key on the desk.</p> : <div className="fleet-actions">
              <button type="button" className="fleet-primary" disabled={!active || busy}
                onClick={()=>void act(()=>comms.decideApproval(approval.id, 'approve'))}>Approve</button>
              <button type="button" disabled={!active || busy}
                onClick={()=>void act(()=>comms.decideApproval(approval.id, 'abort'))}>Decline</button>
            </div>}
          </div>}
          {reply?.content && <pre className="fleet-output" tabIndex={0}>{reply.content}</pre>}
          {summary && <p className="fleet-checks">Checks · {summary.testStatus || 'Not independently verified'}</p>}
          {reply?.cards?.map((card, i) => card.type === 'error' && <p key={i} role="alert" className="fleet-warning">{card.message}</p>)}
        </section>
      })}
      {!active && done > 0 && done < plan.tasks.length &&
        <button type="button" onClick={()=>onDuplicate(omitTurns(plan, completed))}>Draft unfinished turns</button>}
    </div>
    {active && !review && !planMessage.reviewError ? <FleetQueue plan={plan} steps={order} onJump={onJump}/> :
    <section className="fleet-review" aria-label="Change review">
      <div className="fleet-heading"><h3>Change review</h3>
        {files.length > 0 && <span role="status">{reviewed} / {files.length} reviewed</span>}
      </div>
      {review?.branch && <code>{review.branch}</code>}
      {planMessage.reviewError && <p className="fleet-warning">{planMessage.reviewError}</p>}
      {!review && !planMessage.reviewError && <p>No workspace comparison was recorded. Check local files if a turn was interrupted.</p>}
      {review && <><p>{sandbox ? 'Simulated file previews. Review marks last until reload.' :
        'Shared checkout observations. Assigned paths describe intent, not authorship. Review marks do not apply changes.'}</p>
        {(review.limited || review.omitted > 0) && <p className="fleet-warning">Partial comparison. {review.omitted} additional paths omitted. Inspect the checkout locally.</p>}
        {!files.length ? <p>No changes detected within the captured files.</p> : <>
          <div className="fleet-filter">
            <input type="search" aria-label="Filter files" placeholder="Filter files" value={search} onChange={e=>setSearch(e.target.value)}/>
            <label><input type="checkbox" checked={unread} onChange={e=>setUnread(e.target.checked)}/> Unreviewed</label>
          </div>
          <div className="fleet-files">
            {filtered.map(file => <button type="button" key={file.index} aria-pressed={file.index === current?.index}
              onClick={()=>setSelection(file.index)}>
              <code>{file.path}</code>
              <span data-unassigned={!file.owners.length}>{file.note ? 'Note · ' : ''}{file.reviewed ? 'Reviewed · ' : ''}
                {file.owners.map(owner => '@' + owner.agent).join(', ') || 'Outside plan'}</span>
            </button>)}
            {!current && <p>{reviewed === files.length && unread ? 'All listed files reviewed.' : 'No matching files.'}</p>}
          </div>
          {current && <section className="fleet-detail" key={current.index}>
            <div className="fleet-heading">
              <code>{current.path}</code>
              <button type="button" disabled={busy} onClick={()=>void act(()=>comms.reviewFile(room.id, {
                messageId: planMessage.id, index: current.index, version: review.version, reviewed: !current.reviewed,
              }))}>{current.reviewed ? 'Mark unreviewed' : 'Mark reviewed'}</button>
            </div>
            {!current.owners.length && <p className="fleet-warning">Outside every assigned scope. Check this file before accepting the work.</p>}
            {current.preexisting && <p>This file already had local state. The Git preview may include earlier edits.</p>}
            {current.lines.length > 0 ? <pre className="fleet-diff" tabIndex={0} aria-label="Diff preview">
              {diffRows(current.lines).map(({ text, sign, oldLine, newLine }, index) =>
                <span data-sign={sign} key={index}><i>{oldLine}</i><i>{newLine}</i><code>{text}</code></span>)}
            </pre> : <p>No text preview captured. Inspect the file in your editor.</p>}
            {current.truncated && <p>Preview shortened. Open the full diff locally.</p>}
            {current.note && <p className="fleet-annotation">{current.note}</p>}
            <div className="fleet-actions">
              <button type="button" disabled={busy} onClick={()=>setEditing({
                index: current.index, version: review.version, note: current.note,
              })}>{current.note ? 'Edit note' : 'Add note'}</button>
              <button type="button" disabled={!delegate || current.path.includes('[redacted]')} onClick={()=>{
                if (!delegate) return
                onDuplicate({
                  goal: ('Follow up on ' + plan.goal).slice(0, 500), mode: 'parallel',
                  tasks: [{ agent: delegate, paths: [current.path],
                    task: current.note || 'Inspect the reported change and explain whether it meets the shared goal.' }],
                })
              }}>Draft follow-up</button>
            </div>
          </section>}
          {editing && <FleetNote path={files[editing.index].path} note={editing.note} onClose={()=>setEditing(undefined)}
            onSave={note=>comms.reviewFile(room.id, { messageId: planMessage.id, version: editing.version,
              index: editing.index, reviewed: files[editing.index].reviewed, note })}/>}
        </>}
      </>}
    </section>}
  </div>
}
