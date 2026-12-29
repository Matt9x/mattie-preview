import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { selectEffectiveAttentionContract, shieldsAttention, useDeskStore } from '../core/deskStore'
import { useShowcasePresentation } from '../core/adapters/showcasePresentation'
import { briefingUnreadCount, reunionBadgeTone } from '../core/attention/returnBriefing'
import type { AgentSlot } from '../core/types'
import { reviewDecision } from './reviewDecision'
import type { VoiceCue } from './phase7Client'
import './workbenchLauncher.css'
const Session = lazy(() => import('./WorkbenchSession'))
const ReturnBriefingModal = lazy(() => import('./ReturnBriefingModal'))

export default function WorkbenchLauncher({ compact = false, onVoiceHost, onVoiceCue, onOpenChange }: {
  compact?: boolean; onVoiceHost?(value: HTMLDivElement | null): void; onVoiceCue?(cue: VoiceCue): void
  onOpenChange?(open: boolean): void
}) {
  const [open, setOpen] = useState(() => new URLSearchParams(location.search).get('view') === 'fleet')
  const [tab,setTab] = useState(open ? 5 : 0)
  const inbox = useRef<HTMLButtonElement>(null)
  const comms = useRef<HTMLButtonElement>(null)
  const fleet = useRef<HTMLButtonElement>(null)
  const briefing = useRef<HTMLButtonElement>(null)
  const briefingSince = useDeskStore(s => s.briefingSince)
  const peripheralMode = useDeskStore(s => s.peripheralMode)
  const briefingUnread = useDeskStore(s => briefingUnreadCount(s.attentionLedger, s.logicalSessions,
    shieldsAttention(s.focus, selectEffectiveAttentionContract(s))))
  const decisionCount = useDeskStore(s => s.logicalSessions.reduce((count, session) =>
    count + Number(session.status === 'NEEDS_APPROVAL' && Boolean(session.pendingApproval)), 0))
  const briefingBadge = reunionBadgeTone(briefingUnread, decisionCount, briefingSince !== null)
  const trigger = useRef(0)
  const bridgeUrl = useDeskStore(s => s.bridgeUrl)
  const bridgeEnabled = useDeskStore(s => s.dataSource !== 'mock' && s.activeSources.bridge)
  const [attention,setAttention] = useState(0)
  const [commsUnread,setCommsUnread] = useState(0)
  const [sandboxUnread,setSandboxUnread] = useState(0)
  const [commsTarget,setCommsTarget] = useState<{roomId?:string;messageId?:string}>()
  const dirty=useRef(false)
  const enabled = bridgeEnabled || open
  const dismissBriefing = () => {
    const desk = useDeskStore.getState()
    desk.closeBriefing()
    if (desk.demoRunning && desk.dataSource === 'mock' && useShowcasePresentation.getState().act === 'reunion') desk.toggleDemo()
    requestAnimationFrame(() => briefing.current?.focus({ preventScroll: true }))
  }
  const reviewBriefingDecision = (session: AgentSlot) => {
    const desk = useDeskStore.getState()
    desk.closeBriefing()
    reviewDecision(session)
  }
  const close = useCallback(() => {
    if (dirty.current && !window.confirm('Discard unsaved changes?')) return false
    dirty.current=false
    setOpen(false)
    onOpenChange?.(false)
    setCommsTarget(undefined)
    requestAnimationFrame(() => (trigger.current===5 && fleet.current?.offsetWidth ? fleet : trigger.current===4?comms:inbox).current?.focus({preventScroll:true}))
    return true
  }, [onOpenChange])
  const selectTab=useCallback((next:number)=>{
    if(next!==tab && dirty.current && !window.confirm('Discard unsaved changes?'))return false
    if(next!==tab)dirty.current=false
    setTab(next)
    return true
  },[tab])
  const show=useCallback((next:number)=>{
    if(!selectTab(next))return false
    trigger.current=next
    setOpen(true)
    onOpenChange?.(true)
    return true
  },[onOpenChange,selectTab])
  useEffect(() => () => onOpenChange?.(false), [onOpenChange])
  useEffect(()=>{
    function openVoiceMessage(event: Event) {
      if (show(4)) setCommsTarget((event as CustomEvent<{roomId?:string;messageId?:string}>).detail)
    }
    window.addEventListener('mattie:open-voice-message',openVoiceMessage)
    return ()=>window.removeEventListener('mattie:open-voice-message',openVoiceMessage)
  },[show])
  useEffect(()=>{
    const update=(event:Event)=>{
      const value=(event as CustomEvent<unknown>).detail
      if(typeof value==='number' && Number.isSafeInteger(value) && value>=0)setSandboxUnread(value)
    }
    window.addEventListener('mattie:comms-unread',update)
    return ()=>window.removeEventListener('mattie:comms-unread',update)
  },[])
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      const desk = useDeskStore.getState()
      if (desk.peripheralMode || desk.briefingSince !== null) return
      const key=event.key.toLowerCase()
      if (event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) ||
          (key!=='k' && key!=='j' && key!=='i')) return
      if (document.querySelector('dialog[open]:not(.workbench)')) return
      event.preventDefault(); event.stopImmediatePropagation()
      if (!event.repeat) {
        const next=key==='i'?5:key==='j'?4:0
        if(open && (next===tab || next===0 && tab<4))close()
        else show(next)
      }
    }
    window.addEventListener('keydown',shortcut,true)
    return () => window.removeEventListener('keydown',shortcut,true)
  }, [open,tab,close,show])
  const unread=bridgeEnabled?commsUnread:sandboxUnread
  return <>
    <button ref={inbox} className={'workbench-trigger'+(compact?' compact':'')} type="button" aria-haspopup="dialog"
      aria-label={'Open Inbox and workbench'+(attention?' · '+attention+' pending or active':'')} aria-expanded={open && tab<4}
      title="Inbox · Ctrl / ⌘ K" onClick={() => show(0)}>
      <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="M3 12l2.5-7h9L17 12v3.5H3z"/><path d="M3.5 11.5h4l1 2h3l1-2h4"/></svg>
      <span>Inbox</span>{attention>0 && <b className="wb-attention">{attention}</b>}
    </button>
    <button ref={comms} className={'workbench-trigger'+(compact?' compact comms-trigger':' comms-trigger')} type="button"
      aria-haspopup="dialog" aria-label={unread?'Open Comms · '+unread+' unread':'Open Comms'} aria-expanded={open && tab===4}
      title="Comms · Ctrl / ⌘ J" onClick={()=>show(4)}>
      <span>Comms</span>{unread>0 && <span className="wb-attention" aria-hidden="true"/>}
    </button>
    {!compact && <button ref={fleet} className="workbench-trigger fleet-trigger" type="button"
      aria-haspopup="dialog" aria-label="Open Fleet" aria-expanded={open && tab===5} aria-keyshortcuts="Control+i Meta+i"
      title="Fleet · Ctrl / ⌘ I" onClick={()=>show(5)}>Fleet</button>}
    <button ref={briefing} className={'workbench-trigger briefing-trigger'+(compact?' compact':'')} type="button"
      aria-label="Reunion" aria-describedby={briefingBadge ? 'briefing-unread' : undefined}
      aria-haspopup="dialog" aria-expanded={briefingSince !== null} onClick={() => useDeskStore.getState().openBriefing()}>
      <span>Reunion</span>{briefingBadge && <b id="briefing-unread" className="wb-attention" data-tone={briefingBadge}
        aria-label={briefingUnread + ' unread'}>{briefingUnread}</b>}
    </button>
    {briefingSince !== null && !peripheralMode && <Suspense fallback={null}>
      <ReturnBriefingModal since={briefingSince} compact={compact} onDismiss={dismissBriefing} onReview={reviewBriefingDecision} />
    </Suspense>}
    {enabled && <Suspense fallback={open && <span className="workbench-loading" role="status">Opening workbench…</span>}>
      <Session endpoint={bridgeUrl} bridgeEnabled={bridgeEnabled} open={open} close={close} onAttention={setAttention} onCommsUnread={setCommsUnread}
        dirty={dirty} tab={tab} selectTab={selectTab} commsTarget={commsTarget} onVoiceHost={onVoiceHost}
        onVoiceCue={onVoiceCue}/>
    </Suspense>}
  </>
}
