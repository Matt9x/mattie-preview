import { Component, lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { useShallow } from 'zustand/react/shallow'
import { mountDataSource } from './core/adapters/registry'
import { useShowcasePresentation } from './core/adapters/showcasePresentation'
import { endRemoteView, selectEffectiveAttentionContract, selectOverviewDecision, selectVisibleDecisions, takeLocalControl, useDeskStore } from './core/deskStore'
import { resolveCalmChoreography } from './core/attention/calmChoreography'
import { getDesktopRuntimeStatus, installDesktopIntegration, isDesktopRuntime } from './platform/desktop'
import { installAudio } from './audio/synthAudio'
import OverlayHUD from './ui/OverlayHUD'
import './base.css'

const DeskScene = lazy(() => import('./scene/DeskScene'))
const ChaosPreludeOverlay = lazy(() => import('./ui/ChaosPreludeOverlay'))
const PeripheralPreview = lazy(() => import('./peripheral/PeripheralPreview'))

function wakePeripheralPreview() {
  useDeskStore.getState().setPeripheralMode(false)
  requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.hud-whisper')?.focus({ preventScroll: true }))
}

class RendererBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }

  render() {
    if (this.state.failed) {
      return <main className="renderer-message" role="alert">
        <h1>Mattie needs a 3D display</h1>
        <p>Enable hardware acceleration in a browser with WebGL 2 support, then reload the desk.</p>
        <button onClick={() => window.location.reload()}>Reload desk</button>
      </main>
    }
    return this.props.children
  }
}

