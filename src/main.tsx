import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { useShallow } from 'zustand/react/shallow'
import { mountDataSource } from './core/adapters/registry'
import { useShowcasePresentation } from './core/adapters/showcasePresentation'
import { selectEffectiveAttentionContract, selectOverviewDecision, selectVisibleDecisions, useDeskStore } from './core/deskStore'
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
  const [workbenchOpen, setWorkbenchOpen] = useState(false)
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
    const onBlur = () => { windowAway = true; updateAway() }
    const onFocus = () => { windowAway = false; updateAway() }
    const stopShowcase = (event: KeyboardEvent) => {
      const desk = useDeskStore.getState()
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
    onVisibility()
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('keydown', stopShowcase, true)
      releaseDesktop(); releaseAudio(); disconnect()
    }
  }, [])
  return <RendererBoundary>
    <main className="console-app" aria-label="Mattie desk console" data-calm-phase={choreography.phase}>
      <Suspense fallback={<div className="studio-loading" role="status">Loading desk…</div>}>
        <DeskScene onTerminalFramed={setTerminalFramed} choreography={choreography}
          cameraGlideOnIntervention={contract.cameraGlideOnIntervention} cameraChoreographyBlocked={inspectorOpen || workbenchOpen} />
      </Suspense>
      <div hidden={preview}>
        <OverlayHUD terminalFramed={terminalFramed} contract={contract} choreography={choreography} overviewDecision={decision}
          visibleDecisions={visibleDecisions} workbenchOpen={workbenchOpen} onWorkbenchOpenChange={setWorkbenchOpen} />
        {theater && <Suspense fallback={null}><ChaosPreludeOverlay /></Suspense>}
      </div>
      {preview && <Suspense fallback={null}><PeripheralPreview onExpand={wakePeripheralPreview} /></Suspense>}
    </main>
  </RendererBoundary>
}

createRoot(document.getElementById('root')!).render(<App />)
