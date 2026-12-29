import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { selectEffectiveAttentionContract, useDeskStore } from '../core/deskStore'
import type { LogicalSession } from '../core/attention/attentionScheduler'
import type { AttentionContract } from '../core/attention/attentionContract'
import type { resolveCalmChoreography } from '../core/attention/calmChoreography'
import type { ConnectionStatus, InspectorMode, LightingPreset, SlotIndex } from '../core/types'
import { installVoiceShortcut, isDesktopRuntime, setNotificationsEnabled, toggleAlwaysOnTop, toggleCompactMode } from '../platform/desktop'
import type { DesktopSetting } from './ConnectionPopover'
import SlotStrip from './SlotStrip'
import RemoteViewport from './RemoteViewport'
import { useLivingDesk } from './useLivingDesk'
import type { VoiceCue, WeatherPreview } from './phase7Client'
import { formatFocusCountdown } from '../core/focusState'
import { breaksAttentionShield, shieldsAttention } from '../core/attention/attentionStatus'
import { reviewDecision, type ReviewDecisionTarget } from './reviewDecision'
import './hud.css'
const WorkbenchLauncher=lazy(()=>import('./WorkbenchLauncher'))
const TerminalInspector=lazy(()=>import('./TerminalInspector'))
const DecisionCard=lazy(()=>import('./DecisionCard'))
const VoicePill=lazy(()=>import('./VoicePill'))
const AssetSourceOptions=lazy(()=>import('./AssetSourceOptions'))
const FocusPopover=lazy(()=>import('./FocusPopover'))
const ConnectionPopover=lazy(()=>import('./ConnectionPopover'))
const ConnectSetupModal=lazy(()=>import('./ConnectSetupModal'))
const AttentionContractPopover=lazy(()=>import('./AttentionContractPopover'))

const postureLabels = { deep_work: 'Deep Work', co_pilot: 'Co-Pilot', away: 'Away' }

const connectionLabels: Record<ConnectionStatus, string> = {
  idle: 'Idle', connecting: 'Connecting', connected: 'Connected', reconnecting: 'Reconnecting', error: 'Error',
}

type IconName = 'sun' | 'dusk' | 'moon' | 'cube' | 'down' | 'check' | 'volume' | 'mute' | 'orbit' | 'pointer' | 'close' | 'arrow' | 'expand' | 'cloud' | 'rain' | 'mic' | 'live'

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const art: Record<IconName, ReactNode> = {
    sun: <><circle cx="12" cy="12" r="3.5" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
    dusk: <><path d="M2 15h20M4 19h16M6 15a6 6 0 0 1 12 0M12 3v3M3.8 7.5l2 2M20.2 7.5l-2 2" /></>,
    moon: <path d="M19.6 14.5a8.3 8.3 0 0 1-10-10A8.3 8.3 0 1 0 19.6 14.5Z" />,
    cloud: <path d="M6.5 17h11a3.5 3.5 0 0 0 .3-7A5.5 5.5 0 0 0 7.5 9a4 4 0 1 0-1 8Z" />,
    rain: <path d="M6.5 15h11a3.5 3.5 0 0 0 .3-7A5.5 5.5 0 0 0 7.5 7a4 4 0 1 0-1 8Zm2 3-1 2m5-2-1 2m5-2-1 2" />,
    mic: <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M6 11v1a6 6 0 0 0 12 0v-1M12 18v3m-3 0h6" /></>,
    live: <><circle cx="12" cy="12" r="7.5" /><path d="M12 7.5V12l2.5 1.5" /></>,
    cube: <><path d="m12 2.8 8.4 4.8v9L12 21.4l-8.4-4.8v-9L12 2.8Z" /><path d="m3.8 7.8 8.2 4.7 8.2-4.7M12 12.5v8.7" /></>,
    down: <path d="m7.5 10 4.5 4.5 4.5-4.5" />,
    check: <path d="m4.5 12.5 5 5 10-11" />,
    volume: <><path d="M4 9h4l5-4v14l-5-4H4Z" /><path d="M16 8.5a5.3 5.3 0 0 1 0 7m2.6-9.5a8.5 8.5 0 0 1 0 12" /></>,
    mute: <><path d="M3 9h4l5-4v14l-5-4H3Z" /><path d="m16 9 5 6m0-6-5 6" /></>,
    orbit: <><ellipse cx="12" cy="12" rx="10" ry="4.4" transform="rotate(-25 12 12)" /><path d="M12 5.5v13" /><circle cx="12" cy="12" r="1" /></>,
    pointer: <path d="M5 3.5 19 12l-6 1.5-2.7 6L5 3.5Z" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    expand: <path d="M4 10V4h6m10 10v6h-6M4 4l6 6m10 10-6-6" />,
    arrow: <><path d="M4 12h15m-5-5 5 5-5 5" /></>,
  }
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">{art[name]}</svg>
}

