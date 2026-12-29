import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { decideVeyra, useDeskStore } from '../core/deskStore'
import { decisionTarget, sameTarget } from '../core/adapters/veyraAdapter'
import type { VeyraAction, VeyraOutcome, VeyraTarget } from '../../bridge/veyraSchema.mjs'
import { defaultIntentScope, type IntentScope } from '../core/attention/decisionEngine'
import type { AgentSlot } from '../core/types'
import { AgentIcon } from './icons/AgentIcon'
import SlotStrip, { slotNumber, slotProvenance, slotStatusName } from './SlotStrip'
import CausalTrail from './CausalTrail'
import TerminalCommandOutput from './TerminalCommandOutput'
import './terminalInspector.css'

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

export default function TerminalInspector({ onReviewDecision }: { onReviewDecision(approvalId: string): void }) {
  const slot = useDeskStore(s => s.slots[s.activeSlotIndex])
  const logs = useDeskStore(s => s.logs)
  const live = useDeskStore(s => s.dataSource !== 'mock')
  const connectionError = useDeskStore(s => s.slots[s.activeSlotIndex].source === 't3'
    ? s.sourceConnections.t3.error : s.sourceConnections.bridge.error)
  const paused = useDeskStore(s => s.pausedSlotIds.includes(slot.id))
  const provenance = slotProvenance(slot)
  const { setCameraFocus } = useDeskStore.getState()
  const log = useRef<HTMLDivElement>(null)
  const entries = logs.filter(entry => entry.slotIndex === slot.slotIndex)
  const lastId = entries.at(-1)?.id
  const diff = slot.status === 'CODING' ? slot.diff : undefined
  const request = slot.status === 'NEEDS_APPROVAL' ? slot.pendingApproval : undefined
  const decision = request?.decisionCard

  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [lastId, slot.slotIndex])

  return <section className="hud-terminal hud-panel" aria-label="Terminal inspector">
    <header className="terminal-header">
      <div className="terminal-tools">
        <span className="hud-caption">Terminal inspector</span>
        <SlotStrip />
      </div>
      <div className="terminal-title">
        <span className="terminal-number" aria-label={'Slot ' + slotNumber(slot.slotIndex)}>{slotNumber(slot.slotIndex)}</span>
        <span className="terminal-provider-mark" aria-hidden="true"><AgentIcon provider={slot.provider} size={18} variant="oled" title={slot.provider} /></span>
        <h2>{slot.provider}{slot.name !== slot.provider && <><span aria-hidden="true"> · </span>{slot.name}</>}</h2>
      </div>
      {provenance && <span className="terminal-source">{provenance}</span>}
      {!slot.readOnly && <IntentContractField key={slot.id} slot={slot} />}
      {!slot.readOnly && <CausalTrail key={'causal:' + slot.id} slot={slot} onReviewRollback={onReviewDecision} />}
      <div className="terminal-status">
        <span className="status-light" data-status={paused ? 'IDLE' : slot.status} data-verification={slot.verificationState} aria-hidden="true" />
        <span role="status">{paused && !slot.readOnly ? 'Paused' : slotStatusName(slot)}</span>
        <span className="terminal-task">{slot.veyra?.task.decision ? 'Veyra decision' : slot.readOnly ? 'Read only' : slot.taskLabel}</span>
      </div>
      {!slot.readOnly && slot.status !== 'IDLE' && <progress className="terminal-progress" aria-label="Task progress" max={1} value={slot.progress} />}
    </header>
    <div className="terminal-content">
      {slot.veyra && <VeyraControls key={slot.id} slot={slot} />}
      {live && connectionError && <p role="status" className="connection-error">{connectionError}</p>}
      {slot.adjustmentNote && <section className="terminal-adjustment" aria-label="Saved adjustment">
        <h3 className="hud-caption">Saved adjustment</h3><p>{slot.adjustmentNote}</p>
      </section>}
      {slot.commandOutput && <TerminalCommandOutput key={`${slot.id}:${slot.commandOutput.id}`} output={slot.commandOutput} />}
      <h3 className="hud-caption">{slot.readOnly ? 'Task summary' : 'Event log'}</h3>
      <div className="terminal-log" ref={log} role="log" aria-label="Activity log" tabIndex={0}>
        {entries.length ? entries.map(entry => <div key={entry.id}>
          <time dateTime={new Date(entry.time).toISOString()}>{clock.format(entry.time)}</time>
          <span>{entry.message}</span>
        </div>) : <div><span>{slot.lastLog}</span></div>}
      </div>
      {diff && <section className="terminal-diff" aria-label="Unified diff preview">
        <h3 className="hud-caption">Unified diff</h3>
        <div className="diff-file" title={diff.path}>{diff.path}</div>
        <pre tabIndex={0} aria-label="Code changes"><code>{diff.lines.map((line, index) =>
          <span key={index} data-change={line[0]}>{line}{'\n'}</span>
        )}</code></pre>
      </section>}
    </div>
    <footer className="terminal-footer">
      {request && <div className="terminal-approval">
        <div className="terminal-approval-status">
          <span>{request.deskOnly ? 'Physical confirmation required' : 'Pending decision'}</span>
          {decision?.reevaluatedFromVersion !== undefined &&
            <span className="terminal-reevaluated" role="status">v{decision.contractVersion} · Re-evaluated</span>}
        </div>
        <button type="button" onClick={() => onReviewDecision(request.id)}>Review Decision</button>
      </div>}
      <button className="terminal-return" aria-label="Close terminal" onClick={() => setCameraFocus('overview')}>
        <kbd>esc</kbd> to return
      </button>
    </footer>
  </section>
}