function App() {
  const [terminalFramed, setTerminalFramed] = useState(false)
  const [workspaceFirst, setWorkspaceFirst] = useState(() => new URLSearchParams(location.search).get('view') === 'fleet')
  const [workbenchOpen, setWorkbenchOpen] = useState(workspaceFirst)
  const changeWorkbench = useCallback((open:boolean) => {
    useDeskStore.setState({ workbenchOpen:open })
    setWorkbenchOpen(open)
  }, [])
  useEffect(() => { if (workspaceFirst) changeWorkbench(true) }, [workspaceFirst,changeWorkbench])
  useEffect(() => {
    if (workspaceFirst && !workbenchOpen) {
      const url = new URL(location.href)
      url.searchParams.delete('view')
      history.replaceState(history.state, '', url)
      setWorkspaceFirst(false)
    }
  }, [workspaceFirst, workbenchOpen])
  const preview = useDeskStore(state => state.peripheralMode) && !isDesktopRuntime()
  const desk = useDeskStore(useShallow(state => ({
    dataSource: state.dataSource, attentionContract: state.attentionContract, logicalSessions: state.logicalSessions,
    slots: state.slots, activeSlotIndex: state.activeSlotIndex, focus: state.focus, oledNow: state.oledNow,
    cameraFocus: state.cameraFocus, inspectorMode: state.inspectorMode, reviewedDecision: state.reviewedDecision,
    reunionOpen: state.briefingSince !== null, reunionContext: state.reunionContext, shieldedCount: state.shieldedCount,
  })))
  const showcase = useShowcasePresentation()
  const theater = desk.dataSource === 'mock' && showcase.act !== 'idle'
  const contract = selectEffectiveAttentionContract(desk)
  const visibleDecisions = selectVisibleDecisions(desk)
  const decision = selectOverviewDecision(desk, visibleDecisions)
  const inspectorOpen = desk.cameraFocus !== 'overview' || desk.inspectorMode !== 'beauty'
  const choreography = resolveCalmChoreography({
    contract, slots: desk.slots, logicalSessions: desk.logicalSessions, activeDecisionCard: decision?.pendingApproval?.decisionCard,
    reunionOpen: desk.reunionOpen, inspectorOpen, shieldedCount: theater ? showcase.shieldedCount : desk.shieldedCount,
    elapsedMs: theater ? showcase.elapsedMs : desk.reunionContext?.elapsedMs ?? 0,
    reunionReason: theater ? 'focus' : desk.reunionContext?.reason, decisionCount: visibleDecisions.length,
  })
  useEffect(() => {
    const desktop = isDesktopRuntime()
    let stopped = false
    let disconnect = () => {}
    let releaseDesktop = () => {}
    const connect = (port?: number) => {
      if (stopped) return
      disconnect = mountDataSource(desktop, port)
      releaseDesktop = installDesktopIntegration()
    }
    if (desktop) void getDesktopRuntimeStatus().then(runtime => connect(runtime?.bridgePort), () => connect())
    else connect()
    const releaseAudio = installAudio()
    let windowAway = false
    const updateAway = () => useDeskStore.getState().setBriefingAway(document.hidden || windowAway)
    const onVisibility = () => {
      useDeskStore.getState().setDocumentHidden(document.hidden)
      updateAway()
    }
    const onBlur = () => { windowAway = true; endRemoteView(); takeLocalControl(false); updateAway() }
    const onPageHide = () => { endRemoteView() }
    const claimDecision = (target:EventTarget | null) => {
      // Keep the local decision in view while handing navigation back to the user.
      if (target instanceof Element && target.closest('.hud-decision, .terminal-approval, .hud-decision-alert')) {
        endRemoteView(false)
      }
    }
    const onLocalPointer = (event:PointerEvent) => {
      if (event.target instanceof HTMLCanvasElement) takeLocalControl(true)
      else claimDecision(event.target)
    }
    const releasePointer = () => takeLocalControl(false)
    const onFocus = () => { windowAway = false; updateAway() }
    let escapeHeld = false
    const releaseEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') escapeHeld = false }
    const stopShowcase = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') claimDecision(event.target)
      const desk = useDeskStore.getState()
      if (event.key === 'Escape' && (desk.remoteView || (event.repeat && escapeHeld))) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!event.repeat) {
          escapeHeld = true
          endRemoteView()
        }
        return
      }
      if (event.key !== 'Escape' || (event.target instanceof Element && event.target.closest('dialog.connect-setup[open]'))) return
      if (!desktop && desk.peripheralMode) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!event.repeat) wakePeripheralPreview()
        return
      }
      if (desk.dataSource !== 'mock' || !desk.demoRunning) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (!event.repeat) desk.toggleDemo()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    window.addEventListener('keydown', stopShowcase, true)
    window.addEventListener('keyup', releaseEscape, true)
    window.addEventListener('pointerdown', onLocalPointer, true)
    window.addEventListener('pointerup', releasePointer, true)
    window.addEventListener('pointercancel', releasePointer, true)
    window.addEventListener('pagehide', onPageHide)
    onVisibility()
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('keydown', stopShowcase, true)
      window.removeEventListener('keyup', releaseEscape, true)
      window.removeEventListener('pointerdown', onLocalPointer, true)
      window.removeEventListener('pointerup', releasePointer, true)
      window.removeEventListener('pointercancel', releasePointer, true)
      window.removeEventListener('pagehide', onPageHide)
      releaseDesktop(); releaseAudio(); disconnect()
    }
  }, [])
  return <RendererBoundary>
    <main className="console-app" aria-label="Mattie desk console" data-calm-phase={choreography.phase}>
      {!workspaceFirst && <Suspense fallback={<div className="studio-loading" role="status">Loading desk…</div>}>
        <DeskScene onTerminalFramed={setTerminalFramed} choreography={choreography}
          cameraGlideOnIntervention={contract.cameraGlideOnIntervention} cameraChoreographyBlocked={inspectorOpen || workbenchOpen} />
      </Suspense>}
      <div hidden={preview}>
        <OverlayHUD terminalFramed={terminalFramed} contract={contract} choreography={choreography} overviewDecision={decision}
          visibleDecisions={visibleDecisions} workbenchOpen={workbenchOpen} onWorkbenchOpenChange={changeWorkbench} />
        {theater && <Suspense fallback={null}><ChaosPreludeOverlay /></Suspense>}
      </div>
      {preview && <Suspense fallback={null}><PeripheralPreview onExpand={wakePeripheralPreview} /></Suspense>}
    </main>
  </RendererBoundary>
}

createRoot(document.getElementById('root')!).render(<App />)