function Mark() {
  return <svg className="mattie-mark" viewBox="0 0 36 34" fill="currentColor" aria-hidden="true">
    <path d="M1 31V16l5-6v21zm7 0V8l5-6v29zm7-5V4l5 6v10zm7-2V10l5-6v26zm7 7V2l5 6v23z" />
  </svg>
}

const lights: { value: LightingPreset; label: string; full: string; icon: IconName }[] = [
  { value: 'morning', label: 'Morning', full: 'Morning Studio', icon: 'sun' },
  { value: 'afternoon', label: 'Afternoon', full: 'Afternoon', icon: 'dusk' },
  { value: 'night', label: 'Night', full: 'Night', icon: 'moon' },
  { value: 'live', label: 'Live', full: 'Live', icon: 'live' },
]
const weatherOptions: { value: 'auto' | WeatherPreview; label: string; full: string }[] = [
  { value: 'auto', label: 'Auto', full: 'Auto' },
  { value: 'clear', label: 'Clear', full: 'Clear' },
  { value: 'overcast', label: 'Overcast', full: 'Overcast' },
  { value: 'rain', label: 'Rain', full: 'Rain' },
]
const lightingView = (value: LightingPreset) => value === 'dusk' ? 'afternoon' : value === 'midnight' ? 'night' : value
const modes: { value: InspectorMode; label: string; full: string }[] = [
  { value: 'beauty', label: 'Beauty', full: 'Beauty' },
  { value: 'clay', label: 'Clay', full: 'Clay' },
  { value: 'wireframe', label: 'Wire', full: 'Wireframe' },
  { value: 'normals', label: 'Normals', full: 'Normals' },
]
function nextValue<T extends string>(options: { value: T }[], current: T): T {
  const index = options.findIndex(option => option.value === current)
  return options[(index + 1) % options.length].value
}

function Picker<T extends string>({ label, value, options, icon, open, onOpen, onChange, iconOnly = false, actual, withAssetSource = false }: {
  label: string; value: T; options: { value: T; label: string; full: string }[]
  icon: IconName; open: boolean; onOpen: (open: boolean) => void; onChange: (value: T) => void
  iconOnly?: boolean; actual?: string; withAssetSource?: boolean
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const current = options.find((option) => option.value === value)!
  useEffect(() => {
    if (open) list.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true })
  }, [open])
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      onOpen(false)
      trigger.current?.focus({ preventScroll: true })
      return
    }
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const index = event.key === 'ArrowDown' ? (i + 1) % buttons.length
      : event.key === 'ArrowUp' ? (i + buttons.length - 1) % buttons.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : -1
    if (index >= 0) {
      event.preventDefault()
      buttons[index]?.focus()
    }
  }
  return <div className="hud-picker" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onOpen(false)
  }}>
    <button ref={trigger} className={'hud-picker-button' + (iconOnly ? ' hud-picker-icon' : '')}
      aria-label={label + ', ' + current.full + (actual ? ' · ' + actual : '')} title={actual ? label + ' · ' + actual : undefined}
      aria-expanded={open} aria-haspopup="menu" aria-controls={open ? id : undefined}
      onClick={() => onOpen(!open)} onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); onOpen(true) }
      }}>
      <Icon name={icon} size={17} />{!iconOnly && <><span>{current.label}</span><Icon name="down" size={12} /></>}
    </button>
    {open && <div id={id} ref={list} className="hud-menu" role="menu" aria-label={label} onKeyDown={navigate}>
      <div className="hud-caption hud-menu-caption">{label}</div>
      {options.map((option) => <button key={option.value} role="menuitemradio" aria-checked={value === option.value}
        tabIndex={value === option.value ? 0 : -1} onClick={() => {
          onChange(option.value); onOpen(false); trigger.current?.focus({ preventScroll: true })
        }}>
        {option.full}{value === option.value && <Icon name="check" size={14} />}
      </button>)}
      {withAssetSource && <Suspense fallback={null}>
        <AssetSourceOptions close={() => { onOpen(false); trigger.current?.focus({ preventScroll: true }) }} />
      </Suspense>}
    </div>}
  </div>
}

