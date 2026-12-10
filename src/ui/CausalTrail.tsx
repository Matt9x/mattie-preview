import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { attentionKey, useDeskStore } from '../core/deskStore'
import { needsCausalReview } from '../core/governance/causalDeskState'
import type { ExecutionStep } from '../core/governance/causalEngine'
import type { AgentSlot } from '../core/types'
import './causalTrail.css'

function badge(step: ExecutionStep) {
  switch (step.status) {
    case 'valid': return 'Valid'
    case 'intent_invalidated': return step.invalidatedByContractVersion !== undefined
      ? 'Invalidated by v' + step.invalidatedByContractVersion : 'Invalidated'
    case 'context_stale': return 'Stale context'
    case 'rescoped': return 'Re-scoped'
    case 'rolled_back': return 'Rolled back'
  }
}

export default function CausalTrail({ slot, onReviewRollback }: {
  slot: AgentSlot
  onReviewRollback(approvalId: string): void
}) {
  const source = useDeskStore(state => state.dataSource)
  const steps = useDeskStore(state => state.causalDesk.steps)
  const inspectedStepId = useDeskStore(state => state.inspectedCausalStepId)
  const inspected = steps.find(step => step.stepId === inspectedStepId)
  const sessionKey = inspected?.sessionKey ?? attentionKey(slot, source)
  const trail = steps.filter(step => step.sessionKey === sessionKey).sort((a, b) =>
    Number(b.stepId === inspectedStepId) - Number(a.stepId === inspectedStepId) || b.createdAt - a.createdAt).slice(0, 3)
  const heading = useId()
  const [scopeStepId, setScopeStepId] = useState<string>()
  const [note, setNote] = useState('')
  const [pendingId, setPendingId] = useState<string>()
  const [feedback, setFeedback] = useState<{ stepId: string; message: string }>()
  const action = useRef<string>()
  const currentSession = useRef(sessionKey)
  currentSession.current = sessionKey
  useEffect(() => {
    currentSession.current = sessionKey
    return () => { currentSession.current = '' }
  }, [sessionKey])

  async function perform(step: ExecutionStep, kind: 'rescope' | 'rollback') {
    if (action.current || (kind === 'rescope' && !note.trim())) return
    action.current = step.stepId
    setPendingId(step.stepId)
    setFeedback(undefined)
    try {
      const state = useDeskStore.getState()
      if (kind === 'rollback') {
        const receipt = await state.requestCausalRollback(step.stepId)
        if (currentSession.current === sessionKey) onReviewRollback(receipt.approvalId)
      } else {
        await state.rescopeCausalStep(step.stepId, note.trim())
        if (currentSession.current === sessionKey) {
          setScopeStepId(undefined)
          setNote('')
        }
      }
    } catch (error) {
      if (currentSession.current === sessionKey) setFeedback({ stepId: step.stepId,
        message: error instanceof Error ? error.message : 'Could not update this causal step.' })
    } finally {
      action.current = undefined
      if (currentSession.current) setPendingId(undefined)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, step: ExecutionStep) {
    event.preventDefault()
    void perform(step, 'rescope')
  }

  if (!trail.length) return null
  return <section className="causal-trail" aria-labelledby={heading}>
    <h3 id={heading}>Causal Trail</h3>
    {inspected && sessionKey !== attentionKey(slot, source) && <p className="causal-step-reason">Archived session</p>}
    <ol className="causal-trail-list" aria-label="Recent execution steps">
      {trail.map(step => {
        const editing = scopeStepId === step.stepId
        const reason = step.status === 'rescoped' || step.status === 'rolled_back'
          ? step.resolutionNote : needsCausalReview(step) ? step.causalReason : undefined
        return <li key={step.stepId} className="causal-step" data-status={step.status}>
          <div className="causal-step-heading">
            <strong title={step.summary}>{step.summary}</strong>
            <span className="causal-step-badge">{badge(step)}</span>
          </div>
          {reason && <p className="causal-step-reason" title={reason}>{reason}</p>}
          {needsCausalReview(step) && (editing ?
            <form className="causal-step-form" onSubmit={event => submit(event, step)}>
              <label>Re-scope note<input value={note} maxLength={500} required autoFocus disabled={Boolean(pendingId)}
                onChange={event => setNote(event.target.value)}/></label>
              <div className="causal-step-actions">
                <button type="button" disabled={Boolean(pendingId)} onClick={() => setScopeStepId(undefined)}>Cancel</button>
                <button type="submit" disabled={!note.trim() || Boolean(pendingId)}>
                  {pendingId === step.stepId ? 'Saving…' : 'Save re-scope'}
                </button>
              </div>
            </form> : <div className="causal-step-actions">
              <button type="button" disabled={Boolean(pendingId)} aria-expanded={false} onClick={() => {
                setNote('')
                setFeedback(undefined)
                setScopeStepId(step.stepId)
              }}>Re-scope</button>
              <button type="button" disabled={Boolean(pendingId)} onClick={() => void perform(step, 'rollback')}>
                {pendingId === step.stepId ? 'Opening…' : 'Rollback'}
              </button>
            </div>)}
          {feedback?.stepId === step.stepId && <p className="causal-step-error" role="alert">{feedback.message}</p>}
        </li>
      })}
    </ol>
  </section>
}