const decisionMessages: Record<VeyraOutcome, string> = {
  applied: 'Veyra recorded the decision.',
  stale: 'This decision has changed. Review the latest task in Pulse.',
  rejected: 'Veyra rejected this request. Review the task in Pulse.',
  forbidden: 'This action is not permitted.',
  unavailable: 'Veyra is unavailable. Check the task in Pulse.',
  unconfirmed: 'Decision unconfirmed. Refresh the task in Pulse before trying again.',
}

function VeyraControls({ slot }: { slot: AgentSlot }) {
  const { task, mode } = slot.veyra!
  const decision = task.decision
  const target = decisionTarget(slot)
  const [review, setReview] = useState<{target: VeyraTarget; action: VeyraAction}>()
  const [result, setResult] = useState<{target: VeyraTarget; outcome: VeyraOutcome | 'sending'}>()
  const [, tick] = useState(0)
  const sending = useRef(false)
  const pressed = useRef<{target: VeyraTarget; action: VeyraAction} | undefined>(undefined)
  useEffect(() => {
    if (!decision) return
    const timer = setTimeout(() => tick(value => value + 1), Math.max(0, Date.parse(decision.expiresAt) - Date.now() + 1))
    return () => clearTimeout(timer)
  }, [decision?.expiresAt])
  const current = result && (!target || sameTarget(result.target,target)) ? result.outcome : undefined
  const chosen = review && sameTarget(review.target,target) && decision?.allowedActions.includes(review.action) ? review : undefined
  function reviewAction(action: VeyraAction, fromPointer: boolean) {
    const start = pressed.current
    pressed.current = undefined
    if (!target || (fromPointer && (!start || start.action !== action || !sameTarget(start.target,target)))) return
    setReview({ target, action })
  }

  async function submit() {
    if (!chosen || sending.current || current) return
    sending.current = true
    setResult({ target:chosen.target, outcome:'sending' })
    setReview(undefined)
    const outcome = await decideVeyra(chosen.target, chosen.action).catch(() => 'unconfirmed' as const)
    setResult({ target:chosen.target, outcome })
    sending.current = false
  }
  const dollars = (amount: number) => '$' + (amount / 1_000_000).toFixed(6)
  return <section aria-label="Veyra decision">
    {current && <p role="status">{current === 'sending' ? 'Waiting for Veyra…' : decisionMessages[current]}</p>}
    {target && decision && !current ? <div className="terminal-contract">
      <h3 className="hud-caption">Confirm execution scope</h3>
      <p>{mode === 'demo' ? 'Demo' : 'Live'} · {task.taskId} · Revision {task.revision}</p>
      <p>{decision.destinationsCount} destinations · {decision.reviewRequired ? 'Review required' : 'No review'} · {decision.hasFileCheck ? 'File check' : 'No file check'}</p>
      <p>Estimate {dollars(task.budget.estimate)} · Limit {dollars(task.budget.limit)}</p>
      <p>Expires {new Date(decision.expiresAt).toLocaleString()}</p>
      <p>Open Pulse to check the full goal and recipients before deciding.</p>
      <div className="terminal-approval">
        {chosen ? <>
          <button type="button" onClick={() => setReview(undefined)}>Back</button>
          <button type="button" onClick={submit}>{chosen.action === 'approve' ? 'Confirm approval' : 'Confirm rejection'}</button>
        </> : decision.allowedActions.map(action =>
          <button key={action} type="button"
            onPointerDown={() => { pressed.current = { target, action } }}
            onPointerCancel={() => { pressed.current = undefined }}
            onClick={event => reviewAction(action,event.detail > 0)}>{action === 'approve' ? 'Approve' : 'Reject'}</button>)}
      </div>
    </div> : !current && task.taskStatus === 'awaiting' && <p role="status">Check this decision in Pulse.</p>}
  </section>
}