const shortcuts = [
  ['Space', 'Start / stop showcase'], ['1–4', 'Select agent slot'], ['L', 'Cycle lighting'],
  ['I', 'Cycle material view'], ['M', 'Mute / unmute'], ['Ctrl / ⌘ K', 'Open inbox and workbench'], ['?', 'Show info'], ['Esc', 'Return to overview'],
  ['Ctrl / ⌘ J', 'Open Comms'],
  ['Ctrl / ⌘ I', 'Open Fleet'],
  ['Alt+Space', 'Toggle voice'],
]

function InfoCard({ onClose }: { onClose: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  return <section id="showcase-info" className="hud-info-card hud-panel" role="dialog" aria-labelledby="info-title">
    <header><h2 id="info-title" tabIndex={-1} ref={heading}>About Mattie</h2>
      <button className="hud-icon-button" aria-label="Close info" onClick={onClose}><Icon name="close" size={14} /></button>
    </header>
    <p>Mattie schedules agent sessions into four slots on one 3D desk with a shared briefing and physical controls.</p>
    <h3 className="hud-caption">Architecture</h3>
    <p>The browser and Tauri desktop app share a renderer. Showcase, Local Bridge, and T3 Serve supply sessions to the same scheduler.</p>
    <h3 className="hud-caption">Keyboard shortcuts</h3>
    <dl>{(isDesktopRuntime() ? [...shortcuts, ['W', 'Compact Corner Mode'], ['T', 'Always on Top']] : shortcuts).map(([key, description]) => <div key={key}><dt><kbd>{key}</kbd></dt><dd>{description}</dd></div>)}</dl>
    <a href="https://github.com/Matt9x/mattie-preview" target="_blank" rel="noreferrer">GitHub repository <Icon name="arrow" size={14} /></a>
  </section>
}

function FocusKey({ open, onClick, button }: { open: boolean; onClick(): void; button: RefObject<HTMLButtonElement> }) {
  const phase = useDeskStore(state => state.focus.phase)
  const remaining = useDeskStore(state => state.focus.remainingSec)
  return <button ref={button} className="hud-icon-button hud-focus" type="button" aria-label="Focus"
    title="Focus" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? 'focus-panel' : undefined}
    data-phase={phase} onClick={onClick}>
    <Icon name="live" size={17} />
    {phase !== 'idle' && <span>{formatFocusCountdown(remaining)}</span>}
  </button>
}

