import { useEffect, useRef } from 'react'
import { useDeskStore } from '../core/deskStore'
import { AgentIcon } from './icons/AgentIcon'
import { reviewDecision } from './reviewDecision'
import { slotNumber, slotStatusName } from './SlotStrip'
import './logicalSessionsPopover.css'

const sources = { bridge: 'BR', t3: 'T3', mock: 'DEMO', veyra: 'VY' } as const

export default function LogicalSessionsPopover({ id, onClose }: { id: string; onClose(returnFocus?: boolean): void }) {
  const sessions = useDeskStore(s => s.logicalSessions)
  const heading = useRef<HTMLHeadingElement>(null)
  const full = sessions.filter(session => session.pinnedSlotIndex !== undefined).length === 4
  const ordered = [...sessions].sort((left, right) => right.attentionScore - left.attentionScore || left.id.localeCompare(right.id))
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])

  return <section id={id} className="logical-session-popover hud-panel" role="dialog" aria-labelledby={id + '-heading'}>
    <header>
      <h2 id={id + '-heading'} tabIndex={-1} ref={heading}>All Sessions</h2>
      <button type="button" className="logical-session-close" aria-label="Close All Sessions" onClick={() => onClose()}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m3 3 6 6m0-6L3 9" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
      </button>
    </header>
    <ul aria-label="Sessions by attention score">
      {ordered.map(session => {
        const pinned = session.pinnedSlotIndex !== undefined
        const position = session.physicalSlotIndex
        const onDesk = position !== undefined
        const physical = onDesk ? 'Slot ' + slotNumber(position) : 'Off desk'
        const pinTitle = onDesk ? 'Keep locked on ' + physical : 'Bring onto the 3D desk and pin'
        const provenance = session.sourceLabel?.startsWith('Bridge') ? 'BR'
          : session.sourceLabel?.startsWith('T3') ? 'T3' : sources[session.source ?? 'mock']
        return <li key={session.id}>
          <div className="logical-session-icon"><AgentIcon title={session.provider} provider={session.provider} size={16} variant="inline" /></div>
          <div className="logical-session-info">
            <div className="logical-session-name"><strong title={session.name}>{session.name}</strong><span>{provenance}</span></div>
            <span className="logical-session-state">{slotStatusName(session)} · {physical}</span>
            <span className="logical-session-score" data-score={session.attentionScore} title={session.attentionReason}>
              <b aria-label={'Attention score ' + Math.round(session.attentionScore)}>{Math.round(session.attentionScore)}</b> {session.attentionReason}
            </span>
          </div>
          <div className="logical-session-actions">
            <button type="button" disabled={full && !pinned} title={pinned ? undefined : pinTitle} data-pinned={pinned}
              onClick={() => pinned ? useDeskStore.getState().unpinSession(session.id) : useDeskStore.getState().pinSession(session.id)}>
              {pinned ? 'Unpin' : onDesk ? 'Pin' : 'Pin to Desk'}
            </button>
            {session.status === 'NEEDS_APPROVAL' && session.pendingApproval && <button type="button" className="logical-session-review"
              onClick={() => { reviewDecision(session); onClose() }}>Review Decision</button>}
          </div>
        </li>
      })}
    </ul>
  </section>
}