const contractPermissions = [
  ['allowSchemaChange', 'Allow schema changes'],
  ['allowExternalSend', 'Allow external sends'],
  ['allowGitPush', 'Allow Git pushes'],
] as const

function pathList(value: string) {
  return value.split('\n').map(path => path.trim()).filter(Boolean)
}

function IntentContractField({ slot }: { slot: AgentSlot }) {
  const [draft, setDraft] = useState<IntentScope | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const contract = slot.intentContract
  const current = contract ?? slot.intentScope ?? defaultIntentScope
  const version = contract?.version ?? slot.pendingApproval?.decisionCard?.contractVersion

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !draft?.summary.trim()) return
    const fields = new FormData(event.currentTarget)
    setSaving(true)
    setError('')
    try {
      await useDeskStore.getState().amendIntentContract(slot.slotIndex, {
        ...draft, summary: draft.summary.trim(),
        allowedPaths: pathList(String(fields.get('allowedPaths') ?? '')),
        forbiddenPaths: pathList(String(fields.get('forbiddenPaths') ?? '')),
      }, slot.id)
      setDraft(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the contract.')
    } finally {
      setSaving(false)
    }
  }

  return <div className="terminal-contract">
    <div className="terminal-contract-heading">
      <span>Intent Contract</span>
      {version !== undefined && <span className="terminal-contract-version" aria-label={'Contract version ' + version}>v{version}</span>}
      <button type="button" aria-expanded={draft !== null} disabled={saving} onClick={() => {
        setError('')
        setDraft(draft ? null : { ...current })
      }}>Edit Contract</button>
    </div>
    {!draft ? <p title={current.summary}>{current.summary}</p> :
      <form className="terminal-contract-editor" onSubmit={save} onKeyDown={event => {
        if (event.key === 'Escape' && !saving) { event.stopPropagation(); setDraft(null) }
      }}>
        <fieldset disabled={saving}>
          <label>Summary<input maxLength={240} required autoFocus value={draft.summary}
            onChange={event => setDraft({ ...draft, summary: event.target.value })} /></label>
          <div className="terminal-contract-paths">
            <label>Allowed paths<textarea name="allowedPaths" rows={2} spellCheck={false} defaultValue={draft.allowedPaths?.join('\n')} /></label>
            <label>Forbidden paths<textarea name="forbiddenPaths" rows={2} spellCheck={false} defaultValue={draft.forbiddenPaths?.join('\n')} /></label>
          </div>
          <div className="terminal-contract-permissions">
            {contractPermissions.map(([key, label]) => <label key={key}><input type="checkbox" checked={draft[key] === true}
              onChange={event => setDraft({ ...draft, [key]: event.target.checked })} />{label}</label>)}
          </div>
          <div className="terminal-contract-actions"><button type="button" onClick={() => setDraft(null)}>Cancel</button>
            <button type="submit">{saving ? 'Saving…' : 'Save Contract'}</button></div>
        </fieldset>
        {error && <p role="alert">{error}</p>}
      </form>}
  </div>
}
