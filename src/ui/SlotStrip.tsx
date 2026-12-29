import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { selectEffectiveAttentionContract, useDeskStore } from '../core/deskStore'
import { canSurfaceApproval } from '../core/attention/attentionStatus'
import type { AgentSlot, AgentStatus, SlotIndex } from '../core/types'
import { AgentIcon } from './icons/AgentIcon'
import './providerReadouts.css'

const LogicalSessionsPopover = lazy(() => import('./LogicalSessionsPopover'))

export const statusNames: Record<AgentStatus, string> = {
  IDLE: 'Idle', THINKING: 'Thinking', CODING: 'Coding', TOOL_EXEC: 'Running tool',
  NEEDS_APPROVAL: 'Needs approval', COMPLETED: 'Completed',
}

export function slotStatusName(slot: AgentSlot) {
  return slot.verificationState === 'ready_unverified' ? 'Pending verification' :
    slot.veyra?.task.decision ? 'Veyra decision' : slot.readOnly ? slot.taskLabel : statusNames[slot.status]
}

export function slotNumber(index: number) {
  return String(index + 1).padStart(2, '0')
}

export function slotProvenance(slot: Pick<AgentSlot, 'sourceLabel' | 'provider' | 'name'>) {
  if (!slot.sourceLabel) return undefined
  return slot.name === slot.provider ? slot.sourceLabel : slot.sourceLabel + ' · ' + slot.name
}

interface SlotStripProps {
  inspect?: boolean
  variant?: 'bezel'
  showOverflow?: boolean
  onInspect?(slotIndex: SlotIndex): void
}

export default function SlotStrip({ inspect = false, variant, showOverflow = false, onInspect }: SlotStripProps) {
  const slots = useDeskStore(s => s.slots)
  const active = useDeskStore(s => s.activeSlotIndex)
  const focus = useDeskStore(s => s.focus)
  const now = useDeskStore(s => s.oledNow)
  const contract = useDeskStore(s => s.attentionContract)
  const dataSource = useDeskStore(s => s.dataSource)
  const briefingOpen = useDeskStore(s => s.briefingSince !== null)
  const effectiveContract = selectEffectiveAttentionContract({ attentionContract: contract, dataSource })
  const inspecting = !!onInspect || inspect
  return <div className="hud-slot-strip" data-variant={variant} role="group" aria-label={inspecting ? 'Inspect an agent slot' : 'Switch agent slot'}>
    {slots.map(slot => {
      const busy = slot.status !== 'IDLE' && slot.status !== 'COMPLETED'
      const provenance = slotProvenance(slot)
      const populated = !!provenance || slot.status !== 'IDLE'
      const source = slot.sourceLabel?.split(' · ', 1)[0]
      const sourceTag = source === 'Bridge' ? 'BR' : source === 'T3' ? 'T3' : source === 'Veyra' ? 'VY' : undefined
      const agent = busy && slot.provider !== slot.name ? slot.name + ' · ' + slot.provider : slot.name
      const label = (provenance ?? agent) + ' · ' + slotStatusName(slot) + (slot.readOnly && !slot.veyra?.task.decision ? ' · Read only' : '')
      return <button key={slot.slotIndex} className="hud-slot" data-status={slot.status} data-busy={busy} data-populated={populated}
        data-breakthrough={!briefingOpen && canSurfaceApproval(slot, focus, now, effectiveContract)}
        type="button" title={label} aria-pressed={slot.slotIndex === active}
        data-source={slot.source} data-source-label={slot.sourceLabel}
        data-verification={slot.verificationState}
        aria-label={(inspecting ? 'Inspect' : 'Switch to') + ' slot ' + (slot.slotIndex + 1) + ', ' + label}
        onClick={() => {
          const desk = useDeskStore.getState()
          if (onInspect) onInspect(slot.slotIndex)
          else {
            desk.setActiveSlot(slot.slotIndex)
            if (inspect) desk.setCameraFocus('terminal')
          }
        }}>
        <i aria-hidden="true" />
        {populated && <span className="hud-slot-mark" aria-hidden="true"><AgentIcon provider={slot.provider} size={11} variant="inline" /></span>}
        {slotNumber(slot.slotIndex)}
        {sourceTag && <span className="hud-slot-source" aria-hidden="true">{sourceTag}</span>}
      </button>
    })}
    {showOverflow && <SessionOverflow />}
  </div>
}

function SessionOverflow() {
  const count = useDeskStore(s => s.logicalSessions.length)
  const needsReview = useDeskStore(s => s.briefingSince === null && s.logicalSessions.some(session =>
    session.physicalSlotIndex === undefined && canSurfaceApproval(session, s.focus, s.oledNow, selectEffectiveAttentionContract(s))))
  const [open, setOpen] = useState(false)
  const id = useId()
  const wrapper = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const visible = count > 4

  useEffect(() => {
    if (!visible) setOpen(false)
  }, [visible])
  useEffect(() => {
    if (!open) return
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false)
    }
    window.addEventListener('pointerdown', dismiss)
    return () => window.removeEventListener('pointerdown', dismiss)
  }, [open])

  function close(returnFocus = true) {
    setOpen(false)
    if (returnFocus) trigger.current?.focus({ preventScroll: true })
  }

  if (!visible) return null
  return <div ref={wrapper} className="logical-session-overflow" onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }}>
    <button ref={trigger} type="button" className="logical-session-trigger" aria-haspopup="dialog"
      aria-label={'All Sessions · ' + (count - 4) + ' off desk' + (needsReview ? ' · needs review' : '')}
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(previous => !previous)}>
      {needsReview && <i aria-hidden="true" />}+{count - 4}
    </button>
    {open && <Suspense fallback={null}><LogicalSessionsPopover id={id} onClose={close} /></Suspense>}
  </div>
}
