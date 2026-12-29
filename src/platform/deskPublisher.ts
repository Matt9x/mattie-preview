import { applyRemoteViewport, canUseViewport, endRemoteView, receiveRemoteOffer,
  selectEffectiveAttentionContract, stageVisible, useDeskStore } from '../core/deskStore'
import { validRemoteState, validViewportInput } from '../../bridge/veyraSchema.mjs'
import type { AgentSlot } from '../core/types'

type Desk = ReturnType<typeof useDeskStore.getState>

// The projection secret never enters a webview. The native command checks the
// window label and the managed port and returns a challenge via child stdin.
export async function confirmDesk(endpoint: string, nonce: string): Promise<boolean> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window) || !/^[a-f0-9]{32}$/.test(nonce)) return false
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
        url.pathname !== '/ws' || url.search || url.hash || url.username || url.password) return false
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke<boolean>('confirm_projection_desk', { port: Number(url.port || 80), nonce })
  } catch { return false }
}

function position(slot: AgentSlot) {
  if (slot.veyra) return { kind: 'veyra_ref', origin: slot.veyra.origin, taskId: slot.veyra.task.taskId }
  if (slot.source === 'bridge' && slot.projectionRef) return { kind: 'session', source: 'bridge', sessionRef: slot.projectionRef }
  if (slot.source === 't3' || slot.source === 'bridge') {
    return { kind: 'restricted', source: slot.source, reason: 'source_unauthorized' }
  }
  return null
}

export function deskFrame(state: Desk) {
  if (state.dataSource === 'mock' || !state.activeSources.bridge) return null
  return {
    type: 'desk.display',
    stageVisible: stageVisible(state),
    cameraFocus:state.cameraFocus,
    ...(state.remoteView?.state === 'active' && {
      appliedRemoteSessionId:state.remoteView.sessionId,
      appliedRemoteSeq:state.remoteView.appliedSeq,
    }),
    effectivePosture: selectEffectiveAttentionContract(state).posture,
    activeSlotIndex: state.activeSlotIndex,
    slots: state.slots.map(position),
  }
}

let currentDecision: ((sessionId:string, allow:boolean) => void) | undefined

export function respondToRemote(sessionId:string, allow:boolean) {
  currentDecision?.(sessionId,allow)
}

// Follow the final, pinned assignment even when the scene is asleep or never mounted.
export function installDeskPublisher(send: (frame: unknown) => boolean) {
  let previous = ''
  let disposed = false
  let queued = false
  const publish = () => {
    queued = false
    if (disposed) return
    const frame = deskFrame(useDeskStore.getState())
    if (!frame) return
    const key = JSON.stringify(frame)
    if (key !== previous && send(frame)) previous = key
  }
  let expiry: ReturnType<typeof setTimeout> | undefined
  let incomingEnd = false
  const decide = (sessionId: string, allow: boolean) => {
    const state = useDeskStore.getState()
    const view = state.remoteView
    if (disposed || !view || view.sessionId !== sessionId) return
    if (!allow || !canUseViewport(state) || performance.now() >= view.deadline) {
      endRemoteView()
      return
    }
    if (view.state !== 'pending' || view.accepting) return
    useDeskStore.setState({remoteView:{...view, accepting:true}})
    if (!send({type:'desk.remote.decide',sessionId,allow:true})) endRemoteView()
  }
  currentDecision = decide
  const receive = (frame:unknown) => {
    if (disposed) return
    const local = useDeskStore.getState().remoteView
    if (validViewportInput(frame)) {
      applyRemoteViewport(frame)
      return
    }
    if (!validRemoteState(frame)) {
      endRemoteView()
      return
    }
    if (frame.state === 'idle') {
      if (local?.sessionId !== frame.endedSessionId) return
      incomingEnd = true
      try { endRemoteView(frame.restoreCameraFocus) } finally { incomingEnd = false }
      return
    }
    if (!receiveRemoteOffer(frame)) {
      if (local?.sessionId === frame.sessionId) endRemoteView()
      else send({type:'desk.remote.decide',sessionId:frame.sessionId,allow:false})
    }
  }
  const unsubscribe = useDeskStore.subscribe((next, prior) => {
    const view = next.remoteView
    if (prior.remoteView && !view) {
      clearTimeout(expiry)
      if (!incomingEnd && !disposed) send({type:'desk.remote.decide',sessionId:prior.remoteView.sessionId,allow:false})
    }
    if (view && !canUseViewport(next)) {
      // Never lose a hidden edge to the normal coalescing below.
      endRemoteView(next.cameraFocus === prior.cameraFocus)
      if (!stageVisible(next)) publish()
      return
    }
    if (view && view.state !== prior.remoteView?.state) {
      clearTimeout(expiry)
      expiry = setTimeout(() => {
        if (useDeskStore.getState().remoteView?.deadline === view.deadline) endRemoteView()
      }, Math.max(0,Math.ceil(view.deadline - performance.now())))
    }
    // Each actual input gets a watermark, including pure cursor moves. No ping is dispatched.
    if (stageVisible(next) !== stageVisible(prior) || view?.appliedSeq !== prior.remoteView?.appliedSeq ||
        view?.state !== prior.remoteView?.state) {
      publish()
      return
    }
    if (queued || (next.slots === prior.slots && next.activeSlotIndex === prior.activeSlotIndex &&
        next.cameraFocus === prior.cameraFocus && next.attentionContract === prior.attentionContract &&
        next.activeSources === prior.activeSources)) return
    queued = true
    queueMicrotask(publish)
  })
  publish()
  const dispose = () => {
    disposed = true
    clearTimeout(expiry)
    unsubscribe()
    if (currentDecision === decide) {
      currentDecision = undefined
      endRemoteView()
    }
  }
  return Object.assign(dispose,{ receive })
}
