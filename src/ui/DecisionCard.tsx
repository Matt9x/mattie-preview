import { useState, type FormEvent } from 'react'
import { useDeskStore } from '../core/deskStore'
import { useShowcasePresentation } from '../core/adapters/showcasePresentation'
import { evaluateDecisionCard, type DecisionCard as Card } from '../core/attention/decisionEngine'
import type { AgentSlot } from '../core/types'
import './decisionCard.css'

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const intentLabels = { aligned: 'Aligned', uncertain: 'Unverified', scope_conflict: 'Intent Conflict', high_risk: 'High Risk' } as const

export default function DecisionCard({ slot, offDesk = false, onBackToInspector }: {
  slot: AgentSlot; offDesk?: boolean; onBackToInspector?(): void
}) {
  const request = slot.pendingApproval
  if (!request || slot.source === 'veyra' || slot.readOnly) return null
  const card = request.decisionCard ?? evaluateDecisionCard(request, slot.intentContract ?? slot.intentScope, {
    slotIndex: slot.slotIndex, provider: slot.provider, source: slot.source ?? 'mock', projectLabel: slot.name,
    timestamp: request.requestedAt, expiresAt: request.expiresAt,
  })
  return <DecisionDetails key={request.id} card={card} approvalId={request.id} deskOnly={request.deskOnly === true}
    rollbackSlot={request.causalStepId ? slot.id : undefined}
    offDesk={offDesk} onBackToInspector={onBackToInspector} />
}

