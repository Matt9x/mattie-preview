import { useEffect, useMemo, useRef, useState } from 'react'
import { buildReturnBriefing } from '../core/attention/returnBriefing'
import { resolveCalmChoreography } from '../core/attention/calmChoreography'
import { useShowcasePresentation } from '../core/adapters/showcasePresentation'
import { useDeskStore } from '../core/deskStore'
import { needsCausalReview } from '../core/governance/causalDeskState'
import type { AgentSlot } from '../core/types'
import { setCompactMode } from '../platform/desktop'
import { AgentIcon } from './icons/AgentIcon'
import './returnBriefing.css'

const labels = { needs_decision: 'Needs Decision', completed: 'Completed', running: 'Running', resolved: 'Resolved' }

export default function ReturnBriefingModal({ since, compact, onDismiss, onReview }: {
  since: number
  compact: boolean
  onDismiss(): void
  onReview(session: AgentSlot): void
}) {
  const ledger = useDeskStore(state => state.attentionLedger)
  const sessions = useDeskStore(state => state.logicalSessions)
  const context = useDeskStore(state => state.reunionContext)
  const source = useDeskStore(state => state.dataSource)
  const contract = useDeskStore(state => state.attentionContract)
  const showcase = useShowcasePresentation()
  const causalSteps = useDeskStore(state => state.causalDesk.steps)
  const causalWarnings = useMemo(() => causalSteps.filter(needsCausalReview).sort((a, b) => b.createdAt - a.createdAt), [causalSteps])
  const causalIssue = causalWarnings[0]
  const causalCopy = causalWarnings.length > 1 ? `${causalWarnings.length} steps need review` : causalIssue?.status === 'intent_invalidated'
    ? `1 completed step invalidated by Contract v${causalIssue.invalidatedByContractVersion ?? causalIssue.contractVersion}`
    : '1 completed step has stale context'
  const closingAct = source === 'mock' && showcase.act === 'reunion'
  const protectedCount = closingAct ? showcase.shieldedCount : ledger.filter(event =>
    event.unread && event.timestamp >= since && event.status === 'deferred_by_focus').length
  const { elapsedContext } = resolveCalmChoreography({
    contract, slots: [], logicalSessions: sessions, reunionOpen: true, inspectorOpen: false,
    shieldedCount: protectedCount, elapsedMs: closingAct ? showcase.elapsedMs : context?.elapsedMs ?? 0,
    reunionReason: closingAct ? 'focus' : context?.reason,
  })
  const briefing = useMemo(() => buildReturnBriefing(ledger, sessions, since), [ledger, sessions, since])
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const openedAt = useRef<number | undefined>(undefined)
  const [navigation, setNavigation] = useState<'idle' | 'expanding' | 'failed'>('idle')
  const expanding = navigation === 'expanding'
  const decision = sessions.find(session => session.status === 'NEEDS_APPROVAL' && session.pendingApproval)

  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) {
      element.showModal()
      openedAt.current = performance.now()
    }
    heading.current?.focus({ preventScroll: true })
  }, [])

  function complete(action: () => void) {
    const start = openedAt.current
    openedAt.current = undefined
    if (source !== 'mock' && start !== undefined) useDeskStore.getState().recordReunionRecovery(performance.now() - start)
    action()
  }

  async function inspectCausalStep(stepId: string) {
    if (compact) {
      setNavigation('expanding')
      try {
        await setCompactMode(false)
        setNavigation('idle')
      } catch {
        setNavigation('failed')
        return
      }
    }
    const desk = useDeskStore.getState()
    if (desk.briefingSince !== since) return
    complete(() => {
      desk.closeBriefing()
      desk.inspectCausalStep(stepId)
    })
  }

  return <dialog ref={dialog} className="return-briefing" aria-label="Mattie · Reunion"
    onCancel={event => { event.preventDefault(); if (!expanding) complete(onDismiss) }}
    onClick={event => { if (event.target === event.currentTarget && !expanding) complete(onDismiss) }}>
    <div className="briefing-sheet">
      <header>
        <div className="briefing-heading-line">
          <span className="briefing-brand">MATTIE · REUNION</span>
          {elapsedContext && <span className="briefing-elapsed">{elapsedContext}</span>}
        </div>
        <h2 ref={heading} id="briefing-heading" tabIndex={-1}>Ready for handoff</h2>
      </header>
      <dl className="briefing-metrics">
        <div><dt>{labels.completed}</dt><dd>{briefing.completedCount}</dd></div>
        <div><dt>{labels.running}</dt><dd>{briefing.runningCount}</dd></div>
        <div><dt>{labels.needs_decision}</dt><dd data-attention={briefing.decisionCount > 0}>{briefing.decisionCount}</dd></div>
      </dl>
      {briefing.rows.length > 0 && <ul className="briefing-rows" aria-label="Project activity">
        {briefing.rows.map(row => <li key={row.id ?? row.projectId} data-status={row.status}>
          <span className="briefing-provider"><AgentIcon provider={row.provider} size={17} title={row.provider} /></span>
          <div className="briefing-outcome">
            <strong title={row.projectLabel}>{row.projectLabel}</strong>
            <span title={row.summary}>{row.summary}</span>
          </div>
          <span className="briefing-status"><i aria-hidden="true" />{labels[row.status]}</span>
        </li>)}
      </ul>}
      <div className="briefing-synthesis" data-attention={briefing.decisionCount > 0}>{briefing.synthesis}</div>
      <div className="briefing-protected"><strong>Attention Protected</strong><span aria-hidden="true">·</span>
        <span>{protectedCount} routine {protectedCount === 1 ? 'event' : 'events'} {closingAct ? 'shielded' : 'absorbed quietly'}</span>
      </div>
      {causalIssue && <div className="briefing-causal" data-status={causalIssue.status}>
        <span><strong>Causal Check</strong> · {causalCopy}
          {navigation === 'failed' && <span className="briefing-causal-error" role="alert">Could not expand the desk. Try again.</span>}
        </span>
        <button disabled={expanding} onClick={() => void inspectCausalStep(causalIssue.stepId)}>
          {expanding ? 'Opening…' : <>Inspect <span aria-hidden="true">→</span></>}
        </button>
      </div>}
      <footer>
        {closingAct && <span className="briefing-signature">More agents. Less attention.</span>}
        {decision ? <button className="briefing-review" disabled={expanding} onClick={() => complete(() => onReview(decision))}>
          Review {briefing.decisionCount} {briefing.decisionCount === 1 ? 'Decision' : 'Decisions'} <span aria-hidden="true">→</span>
        </button> : <button className="briefing-review" disabled={expanding} onClick={() => complete(onDismiss)}>Back to Ambient</button>}
      </footer>
    </div>
  </dialog>
}