export default function OverlayHUD({ terminalFramed, contract, choreography, overviewDecision, visibleDecisions,
  workbenchOpen, onWorkbenchOpenChange }: {
  terminalFramed: boolean; contract: AttentionContract; choreography: ReturnType<typeof resolveCalmChoreography>
  overviewDecision?: LogicalSession; visibleDecisions: LogicalSession[]
  workbenchOpen: boolean; onWorkbenchOpenChange(open: boolean): void
}) {
  const activeSlot = useDeskStore(s => s.slots[s.activeSlotIndex])
  const navigating = useDeskStore(s => s.remoteView?.state === 'active')
  const restricted = navigating && (activeSlot.source === 't3' ||
    (activeSlot.source === 'bridge' && !activeSlot.projectionRef))
  const sessions = useDeskStore(s => s.logicalSessions)
  const [closeupApprovalId, setCloseupApprovalId] = useState<string>()
  const focus = useDeskStore((s) => s.cameraFocus)
  const briefingOpen = useDeskStore(s => s.briefingSince !== null)
  const lighting = useDeskStore((s) => lightingView(s.lightingPreset))
  const weather = useDeskStore(s => s.weather)
  const weatherOverride = useDeskStore(s => s.weatherOverride)
  const voiceActive = useDeskStore(s => s.voiceState !== 'idle')
  const focusDial = useDeskStore(s => s.focusDial && (s.focus.phase === 'idle' || s.focus.phase === 'paused'))
  const dark = useDeskStore((s) => s.sunElevation < .24)
  const inspector = useDeskStore((s) => s.inspectorMode)
  const muted = useDeskStore((s) => s.audioMuted)
  const source = useDeskStore(s => s.dataSource)
  const status = useDeskStore(s => s.connectionStatus)
  const compact = useDeskStore(s => s.compactMode) && isDesktopRuntime()
  const demo = useDeskStore((s) => s.demoRunning)
  const { setActiveSlot, setCameraFocus, toggleDemo, setLightingPreset, setInspectorMode, toggleAudio, setWeatherOverride } = useDeskStore.getState()
  const { voice, sandbox, transport } = useLivingDesk()
  const [toggleToken, setToggleToken] = useState(0)
  const [cue, setCue] = useState<VoiceCue>()
  const [voiceHost, setVoiceHost] = useState<HTMLDivElement | null>(null)
  const [menu, setMenu] = useState<'lighting' | 'weather' | 'inspector' | 'info' | 'connection' | 'focus' | 'attention' | null>(null)
  const [setupOpen, setSetupOpen] = useState(false)
  const [desktopBusy, setDesktopBusy] = useState(false)
  const [desktopError, setDesktopError] = useState('')
  const pendingWindowActions = useRef(0)
  const connection = useRef<HTMLDivElement>(null)
  const connectionButton = useRef<HTMLButtonElement>(null)
  const attention = useRef<HTMLDivElement>(null)
  const attentionButton = useRef<HTMLButtonElement>(null)
  const bottomControls = useRef<HTMLDivElement>(null)
  const info = useRef<HTMLDivElement>(null)
  const infoButton = useRef<HTMLButtonElement>(null)
  const focusButton = useRef<HTMLButtonElement>(null)
  const activeApproval = activeSlot.status === 'NEEDS_APPROVAL' ? activeSlot.pendingApproval : undefined
  const closeup = focus === 'terminal'
  const closeupDecision = closeupApprovalId === undefined ? undefined : closeupApprovalId === activeApproval?.id ? activeSlot :
    sessions.find(session => session.pendingApproval?.causalStepId && (session.pendingApproval.id === closeupApprovalId ||
      session.upstreamApprovalId === closeupApprovalId))
  const shownCloseupDecision = briefingOpen ? undefined : closeupDecision
  const closeupView = shownCloseupDecision ? 'decision' : 'inspector'
  const displayedApproval = compact || briefingOpen || workbenchOpen ? undefined : closeup
    ? (terminalFramed ? shownCloseupDecision?.pendingApproval : undefined) : overviewDecision?.pendingApproval
  const reviewingRollbackId = displayedApproval?.causalStepId ? displayedApproval.id : undefined
  const otherDecisions = visibleDecisions.filter(session => session.id !== (closeup ? activeSlot.id : overviewDecision?.id))
  const nextDecision = otherDecisions[0]

  useEffect(() => {
    if (!closeup || !closeupDecision) setCloseupApprovalId(undefined)
  }, [closeup, closeupDecision])

  useLayoutEffect(() => {
    if (!reviewingRollbackId) return
    useDeskStore.setState({ reviewingRollbackApprovalId: reviewingRollbackId })
    return () => {
      if (useDeskStore.getState().reviewingRollbackApprovalId === reviewingRollbackId) {
        useDeskStore.setState({ reviewingRollbackApprovalId: undefined })
      }
    }
  }, [reviewingRollbackId])

  useEffect(() => {
    function review(event: Event) {
      const target = (event as CustomEvent<ReviewDecisionTarget>).detail
      if (!target) return
      const state = useDeskStore.getState()
      const slot = 'sessionId' in target ? state.logicalSessions.find(session =>
        session.id === target.sessionId && session.pendingApproval?.id === target.approvalId) : state.slots[target.slotIndex]
      if (!slot || slot.status !== 'NEEDS_APPROVAL' || !slot.pendingApproval) return
      const position = state.slots.find(occupant => occupant.id === slot.id)?.slotIndex
      if (position !== undefined) state.setActiveSlot(position)
      useDeskStore.setState({ reviewedDecision: { approvalId: slot.pendingApproval.id, activeSessionId: position === undefined
        ? state.slots[state.activeSlotIndex].id : slot.id } })
      state.setCameraFocus('overview')
    }
    window.addEventListener('mattie:review-decision', review)
    return () => window.removeEventListener('mattie:review-decision', review)
  }, [])
  const selectMenu = (name: 'lighting' | 'weather' | 'inspector', open: boolean) => setMenu((previous) => open ? name : previous === name ? null : previous)
  const toggleVoice = useCallback(() => {
    setMenu(null)
    setToggleToken(token => token + 1)
  }, [])
  const handleVoiceCue = useCallback((next: VoiceCue) => {
    const state = useDeskStore.getState()
    const { focus, logicalSessions } = state
    const contract = selectEffectiveAttentionContract(state)
    const urgentGate = next.category === 'approval' && next.urgent &&
      logicalSessions.some(session => breaksAttentionShield(session, focus, Date.now(), contract))
    if (urgentGate || !shieldsAttention(focus, contract)) setCue(next)
  }, [])
  const closeFocus = useCallback(() => {
    setMenu(null)
    focusButton.current?.focus({ preventScroll: true })
  }, [])
  const openVoiceMessage = useCallback((messageId?: string, roomId?: string) => {
    setCameraFocus('overview')
    window.dispatchEvent(new CustomEvent('mattie:open-voice-message', { detail: { messageId, roomId } }))
  }, [setCameraFocus])
  useEffect(() => installVoiceShortcut(toggleVoice, voice.hotkey, voice.enabled), [toggleVoice, voice.hotkey, voice.enabled])
  useEffect(() => { if (sandbox) setCue(undefined) }, [sandbox])
  const closeConnection = useCallback(() => {
    setMenu(null)
    connectionButton.current?.focus({ preventScroll: true })
  }, [])
  const closeAttention = useCallback(() => {
    setMenu(null)
    attentionButton.current?.focus({ preventScroll: true })
  }, [])
  const toggleDesktop = useCallback(async (key: DesktopSetting) => {
    if (!isDesktopRuntime()) return
    pendingWindowActions.current += 1
    setDesktopBusy(true)
    setDesktopError('')
    try {
      if (key === 'compactMode') await toggleCompactMode()
      else if (key === 'alwaysOnTop') await toggleAlwaysOnTop()
      else await setNotificationsEnabled(!useDeskStore.getState().notificationsEnabled)
    } catch (error) {
      setDesktopError(error instanceof Error ? error.message : 'Could not change the desktop setting.')
    } finally {
      pendingWindowActions.current -= 1
      setDesktopBusy(pendingWindowActions.current > 0)
    }
  }, [])
  useEffect(() => {
    if (compact) setMenu(null)
  }, [compact])
  useEffect(() => setMenu(null), [demo])
  const closeInfo = useCallback(() => {
    setMenu(null)
    infoButton.current?.focus({ preventScroll: true })
  }, [])
  const toggleInfo = useCallback(() => {
    if (menu === 'info') closeInfo()
    else {
      setCameraFocus('overview')
      setMenu('info')
    }
  }, [closeInfo, menu, setCameraFocus])
  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      if (!(event.target instanceof Node)) return
      const owner = menu === 'connection' ? connection.current : menu === 'attention' ? attention.current :
        menu === 'info' ? info.current : bottomControls.current
      if (!owner?.contains(event.target)) setMenu(null)
    }
    function onKeyDown(event: globalThis.KeyboardEvent) {
      const target = event.target
      if (useDeskStore.getState().peripheralMode || document.querySelector('dialog.workbench[open], dialog.return-briefing[open], dialog.connect-setup[open]')) return
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
        (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]')))) return
      const key = event.key.toLowerCase()
      if ((key === 'w' || key === 't') && isDesktopRuntime()) {
        event.preventDefault()
        if (!event.repeat) void toggleDesktop(key === 'w' ? 'compactMode' : 'alwaysOnTop')
        return
      }
      if (![' ', '1', '2', '3', '4', 'l', 'i', 'm', 'escape', '?'].includes(key)) return
      if (key === ' ' && (useDeskStore.getState().dataSource !== 'mock' ||
        (target instanceof HTMLElement && target.closest('button, a, [role="dialog"]')))) return
      event.preventDefault()
      if (event.repeat) return
      const desk = useDeskStore.getState()
      switch (key) {
        case ' ': desk.toggleDemo(); break
        case 'l': desk.setLightingPreset(nextValue(lights, lightingView(desk.lightingPreset))); break
        case 'i': desk.setInspectorMode(nextValue(modes, desk.inspectorMode)); break
        case 'm': desk.toggleAudio(); break
        case '?': if (!compact) toggleInfo(); break
        case 'escape':
          useDeskStore.setState({ reviewedDecision: null })
          if (menu === 'info') closeInfo()
          else if (menu === 'connection') closeConnection()
          else if (menu === 'focus') closeFocus()
          else if (menu === 'attention') closeAttention()
          else setMenu(null)
          desk.setCameraFocus('overview')
          break
        default: desk.setActiveSlot((Number(key) - 1) as SlotIndex)
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('pointerdown', onPointerDown); window.removeEventListener('keydown', onKeyDown) }
  }, [menu, closeInfo, toggleInfo, compact, toggleDesktop, closeConnection, closeFocus, closeAttention])

  const desktopAlert = desktopError && <div className="desktop-error hud-panel" role="alert">{desktopError}
    <button onClick={() => setDesktopError('')} aria-label="Dismiss desktop setting error"><Icon name="close" size={14} /></button>
  </div>
  const voicePill = (toggleToken > 0 || cue) && <Suspense fallback={null}>
    <VoicePill enabled={voice.enabled} hotkey={voice.hotkey} sandbox={sandbox} transport={transport} toggleToken={toggleToken}
      sttMode={voice.sttMode} ttsMode={voice.ttsMode} ttsVoice={voice.ttsVoice} cue={cue} onOpenComms={openVoiceMessage} portalHost={voiceHost}/>
  </Suspense>
  if (compact) return <div className="mattie-hud" data-dark={dark}>
    <Suspense fallback={null}><WorkbenchLauncher compact onVoiceHost={setVoiceHost} onVoiceCue={handleVoiceCue}
      onOpenChange={onWorkbenchOpenChange} /></Suspense>
    <button className="hud-expand" title="Expand window (W)" aria-label="Expand window" disabled={desktopBusy}
      onClick={() => void toggleDesktop('compactMode')}><Icon name="expand" size={15} /></button>
    {desktopAlert}
    {voicePill}
  </div>

  const modeName = source === 'mock' ? 'Showcase' : 'Live Desk'
  return <div className="mattie-hud" data-dark={dark} data-focus={focus}>
    <RemoteViewport />
    <header className="hud-top">
      <div className="hud-brand">
        <div className="hud-brand-line"><Mark /><h1>MATTIE</h1>
          <div className="connection-wrap" ref={connection}>
            <button className="hud-subtitle" ref={connectionButton} aria-haspopup="dialog" aria-expanded={menu === 'connection'}
              aria-controls={menu === 'connection' ? 'connection-panel' : undefined} title="Connection and mode"
              onClick={() => {
                if (menu === 'connection') closeConnection()
                else { setCameraFocus('overview'); setMenu('connection') }
              }}>
              {modeName}
              <Icon name="down" size={10} />
            </button>
            {menu === 'connection' && <Suspense fallback={null}>
              <ConnectionPopover onClose={closeConnection} onSetup={() => { setMenu(null); setSetupOpen(true) }}
                onDesktopToggle={toggleDesktop} desktopBusy={desktopBusy}
                statusLabel={connectionLabels[status]} />
            </Suspense>}
          </div>
        </div>
        <div className="hud-whisper-wrap" ref={attention}>
          <button type="button" className="hud-whisper" ref={attentionButton} data-tone={choreography.whisperTone}
            aria-haspopup="dialog" aria-expanded={menu === 'attention'} aria-controls={menu === 'attention' ? 'attention-contract-panel' : undefined}
            title="Attention contract" onClick={() => menu === 'attention' ? closeAttention() : setMenu('attention')}>
            <span className="whisper-posture"><i aria-hidden="true" />{postureLabels[contract.posture]}</span>
            <span aria-hidden="true">·</span><span className="whisper-headline">{choreography.whisperHeadline}</span>
            {choreography.whisperStats && <><span aria-hidden="true">·</span><span className="whisper-stats">{choreography.whisperStats}</span></>}
          </button>
          {contract.focusNote && <div className="whisper-note" title={contract.focusNote}>{contract.focusNote}</div>}
          {menu === 'attention' && <Suspense fallback={null}><AttentionContractPopover labels={postureLabels} onClose={closeAttention} /></Suspense>}
        </div>
      </div>
      <div className="hud-top-actions">
        <Suspense fallback={null}><WorkbenchLauncher onVoiceHost={setVoiceHost} onVoiceCue={handleVoiceCue}
          onOpenChange={onWorkbenchOpenChange} /></Suspense>
        {focus !== 'terminal' && <div className="hud-slots">
          <span className="hud-caption">Agent slots</span><SlotStrip inspect showOverflow />
        </div>}
        <div className="hud-info-wrap" ref={info}>
          <button className="hud-info-trigger" ref={infoButton} aria-label="Info and keyboard shortcuts"
            title="Info (?)" aria-expanded={menu === 'info'} aria-controls={menu === 'info' ? 'showcase-info' : undefined} onClick={toggleInfo}>?</button>
          {menu === 'info' && <InfoCard onClose={closeInfo} />}
        </div>
      </div>
    </header>
    {setupOpen && <Suspense fallback={null}><ConnectSetupModal onClose={() => {
      setSetupOpen(false)
      requestAnimationFrame(() => connectionButton.current?.focus({ preventScroll: true }))
    }} /></Suspense>}
    {desktopAlert}
    {voicePill}
    {closeup && terminalFramed && !workbenchOpen && <div className="hud-terminal-panel" data-view={closeupView}>
      <Suspense fallback={null}>
        {shownCloseupDecision
          ? <DecisionCard slot={shownCloseupDecision} offDesk={!sessions.some(session => session.id === shownCloseupDecision.id &&
              session.physicalSlotIndex !== undefined)} onBackToInspector={() => setCloseupApprovalId(undefined)} />
          : restricted ? <section className="hud-terminal hud-panel" aria-label="Restricted session">
              <p className="terminal-content">Session details are restricted during remote navigation.</p>
            </section>
          : <TerminalInspector onReviewDecision={setCloseupApprovalId} />}
      </Suspense>
    </div>}
    {!closeup && !briefingOpen && !workbenchOpen && overviewDecision && <Suspense fallback={null}>
      <DecisionCard slot={overviewDecision} offDesk={overviewDecision !== activeSlot && !sessions.some(session =>
        session.id === overviewDecision.id && session.physicalSlotIndex !== undefined)} />
    </Suspense>}
    <div className="hud-bottom">
      {!briefingOpen && nextDecision &&
        <button className="hud-decision-alert hud-panel" onClick={() => reviewDecision(nextDecision)}>
          <i className="hud-dot" />
          {nextDecision.physicalSlotIndex === undefined ? <span>Review {nextDecision.name} Decision</span>
            : <span>Review Slot {String(nextDecision.physicalSlotIndex + 1).padStart(2, '0')} Decision</span>}
          {otherDecisions.length > 1 && <span className="hud-decisions-additional">+{otherDecisions.length - 1}</span>}
          <Icon name="arrow" size={13} />
        </button>}
      <div className="hud-bottom-controls" ref={bottomControls}>
        <div className="hud-dock" role="group" aria-label="Console controls">
          {source === 'mock' && <>
            <button className="hud-run" aria-pressed={demo} onClick={toggleDemo}><i className="hud-dot" />{demo ? 'Stop Demo' : 'Run Demo'}</button>
            <span className="hud-divider" />
          </>}
          <Picker label="Lighting" value={lighting} options={lights} icon={lights.find((l) => l.value === lighting)!.icon}
            open={menu === 'lighting'} onOpen={(open) => selectMenu('lighting', open)} onChange={setLightingPreset} />
          <Picker label="Weather" value={weatherOverride ?? 'auto'} options={weatherOptions}
            icon={weather === 'rain' ? 'rain' : weather === 'clear' ? 'sun' : 'cloud'}
            actual={weatherOptions.find(option => option.value === weather)?.label ?? 'Partly cloudy'} iconOnly
            open={menu === 'weather'} onOpen={(open) => selectMenu('weather', open)}
            onChange={value => setWeatherOverride(value === 'auto' ? null : value)} />
          <span className="hud-divider" />
          <Picker label="Inspector" value={inspector} options={modes} icon="cube" withAssetSource
            open={menu === 'inspector'} onOpen={(open) => selectMenu('inspector', open)} onChange={setInspectorMode} />
          <span className="hud-divider" />
          <button className="hud-audio hud-icon-button" aria-label={muted ? 'Unmute audio' : 'Mute audio'}
            title={muted ? 'Unmute audio' : 'Mute audio'} aria-pressed={!muted} onClick={toggleAudio}><Icon name={muted ? 'mute' : 'volume'} size={18} /></button>
          <button className="hud-icon-button hud-mic" type="button" disabled={!voice.enabled} aria-label="Voice"
            aria-keyshortcuts={voice.hotkey} title={'Voice · ' + voice.hotkey} aria-pressed={voiceActive}
            onClick={toggleVoice}><Icon name="mic" size={18} /></button>
          <FocusKey button={focusButton} open={menu === 'focus'} onClick={() => menu === 'focus' ? closeFocus() : setMenu('focus')} />
        </div>
        {menu === 'focus' && <Suspense fallback={null}><FocusPopover onClose={closeFocus} /></Suspense>}
      </div>
      {focus === 'overview' ? <div className="hud-hints">
        <span><Icon name="orbit" size={14} />Drag to orbit</span><i /><span><Icon name="pointer" size={13} />Click terminal to inspect</span>
      </div> : focus === 'deck' && <div className="hud-hints hud-focused-hints">
        <span className="hud-knob-help">{focusDial ? 'Drag knob to set Focus length' : 'Drag knob for light · Double-click for next slot'}</span>
        <button onClick={() => setCameraFocus('overview')}><kbd>esc</kbd> Return to overview</button>
      </div>}
    </div>
  </div>
}