function DecisionDetails({ card, approvalId, deskOnly, offDesk, rollbackSlot, onBackToInspector }: {
  card: Card; approvalId: string; deskOnly: boolean; offDesk: boolean; rollbackSlot?: string; onBackToInspector?(): void
}) {
  const rollbackNeedsArming = useDeskStore(state => Boolean(rollbackSlot && state.slots[state.activeSlotIndex].pendingApproval?.id !== approvalId))
  const [inspecting, setInspecting] = useState(false)
  const [inspectedVersion, setInspectedVersion] = useState<number>()
  const [guidance, setGuidance] = useState<string | null>(null)
  const [adjusting, setAdjusting] = useState(false)
  const [adjustmentStatus, setAdjustmentStatus] = useState('')
  const [keyRequested, setKeyRequested] = useState(false)
  const uncertain = card.intentStatus === 'uncertain'
  const conflict = card.intentStatus === 'scope_conflict' || card.intentStatus === 'high_risk'
  const preferAdjust = conflict || uncertain || card.recommendedAction === 'adjust'
  const adjustStyle = preferAdjust && !uncertain ? 'decision-primary decision-recommended' : undefined
  const needsInspection = uncertain && inspectedVersion !== card.contractVersion
  const date = new Date(card.timestamp)
  const timestamp = Number.isFinite(date.getTime()) && card.timestamp > 0
    ? <time dateTime={date.toISOString()}>{clock.format(date)}</time>
    : <span>Now</span>

  async function requestAdjustment(note: string) {
    if (!note.trim() || adjusting) return
    setAdjustmentStatus('')
    setAdjusting(true)
    try {
      const result = await useDeskStore.getState().adjustApproval(approvalId, note.trim())
      setAdjustmentStatus(result?.message ?? (result?.status === 'dispatched' ? 'Guidance sent to the T3 thread.' : 'Adjustment requested.'))
    } catch (error) {
      setAdjustmentStatus(error instanceof Error ? error.message : 'Could not send the adjustment.')
    } finally {
      setAdjusting(false)
    }
  }

  function adjust(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (guidance) void requestAdjustment(guidance)
  }

  function openAdjustment() {
    if (card.source === 'mock' && useShowcasePresentation.getState().act === 'intervention') {
      window.dispatchEvent(new Event('mattie:animate-approve-key'))
      void requestAdjustment(card.recommendation)
      return
    }
    setAdjustmentStatus('')
    setGuidance(guidance === null ? card.recommendation : null)
  }

  function approve() {
    const desk = useDeskStore.getState()
    const physical = desk.slots.find(slot => slot.pendingApproval?.id === approvalId)
    if (deskOnly) {
      if (desk.armDeskApproval(approvalId)) setKeyRequested(true)
      return
    }
    if (physical) window.dispatchEvent(new Event('mattie:animate-approve-key'))
    desk.approve(approvalId)
  }

  return <section className="hud-panel hud-decision" aria-label="Decision required" data-intent={card.intentStatus}>
    <header className="decision-header">
      {onBackToInspector && <button type="button" className="decision-back" onClick={onBackToInspector}>← Inspector</button>}
      <div className="decision-meta">{timestamp}<i aria-hidden="true">·</i><span>{card.provider}</span><i aria-hidden="true">·</i><span>{card.projectLabel}</span></div>
      <span className="decision-tag"><i aria-hidden="true" />{rollbackSlot ? 'Tier-1 Approval' : 'Decision Required'}</span>
    </header>
    <div className="decision-body">
      <h2>{card.headline}</h2>
      <p className="decision-rationale">{card.rationale}</p>
      <dl className="decision-specs">
        <div><dt>Impact</dt><dd>{card.impact}</dd></div>
        <div><dt>State</dt><dd>{rollbackSlot ? 'Awaiting confirmation' : conflict || deskOnly ? 'Hold' : 'Needs Review'}</dd></div>
        <div><dt>Evidence</dt><dd>{card.evidence}</dd></div>
        <div><dt>Intent Check</dt><dd><span className="decision-intent">{intentLabels[card.intentStatus]}</span></dd></div>
      </dl>
      {card.contractVersion > 0 && <div className="decision-contract" aria-live="polite">
        <span className="decision-contract-version" aria-label={'Contract version ' + card.contractVersion}>v{card.contractVersion}</span>
        {card.reevaluatedFromVersion !== undefined && <span>Re-evaluated from v{card.reevaluatedFromVersion}</span>}
      </div>}
      {(conflict || uncertain) && card.intentReason !== card.rationale && <p className="decision-reason">{card.intentReason}</p>}
      <div className="decision-recommendation">
        <h3>Mattie Recommendation</h3>
        <p>{card.recommendation}</p>
      </div>
      {inspecting && <div id="decision-evidence" className="decision-evidence">
        {card.rawCommand && <code>{card.rawCommand}</code>}
        {card.diffPreview && <>
          <div>{card.diffPreview.path}</div>
          <pre tabIndex={0} aria-label="Proposed changes">{card.diffPreview.lines.join('\n')}</pre>
        </>}
        {!card.rawCommand && !card.diffPreview && <p>Upstream supplied no command or diff.</p>}
      </div>}
      {guidance !== null && <form className="decision-adjustment" onSubmit={adjust}>
        <label htmlFor="decision-guidance">Adjustment guidance</label>
        <input id="decision-guidance" value={guidance} maxLength={500} required autoFocus
          disabled={adjusting} onChange={event => setGuidance(event.target.value)} />
        <div>
          <button type="button" disabled={adjusting} onClick={() => setGuidance(null)}>Cancel</button>
          <button className={adjustStyle ?? 'decision-primary'} type="submit" disabled={!guidance.trim() || adjusting}>
            {adjusting ? 'Sending…' : 'Send Adjustment'}
          </button>
        </div>
        {adjustmentStatus && <span role="status">{adjustmentStatus}</span>}
      </form>}
    </div>
    <footer className="decision-actions">
      {rollbackSlot ? <button type="button" onClick={() => useDeskStore.getState().abort(rollbackSlot)}>Cancel Rollback</button>
        : <button type="button" className={adjustStyle} aria-expanded={guidance !== null} disabled={adjusting}
          onClick={openAdjustment}>Adjust</button>}
      {(!rollbackSlot || card.rawCommand || card.diffPreview) && <button type="button" className={uncertain ? 'decision-primary decision-recommended' : undefined}
        aria-expanded={inspecting} aria-controls={inspecting ? 'decision-evidence' : undefined}
        onClick={() => { setInspectedVersion(card.contractVersion); setInspecting(value => !value) }}>Inspect Evidence</button>}
      <button type="button" className={conflict ? 'decision-caution' : preferAdjust ? undefined : 'decision-primary'}
        disabled={needsInspection || (deskOnly && offDesk) || adjusting}
        title={deskOnly && offDesk ? 'Pin this session to a desk slot to use the Orange Key'
          : needsInspection ? 'Inspect the evidence before approving'
          : deskOnly ? 'Confirm on the physical orange key' : undefined} onClick={approve}>
        {rollbackSlot ? 'Press Orange Key' : preferAdjust ? 'Approve anyway' : deskOnly ? 'Press Orange Key' : 'Approve'}
      </button>
    </footer>
    {deskOnly && offDesk ? <p className="decision-key-cue">Pin this session to a desk slot to use the Orange Key.</p>
      : keyRequested ? <p className="decision-key-cue" role="status">Press the illuminated Approve key on the deck.</p>
      : rollbackNeedsArming && <p className="decision-key-cue">Select Press Orange Key to target this rollback.</p>}
  </section>
}
