import { applyDeskEvent, applyRemoteFocus, connectDeskAdapter, hydrateAttention, readDeskAttentionContract, tickDeskFocus, useDeskStore } from '../deskStore'
import type { ActiveSources, DataSourceMode, LiveSource, SourceConnections } from '../types'
import { connectShowcase } from './mockDirector'
import type { MultiSourceAggregator } from './multiSourceAggregator'

const preferenceKey = 'mattie.connection.v1'
const idle = { status: 'idle' as const, error: null }
const idleSourceConnections: SourceConnections = { bridge: idle, t3: idle }
let releaseMountedSource: (() => void) | undefined

function endpoint(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'ws:' || url.protocol === 'wss:' ? url : null
  } catch { return null }
}

function publicEndpoint(value: unknown) {
  const url = endpoint(value)
  return url && !url.username && !url.password && !url.search && !url.hash ? url.href : undefined
}

function readPreferences(desktop: boolean, nativeBridgePort?: number) {
  const defaults = useDeskStore.getInitialState()
  let saved: unknown
  try { saved = JSON.parse(localStorage.getItem(preferenceKey) || '{}') } catch { /* Use default preferences. */ }
  const preferences: Record<string, unknown> = saved && typeof saved === 'object' && !Array.isArray(saved)
    ? saved as Record<string, unknown> : {}
  const savedSource = preferences.dataSource
  let dataSource: DataSourceMode = !desktop ? 'mock' :
    savedSource === 'bridge' || savedSource === 't3' || savedSource === 'mock' ? savedSource : 'bridge'
  let activeSources: ActiveSources = { bridge: dataSource === 'bridge', t3: dataSource === 't3' }
  if (dataSource !== 'mock' && preferences.activeSources && typeof preferences.activeSources === 'object') {
    const sources = preferences.activeSources as Record<string, unknown>
    if (typeof sources.bridge === 'boolean' && typeof sources.t3 === 'boolean') {
      activeSources = { bridge: sources.bridge, t3: sources.t3 }
      dataSource = sources.bridge ? 'bridge' : 't3'
    }
  }
  return {
    bridgeUrl: publicEndpoint(preferences.bridgeUrl) ??
      (nativeBridgePort ? 'ws://127.0.0.1:' + nativeBridgePort + '/ws' : defaults.bridgeUrl),
    t3Url: publicEndpoint(preferences.t3Url) ?? defaults.t3Url,
    dataSource, activeSources,
    compactMode: desktop && preferences.compactMode === true,
    alwaysOnTop: desktop && preferences.alwaysOnTop === true,
    notificationsEnabled: desktop && preferences.notificationsEnabled === true,
  }
}

function savePreferences(desktop: boolean) {
  const { dataSource, activeSources, bridgeUrl, t3Url, compactMode, alwaysOnTop, notificationsEnabled } = useDeskStore.getState()
  const preferences = { bridgeUrl: publicEndpoint(bridgeUrl), t3Url: publicEndpoint(t3Url),
    ...(desktop && { dataSource, activeSources, compactMode, alwaysOnTop, notificationsEnabled }) }
  try { localStorage.setItem(preferenceKey, JSON.stringify(preferences)) } catch { /* Storage can be disabled. */ }
}

function reportLiveConnections(sourceConnections: SourceConnections) {
  const { bridge, t3 } = sourceConnections
  const states = [bridge.status, t3.status]
  const connectionStatus = (['connected', 'reconnecting', 'connecting', 'error'] as const).find(state => states.includes(state)) ?? 'idle'
  const bridgeConnected = useDeskStore.getState().sourceConnections.bridge.status !== 'connected' && bridge.status === 'connected'
  useDeskStore.setState({ sourceConnections, connectionStatus, connectionError: bridge.error ?? t3.error })
  if (bridgeConnected) void hydrateAttention()
}

/** One owner for transports, reconnect requests and subscriptions for this application mount. */
export function mountDataSource(desktop = false, nativeBridgePort?: number) {
  releaseMountedSource?.()
  const preferences = readPreferences(desktop, nativeBridgePort)
  useDeskStore.setState({ ...preferences, t3Token: '', sourceConnections: idleSourceConnections,
    attentionContract: readDeskAttentionContract(preferences.dataSource), attentionContractFromBridge: false })
  let release: (() => void) | undefined
  let live: MultiSourceAggregator | undefined
  let generation = 0

  function connect(restart?: LiveSource | 'all') {
    const requested = ++generation
    const state = useDeskStore.getState()
    if (state.dataSource === 'mock') {
      if (live || !release) {
        release?.()
        live = undefined
        release = connectShowcase()
        useDeskStore.setState({ sourceConnections: idleSourceConnections, connectionStatus: 'connected', connectionError: null })
      }
      return
    }
    if (live) {
      live.configure(state.activeSources, state, restart)
      return
    }
    release?.()
    release = undefined
    useDeskStore.setState({ connectionStatus: 'connecting', connectionError: null })
    void import('./liveDesk').then(({ createLiveDesk }) => {
      if (generation !== requested) return
      const liveAdapter = createLiveDesk({
        event: applyDeskEvent,
        focus: focus => applyRemoteFocus(liveAdapter, focus),
        leases: summary => useDeskStore.setState(summary),
        report: reportLiveConnections,
      })
      live = liveAdapter
      release = connectDeskAdapter(liveAdapter)
      const current = useDeskStore.getState()
      live.configure(current.activeSources, current, restart)
    }).catch(() => {
      if (generation !== requested) return
      live = undefined
      useDeskStore.setState({ connectionStatus: 'error', connectionError: 'Could not start the live adapters. Reconnect to retry.' })
    })
  }

  connect()
  const focusTimer = setInterval(tickDeskFocus, 200)
  const unsubscribe = useDeskStore.subscribe((state, previous) => {
    const reconnect = state.connectionAttempt !== previous.connectionAttempt
    const switches = state.dataSource !== previous.dataSource || state.activeSources !== previous.activeSources
    if (switches || reconnect || state.compactMode !== previous.compactMode || state.alwaysOnTop !== previous.alwaysOnTop ||
        state.notificationsEnabled !== previous.notificationsEnabled) savePreferences(desktop)
    if (switches || reconnect) connect(reconnect ? state.reconnectTarget : undefined)
  })
  const unmount = () => {
    if (releaseMountedSource !== unmount) return
    releaseMountedSource = undefined
    generation++
    unsubscribe()
    clearInterval(focusTimer)
    release?.()
    useDeskStore.setState({ sourceConnections: idleSourceConnections, connectionStatus: 'idle', connectionError: null, t3Token: '' })
  }
  releaseMountedSource = unmount
  return unmount
}
