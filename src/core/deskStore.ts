import { create } from 'zustand'
import { canSurfaceApproval, holdsAttention, shieldsAttention } from './attention/attentionStatus'
import { coupleAttentionContractToFocus, defaultAttentionContract, isAttentionContract, updateAttentionContract,
  type AttentionContract, type AttentionContractPatch, type AttentionPosture } from './attention/attentionContract'
import { evaluateDecisionCard, type DecisionCard, type IntentScope } from './attention/decisionEngine'
import { physicalIndices, schedulePhysicalSlots, type LogicalSession, type SlotAssignment } from './attention/attentionScheduler'
import { amendLocalContract, type IntentContract } from './attention/intentContract'
import { briefingEvents, readAttentionOutbox, saveAttentionOutbox, type GovernanceEvent, type QueuedGovernance } from './attention/attentionLedger'
import {
  BRIEFING_AWAY_MINUTES, LEDGER_LIMIT, recordPatrolAttention, recordSlotAttention, type AttentionEvent, type PatrolSummary,
} from './attention/returnBriefing'
import { displayedFocusPhase, idleFocus, reduceFocus, refreshFocusRemaining, type AmbientLayer, type AmbientMix,
  type FocusAdjustOptions, type FocusCommand, type FocusStartOptions, type FocusState } from './focusState'
import { computeSolarPosition, solarToStudioPreset, type PreviewWeather, type SolarPosition, type StudioSolarPreset, type StudioWeather } from '../scene/lighting/solarMath'
import { decisionTarget, sameTarget, type ProjectionAdapter } from './adapters/veyraAdapter'
import type { VeyraAction, VeyraTarget, VeyraOutcome } from '../../bridge/veyraSchema.mjs'
import type { ActiveSources, AdjustmentResult, AgentSlot, AgentStatus, CameraFocus, ConnectionSettings, ConnectionStatus, DataSourceMode, DeskAdapter, DeskEvent, InspectorMode, LightingPreset, LiveSource, LogEntry, SlotIndex, SourceConnections } from './types'
import { useShowcasePresentation } from './adapters/showcasePresentation'
import { peripheralPostures, resolvePeripheralState, type PeripheralState } from '../peripheral/peripheralState'
import { rescopeExecutionStep, sweepCausalConsistency, type ExecutionStep } from './governance/causalEngine'
import { emptyCausalDesk, latestWorkspaceContext, needsCausalReview, type CausalDeskSnapshot,
  type CausalRollbackReceipt } from './governance/causalDeskState'

export type { AgentSlot, AgentStatus, CameraFocus, ConnectionStatus, DataSourceMode, InspectorMode, LightingPreset, SlotIndex } from './types'
export type { PreviewWeather, StudioWeather } from '../scene/lighting/solarMath'
export type { LogicalSession } from './attention/attentionScheduler'
export { shieldsAttention } from './attention/attentionStatus'

import type { RemoteOffer, RemotePoint, ViewportInput } from '../../bridge/veyraSchema.mjs'

export interface RemoteView {
  state: 'pending' | 'active'
  sessionId: string
  deviceLabel: string
  verificationCode: string
  deadline: number
  baseline?: CameraFocus
  cursor?: RemotePoint
  appliedSeq: number
  accepting: boolean
}
export type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking'
export type OledMode = 'HOLD' | 'VOICE' | 'CODING' | 'TOOL_EXEC' | 'THINKING' | 'FOCUS' | 'BREAK' | 'DDL_COUNTDOWN' | 'PATROL' | 'IDLE'

interface LiveEnvironment {
  latitude: number
  longitude: number
  weather: StudioWeather
  cloudCover?: number
  precipitation?: number
}

interface OledActivity {
  oledDeadline: { label: string; dueAt: number } | null
  oledUrgentAlert: { label: string; dueAt?: number } | null
  oledPatrolActive: boolean
}

interface DeskState extends ConnectionSettings, OledActivity {
  dataSource: DataSourceMode
  activeSources: ActiveSources
  sourceConnections: SourceConnections
  connectionStatus: ConnectionStatus
  connectionError: string | null
  connectionAttempt: number
  reconnectTarget: LiveSource | 'all'
  compactMode: boolean
  documentHidden: boolean
  stageCovered: boolean
  remoteView: RemoteView | null
  localInteraction: boolean
  workbenchOpen: boolean
  peripheralMode: boolean
  peripheralShowcasePosture?: AttentionPosture
  isStageHibernated: boolean
  alwaysOnTop: boolean
  notificationsEnabled: boolean
  setDataSource(mode: DataSourceMode): void
  setLiveMode(): void
  setLiveSource(source: LiveSource, enabled: boolean): void
  reconnect(settings?: Partial<ConnectionSettings>, source?: LiveSource): void
  setCompactMode(enabled: boolean): void
  setDocumentHidden(hidden: boolean): void
  setStageCovered(covered: boolean): void
  setPeripheralMode(enabled: boolean): void
  setAlwaysOnTop(enabled: boolean): void
  setNotificationsEnabled(enabled: boolean): void
  slots: AgentSlot[]
  logicalSessions: LogicalSession[]
  physicalAssignment: (SlotAssignment | null)[]
  pins: ReadonlyMap<string, SlotIndex>
  pinSession(id: string, slotIndex?: SlotIndex): void
  unpinSession(id: string): void
  queuedCount: number
  activeProviders: string[]
  activeSlotIndex: SlotIndex
  armedApprovalId: string | null
  reviewingRollbackApprovalId?: string
  armDeskApproval(approvalId: string): boolean
  triggerDeskApproval(approvalId: string): void
  reviewedDecision: { approvalId: string; activeSessionId: string } | null
  lightingPreset: LightingPreset
  sunElevation: number
  weather: StudioWeather
  weatherOverride: PreviewWeather | null
  liveEnvironment: LiveEnvironment
  solarPosition: SolarPosition
  solarPreset: StudioSolarPreset
  lampOn: boolean
  lampOverride: boolean | null
  voiceState: VoiceState
  voiceMicHot: boolean
  voiceAudioLevel: number
  voiceAudioBands: readonly number[]
  oledNow: number
  inspectorMode: InspectorMode
  cameraFocus: CameraFocus
  audioMuted: boolean
  demoRunning: boolean
  startedAt: number | null
  logs: LogEntry[]
  sessionLogs: LogEntry[]
  pausedSlotIds: string[]
  focus: FocusState
  attentionContract: AttentionContract
  attentionContractFromBridge: boolean
  saveAttentionContract(patch: AttentionContractPatch): Promise<void>
  shieldedCount: number
  attentionLedger: AttentionEvent[]
  intentContracts: ReadonlyMap<string, IntentContract>
  causalDesk: CausalDeskSnapshot
  inspectedCausalStepId?: string
  inspectCausalStep(stepId: string): void
  rescopeCausalStep(stepId: string, note: string): Promise<void>
  requestCausalRollback(stepId: string): Promise<CausalRollbackReceipt>
  recordReunionRecovery(durationMs: number): void
  briefingSince: number | null
  briefingAwaySince: number | null
  briefingAwayMinutes: number
  briefingFocusSince: number | null
  briefingDeferredSince: number | null
  reunionContext: { reason: 'focus' | 'away'; elapsedMs: number } | null
  openBriefing(): void
  closeBriefing(): void
  setBriefingAway(away: boolean, now?: number, thresholdMs?: number): void
  setBriefingAwayMinutes(minutes: number): void
  recordPatrolSummary(report: PatrolSummary): void
  focusError: string | null
  focusDial: boolean
  ambientMix: AmbientMix
  startFocus(options: FocusStartOptions): Promise<void>
  pauseFocus(): Promise<void>
  resumeFocus(): Promise<void>
  stopFocus(): Promise<void>
  adjustFocus(options: FocusAdjustOptions): Promise<void>
  setFocusDial(enabled: boolean): void
  setAmbientLevel(layer: AmbientLayer, level: number): void
  setActiveSlot(index: SlotIndex): void
  setLightingPreset(preset: LightingPreset): void
  setSunElevation(value: number): void
  setWeatherOverride(weather: PreviewWeather | null): void
  setLiveEnvironment(environment: LiveEnvironment, date?: Date): void
  setVoiceState(state: VoiceState): void
  setVoiceMicHot(hot: boolean): void
  setVoiceAudio(level: number, bands?: readonly number[]): void
  setOledActivity(activity: Partial<OledActivity>): void
  toggleLamp(): void
  setInspectorMode(mode: InspectorMode): void
  setCameraFocus(focus: CameraFocus): void
  toggleAudio(): void
  runDemo(): void
  toggleDemo(): void
  approve(id: string): void
  adjustApproval(id: string, guidance: string): Promise<AdjustmentResult | undefined>
  amendIntentContract(index: SlotIndex, scope: IntentScope, expectedSessionId?: string): Promise<void>
  setIntentScope(index: SlotIndex, scope: IntentScope): void
  pause(slotId: string): void
  abort(slotId: string): void
}

const elevations: Record<Exclude<LightingPreset, 'live'>, number> = { morning: 1, afternoon: 0.78, dusk: 0.5, night: 0, midnight: 0 }
const defaultEnvironment: LiveEnvironment = { latitude: 23.13, longitude: 113.26, weather: 'clear' }
const initialSolar = computeSolarPosition(new Date(), defaultEnvironment.latitude, defaultEnvironment.longitude)
const idleBands = Array<number>(8).fill(0)
const initiallyHidden = typeof document !== 'undefined' && document.hidden
const workStatuses: readonly AgentStatus[] = ['CODING', 'TOOL_EXEC', 'THINKING']
const indices = physicalIndices
let connected: { adapter: DeskAdapter; runDemo?: () => void; stopDemo?: () => void } | null = null
let standaloneFocus = idleFocus()
const adjustmentNotes = new Map<string, string>()
let mockRollbackSlot: { approvalId: string; slot: AgentSlot } | undefined
type DeskCommandHandler = { approve?(id: string): boolean; abort?(id: string): boolean; adjust?(id: string, guidance: string): boolean }
const commandHandlers = new Set<DeskCommandHandler>()
let logId = 0

function autoLamp(preset: LightingPreset, weather: StudioWeather, solarPreset: StudioSolarPreset) {
  return weather === 'rain' || weather === 'overcast' || preset !== 'live' || solarPreset.shouldAutoLamp
}

/** Resolve a single OLED content owner for a supplied desk snapshot and clock. */
export function resolveOledMode(
  state: Pick<DeskState, keyof OledActivity | 'activeSlotIndex' | 'slots' | 'voiceState' | 'oledNow' | 'focus'> &
    Partial<Pick<DeskState, 'logicalSessions' | 'attentionContract' | 'dataSource' | 'briefingSince'>>,
  now = state.oledNow,
): OledMode {
  const contract = state.attentionContract && selectEffectiveAttentionContract({
    dataSource: state.dataSource ?? 'mock', attentionContract: state.attentionContract,
  })
  if (state.briefingSince == null && (state.logicalSessions?.length ? state.logicalSessions : state.slots).some(slot =>
    holdsAttention(slot, state.focus, now, contract))) return 'HOLD'
  if (state.voiceState !== 'idle') return 'VOICE'
  const focused = state.slots[state.activeSlotIndex]
  const work = focused && workStatuses.includes(focused.status) ? focused : state.slots.find(slot => workStatuses.includes(slot.status))
  if (work) return work.status as 'CODING' | 'TOOL_EXEC' | 'THINKING'
  const focusPhase = displayedFocusPhase(state.focus)
  if (focusPhase) return focusPhase === 'focus' ? 'FOCUS' : 'BREAK'
  const remaining = state.oledDeadline === null ? -1 : state.oledDeadline.dueAt - now
  if (state.oledUrgentAlert || (remaining >= 0 && remaining <= 3 * 60 * 60_000)) return 'DDL_COUNTDOWN'
  return state.oledPatrolActive ? 'PATROL' : 'IDLE'
}

function environmentPatch(state: DeskState, liveEnvironment: LiveEnvironment, solarPosition: SolarPosition, weatherOverride: PreviewWeather | null) {
  const weather = weatherOverride ?? liveEnvironment.weather
  const solarPreset = solarToStudioPreset(solarPosition, { weather, cloudCover: weatherOverride ? undefined : liveEnvironment.cloudCover })
  return {
    weather, weatherOverride, liveEnvironment, solarPosition, solarPreset,
    sunElevation: state.lightingPreset === 'live' ? solarPreset.daylight : state.sunElevation,
    lampOn: state.lampOverride ?? autoLamp(state.lightingPreset, weather, solarPreset),
  }
}

export function emptySlot(slotIndex: SlotIndex): AgentSlot {
  return {
    id: 'slot-' + slotIndex, slotIndex, name: 'Slot ' + (slotIndex + 1), provider: 'Local',
    status: 'IDLE', taskLabel: 'Standby', progress: 0, lastLog: 'Ready for a task.',
  }
}

function sourcePatch(state: DeskState, dataSource: DataSourceMode, activeSources: ActiveSources) {
  if (state.dataSource === dataSource && state.activeSources.bridge === activeSources.bridge &&
      state.activeSources.t3 === activeSources.t3) return state
  const bridgeChanged = (state.dataSource === 'bridge') !== (dataSource === 'bridge')
  if (bridgeChanged && state.dataSource !== 'bridge') standaloneFocus = state.focus
  return { dataSource, activeSources, ...(state.dataSource !== dataSource && {
    attentionContract: readDeskAttentionContract(dataSource), attentionContractFromBridge: false,
  }), ...(bridgeChanged && { focusError: null,
    focus: dataSource === 'bridge' ? idleFocus() : standaloneFocus }) }
}

const contractPreference = 'mattie.attention.posture.'

export function readDeskAttentionContract(source: DataSourceMode): AttentionContract {
  if (source !== 'bridge') {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(contractPreference + source) ?? 'null')
      if (isAttentionContract(saved)) {
        // A local Focus timer is not restored on launch.
        return coupleAttentionContractToFocus(saved, { ...idleFocus(), phase: 'focus' }, idleFocus(), saved.updatedAt)
      }
    } catch { /* Storage can be disabled. */ }
  }
  return defaultAttentionContract()
}

export function selectEffectiveAttentionContract(state: Pick<DeskState, 'dataSource' | 'attentionContract' | 'peripheralShowcasePosture'>) {
  if (state.dataSource !== 'mock') return state.attentionContract
  const { act } = useShowcasePresentation.getState()
  const posture = state.peripheralShowcasePosture ?? (act !== 'idle' && act !== 'noise' ? 'deep_work' : undefined)
  return posture ? { ...state.attentionContract, posture } : state.attentionContract
}

export function getPeripheralState(state: Pick<DeskState,
  'slots' | 'logicalSessions' | 'focus' | 'oledNow' | 'briefingSince' | 'dataSource' | 'attentionContract' | 'peripheralShowcasePosture'> = useDeskStore.getState()): PeripheralState {
  const { slots, logicalSessions, focus, oledNow, briefingSince } = state
  return resolvePeripheralState({ slots, logicalSessions, focus, now: oledNow, reunionOpen: briefingSince !== null,
    contract: selectEffectiveAttentionContract(state),
  })
}

export async function cyclePeripheralPosture() {
  const desk = useDeskStore.getState()
  const posture = peripheralPostures[selectEffectiveAttentionContract(desk).posture].next
  if (desk.dataSource === 'mock' && desk.demoRunning) {
    useDeskStore.setState({ peripheralShowcasePosture: posture })
    return
  }
  await desk.saveAttentionContract({ posture })
}

function briefingLedgerPatch(attentionLedger: AttentionEvent[]) {
  return { attentionLedger, shieldedCount: attentionLedger.filter(event => event.unread && event.status === 'deferred_by_focus').length }
}

export function selectBridgeEndpoint(state: Pick<DeskState, 'dataSource' | 'sourceConnections' | 'bridgeUrl'>) {
  return state.dataSource === 'bridge' && state.sourceConnections.bridge.status === 'connected' ? state.bridgeUrl : null
}

export function attentionKey(slot: AgentSlot, mode: DataSourceMode) {
  return (slot.source ?? mode) + ':' + (slot.upstreamSlotId ?? slot.id)
}

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  map.set(key, value)
  if (map.size > 120) map.delete(map.keys().next().value!)
}

function withLocalAttention(slot: AgentSlot, state: DeskState, previous: AgentSlot | undefined, now: number, updatedCard?: DecisionCard) {
  if (slot.source === 'veyra') return slot
  const key = attentionKey(slot, state.dataSource)
  const recorded = state.intentContracts.get(key)
  const contract = recorded && recorded.version >= (slot.intentContract?.version ?? 0) ? recorded : slot.intentContract
  const scope = contract ?? slot.intentScope
  const note = adjustmentNotes.get(key)
  const approval = slot.pendingApproval
  const source = slot.source ?? state.dataSource
  if (approval) {
    const previousCard = previous?.pendingApproval?.id === approval.id ? previous.pendingApproval.decisionCard : undefined
    const upstream = updatedCard ?? approval.decisionCard
    const timestamp = approval.requestedAt ?? upstream?.timestamp ?? previousCard?.timestamp ?? now
    const changed = contract && previousCard && contract.version > previousCard.contractVersion ? previousCard.contractVersion : undefined
    const decisionCard = upstream && (approval.causalStepId || upstream.contractVersion &&
      (!contract || upstream.contractVersion === contract.version)) ? upstream :
      evaluateDecisionCard(approval, scope, {
      slotIndex: slot.slotIndex, provider: slot.provider, source, projectLabel: slot.name,
      timestamp, expiresAt: approval.expiresAt, diffPreview: approval.diff ?? upstream?.diffPreview,
      reevaluatedFromVersion: changed ?? previousCard?.reevaluatedFromVersion,
    })
    return { ...slot, intentScope: scope, intentContract: contract, adjustmentNote: note ?? slot.adjustmentNote,
      pendingApproval: { ...approval, requestedAt: timestamp, decisionCard: { ...decisionCard, id: approval.id, source,
        ...(changed !== undefined && { reevaluatedFromVersion: changed }) } } }
  }
  return scope || note ? { ...slot, intentScope: scope, intentContract: contract, adjustmentNote: note ?? slot.adjustmentNote } : slot
}

function occupied(slot: AgentSlot) {
  const empty = emptySlot(slot.slotIndex)
  return slot.status !== 'IDLE' || slot.id !== empty.id || slot.name !== empty.name || slot.provider !== empty.provider
}

function projectSessions(state: DeskState, candidates: AgentSlot[], sessionLogs: LogEntry[], now: number) {
  const keys = new Set(candidates.map(slot => attentionKey(slot, state.dataSource)))
  const pins = new Map([...state.pins].filter(([id]) => keys.has(id)))
  const ids = new Map(state.logicalSessions.map(slot => [slot.id, attentionKey(slot, state.dataSource)]))
  const currentIds = new Map(candidates.map(slot => [attentionKey(slot, state.dataSource), slot.id]))
  const assignments = state.physicalAssignment.map(entry => {
    if (!entry) return null
    const id = currentIds.get(ids.get(entry.sessionId) ?? '') ?? entry.sessionId
    return id === entry.sessionId ? entry : { ...entry, sessionId: id }
  })
  const { sessions, assignment } = schedulePhysicalSlots(candidates.map(slot =>
    ({ ...slot, pinnedSlotIndex: pins.get(attentionKey(slot, state.dataSource)) })), assignments,
  { now, focus: state.focus, contract: selectEffectiveAttentionContract(state) })
  const slots = indices.map(emptySlot)
  const positions = new Map<string, SlotIndex>()
  for (const session of sessions) {
    const index = session.physicalSlotIndex
    if (index === undefined) continue
    positions.set(session.id, index)
    const approval = session.pendingApproval
    slots[index] = { ...session, slotIndex: index,
      ...(approval?.decisionCard && { pendingApproval: { ...approval, decisionCard: { ...approval.decisionCard, slotIndex: index } } }) }
  }
  const logs = sessionLogs.flatMap(entry => {
    if (!entry.sessionId) return [entry]
    const index = positions.get(entry.sessionId)
    return index === undefined ? [] : [{ ...entry, slotIndex: index }]
  })
  const activeId = state.slots[state.activeSlotIndex].id
  return {
    slots, logicalSessions: sessions, pins, physicalAssignment: assignment, logs, sessionLogs,
    // Remote navigation selects a physical position, even during a lease reorder.
    activeSlotIndex: state.remoteView?.state === 'active' ? state.activeSlotIndex : positions.get(activeId) ?? state.activeSlotIndex,
  }
}

const briefingAwayPreference = 'mattie.briefing.awayMinutes'
const briefingAckPreference = 'mattie.briefing.acknowledgedAt'
function readBriefingAwayMinutes() {
  try { return BRIEFING_AWAY_MINUTES.find(value => value === Number(localStorage.getItem(briefingAwayPreference))) ?? 10 }
  catch { return 10 }
}

export const useDeskStore = create<DeskState>((set, get) => ({
  dataSource: 'mock',
  activeSources: { bridge: false, t3: false },
  sourceConnections: { bridge: { status: 'idle', error: null }, t3: { status: 'idle', error: null } },
  connectionStatus: 'idle',
  connectionError: null,
  connectionAttempt: 0,
  reconnectTarget: 'all',
  bridgeUrl: 'ws://127.0.0.1:4190/ws',
  t3Url: 'ws://127.0.0.1:3773',
  t3Token: '',
  compactMode: false,
  documentHidden: initiallyHidden,
  stageCovered: false,
  remoteView: null,
  localInteraction: false,
  workbenchOpen: false,
  peripheralMode: false,
  isStageHibernated: initiallyHidden,
  alwaysOnTop: false,
  notificationsEnabled: false,
  setDataSource: dataSource => set(state => sourcePatch(state, dataSource, {
    bridge: dataSource === 'bridge', t3: dataSource === 't3',
  })),
  setLiveMode: () => set(state => state.dataSource === 'mock'
    ? sourcePatch(state, 't3', { bridge: false, t3: false }) : state),
  setLiveSource: (source, enabled) => set(state => {
    const activeSources = { ...state.activeSources, [source]: enabled }
    return sourcePatch(state, activeSources.bridge ? 'bridge' : 't3', activeSources)
  }),
  reconnect: (settings, source) => set(state => ({ ...settings, connectionAttempt: state.connectionAttempt + 1,
    reconnectTarget: source ?? 'all',
    ...(settings?.bridgeUrl !== undefined && settings.bridgeUrl !== state.bridgeUrl && {
      intentContracts: new Map(), ...briefingLedgerPatch([]), attentionContractFromBridge: false,
      causalDesk: emptyCausalDesk, inspectedCausalStepId: undefined,
      attentionContract: readDeskAttentionContract(state.dataSource),
      ...(state.dataSource === 'bridge' && { focus: idleFocus(), focusError: null }),
    }),
  })),
  setCompactMode: compactMode => set({ compactMode }),
  setStageCovered: stageCovered => set(state => state.stageCovered === stageCovered ? state : {
    stageCovered, isStageHibernated: stageCovered || state.documentHidden || state.peripheralMode,
  }),
  setDocumentHidden: documentHidden => set(state => state.documentHidden === documentHidden ? state : {
    documentHidden, isStageHibernated: documentHidden || state.peripheralMode || state.stageCovered,
  }),
  setPeripheralMode: peripheralMode => set(state => state.peripheralMode === peripheralMode ? state : {
    peripheralMode, isStageHibernated: peripheralMode || state.documentHidden || state.stageCovered,
    ...(!peripheralMode && { peripheralShowcasePosture: undefined }),
  }),
  setAlwaysOnTop: alwaysOnTop => set({ alwaysOnTop }),
  setNotificationsEnabled: notificationsEnabled => set({ notificationsEnabled }),
  slots: indices.map(emptySlot),
  logicalSessions: [],
  physicalAssignment: [],
  pins: new Map(),
  pinSession: (id, index) => changePin(id, true, index),
  unpinSession: id => changePin(id, false),
  queuedCount: 0,
  activeProviders: [],
  activeSlotIndex: 0,
  armedApprovalId: null,
  reviewedDecision: null,
  armDeskApproval: approvalId => {
    endRemoteView()
    const slot = get().slots.find(item => item.pendingApproval?.id === approvalId)
    if (!slot) return false
    set({ activeSlotIndex: slot.slotIndex, armedApprovalId: approvalId, cameraFocus: 'deck' })
    return true
  },
  triggerDeskApproval: approvalId => {
    const state = get()
    if (state.reviewingRollbackApprovalId && state.reviewingRollbackApprovalId !== approvalId) return
    const active = state.slots[state.activeSlotIndex]
    const approval = active?.pendingApproval
    if (approval?.id !== approvalId) return
    if (approval.causalStepId) {
      if (state.dataSource === 'mock') settleMockRollback(approvalId, true)
      else connected?.adapter.approvePhysical?.(approvalId, active.id)
      return
    }
    if (state.dataSource === 'mock' && useShowcasePresentation.getState().act === 'intervention') {
      const guidance = approval.decisionCard?.recommendation
      if (guidance) void state.adjustApproval(approvalId, guidance).catch(() => {})
      return
    }
    state.approve(approvalId)
  },
  lightingPreset: 'morning',
  sunElevation: 1,
  weather: 'clear',
  weatherOverride: null,
  liveEnvironment: defaultEnvironment,
  solarPosition: initialSolar,
  solarPreset: solarToStudioPreset(initialSolar, 'clear'),
  lampOn: true,
  lampOverride: null,
  voiceState: 'idle',
  voiceMicHot: false,
  voiceAudioLevel: 0,
  voiceAudioBands: idleBands,
  oledDeadline: null,
  oledUrgentAlert: null,
  oledPatrolActive: false,
  oledNow: Date.now(),
  inspectorMode: 'beauty',
  cameraFocus: 'overview',
  audioMuted: false,
  demoRunning: false,
  startedAt: null,
  logs: [],
  sessionLogs: [],
  pausedSlotIds: [],
  focus: idleFocus(),
  attentionContract: readDeskAttentionContract('mock'),
  attentionContractFromBridge: false,
  saveAttentionContract: async patch => {
    const state = get()
    if (state.dataSource !== 'bridge') {
      installAttentionPosture(updateAttentionContract(state.attentionContract, patch, Date.now()))
      return
    }
    const adapter = connected?.adapter
    const endpoint = selectBridgeEndpoint(state)
    if (!endpoint || !adapter?.putHumanAttentionContract) throw new Error('Connect the Local Bridge to save the attention contract.')
    const contract = await adapter.putHumanAttentionContract(patch)
    if (connected?.adapter === adapter && selectBridgeEndpoint(get()) === endpoint) installAttentionPosture(contract, true)
  },
  shieldedCount: 0,
  attentionLedger: [],
  intentContracts: new Map(),
  causalDesk: emptyCausalDesk,
  inspectCausalStep: stepId => {
    const state = get()
    const step = state.causalDesk.steps.find(item => item.stepId === stepId)
    if (!step) return
    const slot = state.slots.find(item => attentionKey(item, state.dataSource) === step.sessionKey)
    set({ ...(slot && { activeSlotIndex: slot.slotIndex }), inspectedCausalStepId: stepId,
      cameraFocus: 'terminal', armedApprovalId: null, reviewedDecision: null })
  },
  rescopeCausalStep: async (stepId, note) => {
    const state = get()
    const step = state.causalDesk.steps.find(item => item.stepId === stepId)
    if (!step || !needsCausalReview(step)) throw new Error('This step no longer needs review.')
    if (state.dataSource === 'mock') {
      const contract = state.intentContracts.get(step.sessionKey) ?? state.logicalSessions.find(slot =>
        attentionKey(slot, state.dataSource) === step.sessionKey)?.intentContract
      const snapshot = latestWorkspaceContext(state.causalDesk.snapshots, step.workspaceKey)
      const rescoped = rescopeExecutionStep(step, contract, snapshot, note, Date.now())
      if (!rescoped) throw new Error('Enter a note to record the re-scope.')
      set({ causalDesk: { ...state.causalDesk, steps: state.causalDesk.steps.map(item => item === step ? rescoped : item) } })
      const pending = state.logicalSessions.find(slot => slot.pendingApproval?.causalStepId === stepId)?.pendingApproval
      if (pending) settleMockRollback(pending.id, false)
      return
    }
    const adapter = connected?.adapter
    if (!selectBridgeEndpoint(state) || !adapter?.rescopeCausalStep) throw new Error('Connect the Local Bridge to re-scope this step.')
    const snapshot = await adapter.rescopeCausalStep(stepId, note)
    if (connected?.adapter === adapter && get().causalDesk === state.causalDesk) set({ causalDesk: snapshot })
  },
  requestCausalRollback: async stepId => {
    const state = get()
    const step = state.causalDesk.steps.find(item => item.stepId === stepId)
    if (!step || !needsCausalReview(step)) throw new Error('This step no longer needs review.')
    if (state.dataSource === 'mock') return openMockRollback(state, step)
    const adapter = connected?.adapter
    if (!selectBridgeEndpoint(state) || !adapter?.requestCausalRollback) throw new Error('Connect the Local Bridge to request a rollback.')
    return adapter.requestCausalRollback(stepId)
  },
  recordReunionRecovery: durationMs => {
    if (!Number.isFinite(durationMs) || durationMs < 0 || !selectBridgeEndpoint(get())) return
    void connected?.adapter.recordReunionRecovery?.(Math.round(durationMs)).catch(() => {})
  },
  briefingSince: null,
  briefingAwaySince: null,
  briefingAwayMinutes: readBriefingAwayMinutes(),
  briefingFocusSince: null,
  briefingDeferredSince: null,
  reunionContext: null,
  openBriefing: () => set({ briefingSince: 0, reunionContext: null }),
  closeBriefing: () => set(state => {
    const since = state.briefingSince
    if (since === null) return state
    if (state.dataSource !== 'mock') {
      try { localStorage.setItem(briefingAckPreference, String(Date.now())) } catch { /* Storage can be disabled. */ }
    }
    return {
      briefingSince: null,
      briefingDeferredSince: null,
      reunionContext: null,
      ...briefingLedgerPatch(state.attentionLedger.map(event => event.unread &&
        (event.timestamp >= since || event.status === 'needs_decision') ? { ...event, unread: false } : event)),
    }
  }),
  setBriefingAwayMinutes: minutes => {
    if (!BRIEFING_AWAY_MINUTES.some(value => value === minutes)) return
    set({ briefingAwayMinutes: minutes })
    try { localStorage.setItem(briefingAwayPreference, String(minutes)) } catch { /* Storage can be disabled. */ }
  },
  setBriefingAway: (away, now = Date.now(), thresholdMs = get().briefingAwayMinutes * 60_000) => {
    const previous = get().briefingAwaySince
    set(state => {
      const since = state.briefingAwaySince
      if (away) return since === null ? { briefingAwaySince: now } : state
      if (since === null) return state
      const returnedWithActivity = now - since >= thresholdMs &&
        state.attentionLedger.some(event => event.whileAway && event.timestamp >= since)
      return { briefingAwaySince: null, ...(returnedWithActivity && openAfterAway(state, since, now)) }
    })
    if (!away && previous !== null && selectBridgeEndpoint(get())) {
      void hydrateAttention().then(() => {
        if (now - previous >= thresholdMs && get().attentionLedger.some(event => event.unread && event.timestamp >= previous)) {
          set(state => openAfterAway(state, previous, now))
        }
      })
    }
  },
  recordPatrolSummary: report => {
    const state = get()
    const contract = selectEffectiveAttentionContract(state)
    const attentionLedger = recordPatrolAttention(state.attentionLedger, report,
      shieldsAttention(state.focus, contract), contract.posture === 'away' || state.briefingAwaySince !== null, Date.now())
    set(briefingLedgerPatch(attentionLedger))
    persistBriefingChanges(state, attentionLedger)
  },
  focusError: null,
  focusDial: false,
  ambientMix: { rain: 0, brown: 0, tick: 0, air: 0 },
  startFocus: options => issueFocus({ type: 'start', options }),
  pauseFocus: () => issueFocus({ type: 'pause' }),
  resumeFocus: () => issueFocus({ type: 'resume' }),
  stopFocus: () => issueFocus({ type: 'stop' }),
  adjustFocus: options => issueFocus({ type: 'adjust', options }),
  setFocusDial: focusDial => set({ focusDial }),
  setAmbientLevel: (layer, level) => {
    if (!Number.isFinite(level)) return
    set(state => ({ ambientMix: { ...state.ambientMix, [layer]: Math.max(0, Math.min(1, level)) } }))
  },
  setActiveSlot: activeSlotIndex => {
    endRemoteView()
    set(state => ({ activeSlotIndex,
      ...(state.activeSlotIndex !== activeSlotIndex && { reviewedDecision: null, inspectedCausalStepId: undefined }) }))
  },
  setLightingPreset: lightingPreset => set(state => ({
    lightingPreset,
    sunElevation: lightingPreset === 'live' ? state.solarPreset.daylight : elevations[lightingPreset],
    lampOn: state.lampOverride ?? autoLamp(lightingPreset, state.weather, state.solarPreset),
  })),
  setSunElevation: value => {
    if (!Number.isFinite(value)) return
    const sunElevation = Math.max(0, Math.min(1, value))
    const lightingPreset = sunElevation >= 0.75 ? 'morning' : sunElevation < 0.25 ? 'midnight' : 'dusk'
    set(state => ({ sunElevation, lightingPreset, lampOn: state.lampOverride ?? true }))
  },
  toggleLamp: () => set(state => ({ lampOn: !state.lampOn, lampOverride: !state.lampOn })),
  setWeatherOverride: weather => set(state => environmentPatch(state, state.liveEnvironment, state.solarPosition, weather)),
  setLiveEnvironment: (environment, date = new Date()) => {
    if (!Number.isFinite(environment.latitude) || Math.abs(environment.latitude) > 90
      || !Number.isFinite(environment.longitude) || Math.abs(environment.longitude) > 180
      || !Number.isFinite(date.getTime())) return
    const solar = computeSolarPosition(date, environment.latitude, environment.longitude)
    set(state => environmentPatch(state, environment, solar, state.weatherOverride))
  },
  setVoiceState: voiceState => set({ voiceState, voiceMicHot: false, voiceAudioLevel: 0, voiceAudioBands: idleBands }),
  setVoiceMicHot: voiceMicHot => set({ voiceMicHot }),
  setVoiceAudio: (voiceAudioLevel, bands = idleBands) => set({ voiceAudioLevel, voiceAudioBands: bands }),
  setOledActivity: activity => set({ ...activity, oledNow: Date.now() }),
  setInspectorMode: inspectorMode => set({ inspectorMode }),
  setCameraFocus: cameraFocus => {
    endRemoteView(false)
    set({ cameraFocus, ...(cameraFocus !== 'deck' && { armedApprovalId: null }),
      ...(cameraFocus === 'overview' && { inspectedCausalStepId: undefined }) })
  },
  toggleAudio: () => set(state => ({ audioMuted: !state.audioMuted })),
  runDemo: () => connected?.runDemo?.(),
  toggleDemo: () => get().demoRunning ? connected?.stopDemo?.() : connected?.runDemo?.(),
  approve: id => {
    for (const handler of commandHandlers) if (handler.approve?.(id)) return
    const state = get()
    const slot = state.logicalSessions.find(item => item.pendingApproval?.id === id)
    if (slot?.pendingApproval?.causalStepId) return
    const approval = connected?.adapter.approve(id)
    if (slot?.source === 't3' && approval) void approval.then(accepted => {
      if (accepted) queueGovernance(state, slotEvent(state, slot, 'decision_approved'))
    }, () => {})
  },
  adjustApproval: async (approvalId, guidance) => {
    const state = get()
    const slot = state.logicalSessions.find(item => item.pendingApproval?.id === approvalId)
    if (slot?.pendingApproval?.causalStepId) return
    const note = guidance.trim().slice(0, 500)
    const adapter = connected?.adapter
    if (!slot || !note) return
    for (const handler of commandHandlers) if (handler.adjust?.(approvalId, note)) return
    const result = adapter?.adjustDecision ? await adapter.adjustDecision(approvalId, note, { actor: 'desk' }) :
      await adapter?.abort(slot.id, { approvalId, guidance: note, actor: 'desk' })
    if (slot.source === 't3') queueGovernance(state, {
      ...slotEvent(state, slot, 'decision_adjusted'), guidance: note,
      dispatchedToThread: result?.dispatchedToThread ?? false, status: result?.status ?? 'unconfirmed',
    })
    remember(adjustmentNotes, attentionKey(slot, state.dataSource), result?.message ? note + ' · ' + result.message : note)
    set(current => projectSessions(current, current.logicalSessions.map(item =>
      attentionKey(item, current.dataSource) === attentionKey(slot, state.dataSource)
        ? { ...item, adjustmentNote: adjustmentNotes.get(attentionKey(slot, state.dataSource)) } : item), current.sessionLogs, Date.now()))
    return result ?? undefined
  },
  amendIntentContract: async (index, scope, expectedSessionId) => {
    const state = get()
    const slot = expectedSessionId === undefined ? state.slots[index] :
      state.logicalSessions.find(session => session.id === expectedSessionId)
    if (!slot || !occupied(slot)) throw new Error('The selected session is unavailable.')
    if (slot.readOnly) throw new Error('This session is read only.')
    const key = attentionKey(slot, state.dataSource)
    const adapter = connected?.adapter
    if (state.dataSource !== 'mock' && selectBridgeEndpoint(state) && adapter?.putAttentionContract) {
      const result = await adapter.putAttentionContract(key, scope)
      if (connected?.adapter === adapter) installContract(result.contract, result.reevaluated)
      return
    }
    if (slot.source === 'bridge') throw new Error('Reconnect the Local Bridge to save this contract.')
    if (state.dataSource !== 'mock') throw new Error('Connect the Local Bridge to save a persistent intent contract.')
    installContract(amendLocalContract(key, slot.intentContract, scope, Date.now()))
  },
  setIntentScope: (index, scope) => { void get().amendIntentContract(index, scope).catch(() => {}) },
  pause: slotId => {
    if (!get().logicalSessions.some(slot => slot.id === slotId && slot.readOnly)) connected?.adapter.pause(slotId)
  },
  abort: slotId => {
    if (get().logicalSessions.some(slot => slot.id === slotId && slot.readOnly)) return
    for (const handler of commandHandlers) if (handler.abort?.(slotId)) return
    const state = get()
    const slot = state.logicalSessions.find(item => item.id === slotId)
    if (state.dataSource === 'mock' && slot?.pendingApproval?.causalStepId) {
      settleMockRollback(slot.pendingApproval.id, false)
      return
    }
    const result = connected?.adapter.abort(slotId, { approvalId: slot?.pendingApproval?.id, actor: 'desk' })
    if (slot?.source === 't3' && result) void result.then(outcome => {
      if (outcome.status === 'forwarded') queueGovernance(state, slotEvent(state, slot, 'decision_aborted'))
    }, () => {})
  },
}))

export function stageVisible(desk: DeskState) {
  return !desk.isStageHibernated && !desk.documentHidden && !desk.stageCovered &&
    !desk.peripheralMode && !desk.workbenchOpen && !desk.compactMode
}

export function canUseViewport(desk: DeskState) {
  return stageVisible(desk) && desk.dataSource !== 'mock' && desk.activeSources.bridge && !desk.localInteraction &&
    !desk.armedApprovalId && !desk.reviewingRollbackApprovalId && !desk.reviewedDecision &&
    !desk.inspectedCausalStepId && desk.briefingSince === null
}

// Only viewport fields change. Never call the local inspection / approval setters here.
export function endRemoteView(restore = true) {
  const view = useDeskStore.getState().remoteView
  if (!view) return false
  useDeskStore.setState({ remoteView:null, ...(restore && view.baseline && {cameraFocus:view.baseline}) })
  return true
}

export function takeLocalControl(active: boolean) {
  if (active) endRemoteView()
  if (useDeskStore.getState().localInteraction !== active) useDeskStore.setState({localInteraction:active})
}

export function receiveRemoteOffer(frame: RemoteOffer, now = performance.now()) {
  const desk = useDeskStore.getState()
  const prior = desk.remoteView
  if (!canUseViewport(desk)) return false
  if (prior && (frame.sessionId !== prior.sessionId || now >= prior.deadline)) return false
  if (prior?.state === 'active' || (prior && frame.state === 'pending')) return true
  if (frame.state === 'active' && !prior?.accepting) return false
  useDeskStore.setState({remoteView:{
    state:frame.state, sessionId:frame.sessionId, verificationCode:frame.verificationCode,
    deviceLabel:frame.deviceLabel, appliedSeq:0, accepting:false, deadline:now+frame.remainingSeconds*1000,
    ...(frame.state === 'active' && {baseline:desk.cameraFocus,cursor:{x:500,y:500}}),
  }})
  return true
}

export function applyRemoteViewport(frame: ViewportInput, now = performance.now()) {
  const state = useDeskStore.getState()
  const view = state.remoteView
  if (!view || view.state !== 'active' || view.sessionId !== frame.sessionId || frame.seq <= view.appliedSeq) return
  if (!canUseViewport(state) || now >= view.deadline) { endRemoteView(); return }
  useDeskStore.setState({
    remoteView:{...view, appliedSeq:frame.seq, ...('cursor' in frame && {cursor:frame.cursor})},
    ...('activeSlotIndex' in frame && {activeSlotIndex:frame.activeSlotIndex}),
    ...('cameraFocus' in frame && {cameraFocus:frame.cameraFocus}),
  })
}

// Never substitute the slot under the pointer for the decision reviewed by the user.
export function decideVeyra(target: VeyraTarget, action: VeyraAction): Promise<VeyraOutcome> {
  const state = useDeskStore.getState()
  const slot = state.slots[state.activeSlotIndex]
  if (!sameTarget(target, decisionTarget(slot))) return Promise.resolve('stale')
  if (!slot.veyra?.task.decision?.allowedActions.includes(action)) return Promise.resolve('forbidden')
  const desk: ProjectionAdapter | undefined = connected?.adapter
  return desk?.decideVeyra?.(target, action) ?? Promise.resolve('unavailable')
}

function openMockRollback(state: DeskState, step: ExecutionStep): CausalRollbackReceipt {
  const slot = state.slots.find(item => attentionKey(item, state.dataSource) === step.sessionKey)
  if (!slot || (slot.status !== 'IDLE' && slot.status !== 'COMPLETED')) {
    throw new Error('Choose an available slot before requesting the rollback.')
  }
  const timestamp = Date.now()
  const approvalId = 'mock-rollback:' + step.stepId
  const decisionCard: DecisionCard = {
    id: approvalId, slotIndex: slot.slotIndex, provider: slot.provider, source: 'mock', projectLabel: slot.name,
    timestamp, headline: 'Roll back invalidated step?', rationale: step.causalReason ?? 'The execution needs causal review.',
    impact: step.touchedPaths.join(', '), evidence: step.summary, intentStatus: 'high_risk',
    intentReason: step.causalReason ?? 'The recorded contract or context changed.', recommendedAction: 'inspect',
    recommendation: 'Review the target paths. Confirm with the Orange Key to simulate the rollback.',
    rawCommand: '', contractVersion: slot.intentContract?.version ?? step.contractVersion,
  }
  mockRollbackSlot = { approvalId, slot }
  applyDeskEvent({ type: 'slot.updated', slotIndex: slot.slotIndex, sessionId: slot.id, patch: {
    status: 'NEEDS_APPROVAL', lastLog: 'Rollback awaiting the Orange Key.', pendingApproval: {
      id: approvalId, summary: decisionCard.headline, command: '', decisionCard,
      causalStepId: step.stepId, deskOnly: true, requestedAt: timestamp,
    },
  } })
  return { stepId: step.stepId, approvalId, slotId: slot.id, decisionCard }
}

function settleMockRollback(approvalId: string, approve: boolean) {
  const state = useDeskStore.getState()
  const original = mockRollbackSlot
  if (state.dataSource !== 'mock' || original?.approvalId !== approvalId) return
  const current = state.logicalSessions.find(session => session.pendingApproval?.id === approvalId)
  if (!current) return
  mockRollbackSlot = undefined
  const step = state.causalDesk.steps.find(item => item.stepId === current.pendingApproval?.causalStepId)
  const rolledBack = approve && step && needsCausalReview(step)
  if (rolledBack) useDeskStore.setState({ causalDesk: { ...state.causalDesk, steps: state.causalDesk.steps.map(item => item === step ? {
    ...step, status: 'rolled_back', resolvedAt: Date.now(), resolutionNote: 'Showcase rollback confirmed on the Orange Key.',
  } : item) } })
  applyDeskEvent({ type: 'slot.updated', slotIndex: current.slotIndex, sessionId: current.id, patch: {
    status: original.slot.status, progress: original.slot.progress,
    lastLog: rolledBack ? 'Showcase rollback completed.' : 'Rollback request closed.',
  } })
}

useDeskStore.subscribe((state, previous) => {
  if (state.attentionContract.posture !== previous.attentionContract.posture ||
      shieldsAttention(state.focus, state.attentionContract) !== shieldsAttention(previous.focus, previous.attentionContract)) {
    refreshAttention(Date.now())
  }
  if (state.focus.phase === previous.focus.phase && state.dataSource === previous.dataSource) return
  const now = Date.now()
  const focusStartedAt = Date.parse(state.focus.startedAt ?? '')
  const focusSince = Number.isFinite(focusStartedAt) ? Math.min(focusStartedAt, now) : now
  if (state.dataSource !== previous.dataSource) {
    useDeskStore.setState({ briefingFocusSince: state.focus.phase === 'idle' ? null : focusSince })
    return
  }
  if (previous.focus.phase === 'idle') {
    useDeskStore.setState({ briefingFocusSince: focusSince })
  }
  if (state.dataSource !== 'bridge') {
    installAttentionPosture(coupleAttentionContractToFocus(state.attentionContract, previous.focus, state.focus, now))
  }
  if (state.focus.phase !== 'idle' || state.briefingFocusSince === null) return
  const since = state.briefingFocusSince
  const away = state.briefingDeferredSince
  useDeskStore.setState({ briefingFocusSince: null, briefingDeferredSince: null })
  if (openAfterFocus(since, away, now)) return
  if (selectBridgeEndpoint(state)) {
    void hydrateAttention().then(() => {
      const current = useDeskStore.getState()
      if (current.focus.phase === 'idle' && current.dataSource === state.dataSource && current.bridgeUrl === state.bridgeUrl) {
        openAfterFocus(since, away, now)
      }
    })
  }
})

function openAfterFocus(since: number, away: number | null, now: number) {
  const state = useDeskStore.getState()
  if (state.briefingSince !== null) return true
  const buffered = state.attentionLedger.some(event =>
    event.unread && event.status === 'deferred_by_focus' && event.timestamp >= since)
  const openedSince = buffered && away !== null ? Math.min(since, away) : buffered ? since : away
  if (openedSince === null) return false
  useDeskStore.setState({ briefingSince: openedSince,
    reunionContext: { reason: openedSince === since && buffered ? 'focus' : 'away', elapsedMs: Math.max(0, now - openedSince) } })
  return true
}

function installAttentionPosture(contract: AttentionContract, remote = false) {
  const state = useDeskStore.getState()
  const previous = state.attentionContract
  if (contract === previous || (remote && (state.dataSource !== 'bridge' ||
      (state.attentionContractFromBridge && contract.updatedAt < previous.updatedAt)))) return
  if (!remote && state.dataSource !== 'bridge') {
    try { localStorage.setItem(contractPreference + state.dataSource, JSON.stringify(contract)) } catch { /* Storage can be disabled. */ }
  }
  useDeskStore.setState({ attentionContract: contract, attentionContractFromBridge: remote })
  if (previous.posture !== 'away' || contract.posture === 'away' || contract.previousPostureBeforeFocus === 'away') return
  const since = previous.postureEnteredAt
  const latestAt = Math.max(Date.now(), contract.postureEnteredAt)
  const show = () => {
    const current = useDeskStore.getState()
    if (current.dataSource !== state.dataSource || current.bridgeUrl !== state.bridgeUrl ||
        current.attentionContract.posture === 'away' || current.attentionContract.postureEnteredAt !== contract.postureEnteredAt ||
        current.briefingSince !== null || !current.attentionLedger.some(event => event.unread && event.whileAway && event.timestamp >= since)) return false
    useDeskStore.setState({ briefingSince: since, reunionContext: { reason: 'away', elapsedMs: Math.max(0, latestAt - since) } })
    return true
  }
  if (!show() && remote && selectBridgeEndpoint(state)) void hydrateAttention().then(show)
}

export function selectVisibleDecisions(state: Pick<DeskState, 'logicalSessions' | 'dataSource' | 'attentionContract' | 'focus' | 'oledNow'>) {
  const contract = selectEffectiveAttentionContract(state)
  return state.logicalSessions.filter(slot => canSurfaceApproval(slot, state.focus, state.oledNow, contract))
}

export function selectOverviewDecision(state: Pick<DeskState, 'logicalSessions' | 'dataSource' | 'attentionContract' | 'focus' | 'oledNow' |
  'reviewedDecision' | 'slots' | 'activeSlotIndex'>, visible = selectVisibleDecisions(state)) {
  const request = state.reviewedDecision
  const active = state.slots[state.activeSlotIndex]
  if (request && request.activeSessionId === active.id) {
    const reviewed = state.logicalSessions.find(slot => slot.pendingApproval?.id === request.approvalId)
    if (reviewed) return reviewed
  }
  const selected = visible.find(slot => slot.id === active.id)
  return selected ?? visible[0]
}

function changePin(id: string, pin: boolean, index?: SlotIndex) {
  useDeskStore.setState(state => {
    const session = state.logicalSessions.find(slot => slot.id === id)
    if (!session) return state
    const pins = new Map(state.pins)
    const key = attentionKey(session, state.dataSource)
    if (!pin) pins.delete(key)
    else {
      const weakest = [...state.logicalSessions].reverse().find(slot =>
        slot.physicalSlotIndex !== undefined && slot.pinnedSlotIndex === undefined)
      const preferred = index ?? session.physicalSlotIndex ?? state.slots.find(slot => !occupied(slot))?.slotIndex ?? weakest?.physicalSlotIndex
      if (preferred === undefined || [...pins].some(([other, slot]) => other !== key && slot === preferred)) return state
      pins.set(key, preferred)
    }
    return projectSessions({ ...state, pins }, state.logicalSessions, state.sessionLogs, Date.now())
  })
}

function openAfterAway(state: DeskState, since: number, now: number) {
  return shieldsAttention(state.focus) ? { briefingDeferredSince: since } : state.briefingSince !== null ? {} : {
    briefingSince: since, reunionContext: { reason: 'away' as const, elapsedMs: Math.max(0, now - since) },
  }
}

function installContracts(entries: Array<{ contract: IntentContract; reevaluated?: DecisionCard[] }>) {
  useDeskStore.setState(state => {
    const contracts = new Map(state.intentContracts)
    const cards = new Map<string, DecisionCard[]>()
    for (const { contract, reevaluated } of entries) {
      if ((contracts.get(contract.sessionKey)?.version ?? 0) > contract.version) continue
      contracts.set(contract.sessionKey, contract)
      if (reevaluated?.length) cards.set(contract.sessionKey, reevaluated)
    }
    const nextState = { ...state, intentContracts: contracts }
    const now = Date.now()
    const next = state.logicalSessions.map(slot => {
      const key = attentionKey(slot, state.dataSource)
      const card = cards.get(key)?.find(item => item.id === (slot.upstreamApprovalId ?? slot.pendingApproval?.id))
      const newContract = contracts.get(key)
      const pendingApproval = slot.pendingApproval
      const needsFirstEvaluation = !slot.intentContract && newContract && !card && pendingApproval && !pendingApproval.causalStepId
      return withLocalAttention(needsFirstEvaluation ? { ...slot, pendingApproval: {
        ...pendingApproval, diff: pendingApproval.diff ?? pendingApproval.decisionCard?.diffPreview, decisionCard: undefined,
      } } : slot, nextState, slot, now, card)
    })
    let causalDesk = state.causalDesk
    if (state.dataSource === 'mock') {
      let steps = causalDesk.steps
      for (const { contract } of entries) {
        if (contracts.get(contract.sessionKey) === contract) steps = sweepCausalConsistency(steps, contract)
      }
      if (steps !== causalDesk.steps) causalDesk = { ...causalDesk, steps }
    }
    return { ...projectSessions(nextState, next, state.sessionLogs, now), intentContracts: contracts, causalDesk }
  })
}

function installContract(contract: IntentContract, reevaluated?: DecisionCard[]) {
  installContracts([{ contract, reevaluated }])
}

const governanceQueue = new Map<string, QueuedGovernance>()
let governanceSerial = 0
let flushing: Promise<void> | undefined

function restoreOutbox() {
  for (const entry of readAttentionOutbox()) {
    if (!governanceQueue.has(entry.event.id)) governanceQueue.set(entry.event.id, entry)
  }
  while (governanceQueue.size > LEDGER_LIMIT) governanceQueue.delete(governanceQueue.keys().next().value!)
}

function slotEvent(state: DeskState, slot: AgentSlot, type: GovernanceEvent['type'], timestamp = Date.now()): GovernanceEvent {
  return {
    type, timestamp, source: slot.source === 'veyra' ? undefined : slot.source ?? state.dataSource,
    actor: 'desk', sessionKey: attentionKey(slot, state.dataSource),
    projectId: slot.id, projectLabel: slot.name, provider: slot.provider, summary: slot.pendingApproval?.summary || slot.lastLog,
    approvalId: slot.upstreamApprovalId ?? slot.pendingApproval?.id,
    whileAway: state.attentionContract.posture === 'away' || state.briefingAwaySince !== null,
    intentStatus: slot.pendingApproval?.decisionCard?.intentStatus, contractVersion: slot.pendingApproval?.decisionCard?.contractVersion,
  }
}

function queueGovernance(state: DeskState, event: GovernanceEvent) {
  if (state.dataSource === 'mock') return
  restoreOutbox()
  const id = event.id ?? 'desk:' + (globalThis.crypto?.randomUUID?.() ?? event.timestamp + ':' + ++governanceSerial)
  if (governanceQueue.size >= LEDGER_LIMIT) governanceQueue.delete(governanceQueue.keys().next().value!)
  governanceQueue.set(id, { endpoint: state.bridgeUrl, event: { ...event, id } })
  saveAttentionOutbox(governanceQueue.values())
  void flushGovernance()
}

function flushGovernance() {
  if (flushing) return flushing
  const state = useDeskStore.getState()
  const endpoint = selectBridgeEndpoint(state)
  const adapter = connected?.adapter
  if (!endpoint || !adapter?.appendAttentionLedger || !governanceQueue.size) return
  flushing = (async () => {
    for (const [id, item] of governanceQueue) {
      if (connected?.adapter !== adapter || selectBridgeEndpoint(useDeskStore.getState()) !== endpoint) break
      if (item.endpoint !== endpoint) continue
      try {
        await adapter.appendAttentionLedger!(item.event)
        governanceQueue.delete(id)
        saveAttentionOutbox(governanceQueue.values())
      } catch { break } // Retain failed appends for the next connection or restore.
    }
  })().finally(() => { flushing = undefined })
  return flushing
}

function mergeGovernance(events: GovernanceEvent[]) {
  if (!events.length) return
  let acknowledgedAt = 0
  try { acknowledgedAt = Number(localStorage.getItem(briefingAckPreference)) || 0 } catch { /* Storage can be disabled. */ }
  useDeskStore.setState(state => {
    if (state.dataSource === 'mock') return state
    const projects = new Map(state.logicalSessions.map(slot => [attentionKey(slot, state.dataSource), slot]))
    const updates = briefingEvents(events.map(event => {
      const slot = event.sessionKey && projects.get(event.sessionKey)
      return slot ? { ...event, projectId: slot.id, approvalId: event.approvalId === slot.upstreamApprovalId ?
        slot.pendingApproval?.id : event.approvalId } : { ...event, projectId: event.sessionKey ?? event.projectId }
    }), acknowledgedAt)
    if (!updates.length) return state
    const merged = new Map(state.attentionLedger.map(event => [event.id, event]))
    for (const update of updates) {
      if (!merged.has(update.id)) merged.set(update.id, update)
    }
    return briefingLedgerPatch([...merged.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-LEDGER_LIMIT))
  })
}

export async function hydrateAttention() {
  const state = useDeskStore.getState()
  const endpoint = selectBridgeEndpoint(state)
  const adapter = connected?.adapter
  if (!endpoint || !adapter) return
  restoreOutbox()
  const stillActive = () => connected?.adapter === adapter && selectBridgeEndpoint(useDeskStore.getState()) === endpoint
  await Promise.allSettled([
    adapter.getHumanAttentionContract?.().then(contract => {
      if (stillActive()) installAttentionPosture(contract, true)
    }),
    adapter.getAttentionContracts?.().then(contracts => {
      if (stillActive()) installContracts(contracts.map(contract => ({ contract })))
    }),
    adapter.getAttentionLedger?.({ limit: LEDGER_LIMIT }).then(page => {
      if (stillActive()) mergeGovernance(page.events)
    }),
    adapter.getCausalState?.().then(snapshot => {
      if (stillActive() && useDeskStore.getState().causalDesk === state.causalDesk) useDeskStore.setState({ causalDesk: snapshot })
    }),
    flushGovernance(),
  ])
}

function persistBriefingChanges(state: DeskState, attentionLedger: AttentionEvent[]) {
  if (attentionLedger === state.attentionLedger || state.dataSource === 'mock') return
  const existing = new Set(state.attentionLedger.map(event => event.id))
  const byId = new Map(useDeskStore.getState().logicalSessions.map(slot => [slot.id, slot]))
  for (const event of attentionLedger) {
    if (existing.has(event.id)) continue
    const slot = byId.get(event.projectId)
    const source = slot?.source ?? state.dataSource
    const type = event.status === 'deferred_by_focus' ? 'shield_deferred' : event.status === 'completed' ? 'task_completed' :
      event.status === 'needs_decision' ? 'approval_requested' : null
    if (!type || source === 'veyra' || (slot && source === 'bridge')) continue
    const item: GovernanceEvent = {
      ...(slot && slotEvent(state, slot, type, event.timestamp)),
      id: event.id, type, timestamp: event.timestamp, projectId: event.projectId, projectLabel: event.projectLabel,
      provider: event.provider, summary: event.summary, whileAway: event.whileAway, status: event.deferredStatus,
    }
    queueGovernance(state, item)
    if (source === 't3' && event.deferredStatus === 'needs_decision') queueGovernance(state, {
      ...item, id: event.id + ':requested', type: 'approval_requested',
    })
  }
}

let lastAttentionRefresh = -1
function refreshAttention(now: number) {
  lastAttentionRefresh = now
  useDeskStore.setState(state => {
    if (!state.logicalSessions.length) return state
    return { ...projectSessions(state, state.logicalSessions, state.sessionLogs, now), oledNow: now }
  })
}

async function issueFocus(command: FocusCommand) {
  const adapter = connected?.adapter
  const state = useDeskStore.getState()
  useDeskStore.setState({ focusError: null })
  try {
    if (state.dataSource !== 'bridge') {
      useDeskStore.setState({ focus: reduceFocus(state.focus, command, Date.now()) })
      return
    }
    if (!adapter?.focusCommand) throw new Error('Connect the Local Bridge to control this timer.')
    const next = await adapter.focusCommand(command)
    applyRemoteFocus(adapter, next)
  } catch (error) {
    if (adapter === connected?.adapter) useDeskStore.setState({ focusError: error instanceof Error ? error.message : 'Focus control failed.' })
  }
}

export function applyRemoteFocus(adapter: DeskAdapter, focus: FocusState) {
  const current = useDeskStore.getState()
  if (connected?.adapter !== adapter || current.dataSource !== 'bridge') return
  if (focus.serverTime && current.focus.serverTime && focus.serverTime < current.focus.serverTime) return
  const now = Date.now()
  useDeskStore.setState({ focus: refreshFocusRemaining(focus, now) })
}

export function tickDeskFocus() {
  const state = useDeskStore.getState()
  const now = Date.now()
  if (state.focus.endsAt !== null) {
    const focus = state.dataSource === 'bridge' ? refreshFocusRemaining(state.focus, now) : reduceFocus(state.focus, { type: 'tick' }, now)
    if (focus !== state.focus) useDeskStore.setState({ focus })
  }
  if (now - lastAttentionRefresh >= 1_000 && (state.logicalSessions.length > 4 ||
      state.logicalSessions.some(slot => slot.pendingApproval))) refreshAttention(now)
}

export function registerDeskCommands(handler: DeskCommandHandler) {
  commandHandlers.add(handler)
  return () => { commandHandlers.delete(handler) }
}

export function applyDeskEvent(event: DeskEvent) {
  if (event.type === 'governance.causal') {
    useDeskStore.setState({ causalDesk: event.snapshot })
    return
  }
  if (event.type === 'attention.posture') {
    installAttentionPosture(event.contract, true)
    return
  }
  if (event.type === 'attention.contract') {
    installContract(event.contract, event.reevaluated)
    return
  }
  if (event.type === 'attention.ledger') {
    mergeGovernance([event.event])
    return
  }
  const before = useDeskStore.getState()
  useDeskStore.setState(state => {
    const now = Date.now()
    const project = (slots: AgentSlot[], logs: LogEntry[]) => {
      const view = projectSessions(state, slots, logs, now)
      const targets = new Map(view.logicalSessions.map(slot => [attentionKey(slot, state.dataSource), slot]))
      let remapped = false
      const ledger = state.attentionLedger.map(entry => {
        const slot = entry.sessionKey && targets.get(entry.sessionKey)
        if (!slot) return entry
        const approvalId = slot.upstreamApprovalId === entry.approvalId ? slot.pendingApproval?.id : entry.approvalId
        if (slot.id === entry.projectId && approvalId === entry.approvalId) return entry
        remapped = true
        return { ...entry, projectId: slot.id, approvalId }
      })
      const contract = selectEffectiveAttentionContract(state)
      const bridgeOwnsLedger = state.attentionContractFromBridge
      const observed = view.logicalSessions.filter(slot => !slot.readOnly && (!bridgeOwnsLedger || slot.source !== 'bridge'))
      let next = recordSlotAttention(remapped ? ledger : state.attentionLedger, state.logicalSessions, observed,
        state.focus, state.briefingAwaySince, now, contract)
      if (bridgeOwnsLedger && state.briefingAwaySince !== null && contract.posture !== 'away') {
        next = recordSlotAttention(next, state.logicalSessions, view.logicalSessions.filter(slot => slot.source === 'bridge'),
          false, state.briefingAwaySince, now)
      }
      return { ...view, ...briefingLedgerPatch(next) }
    }
    switch (event.type) {
      case 'session.started':
        mockRollbackSlot = undefined
        return {
          demoRunning: true, peripheralShowcasePosture: undefined, startedAt: event.time ?? now, pausedSlotIds: [], logs: [], sessionLogs: [],
          ...briefingLedgerPatch([]), briefingSince: null, briefingDeferredSince: null, reunionContext: null,
          cameraFocus: 'overview', reviewedDecision: null, armedApprovalId: null,
          causalDesk: emptyCausalDesk, inspectedCausalStepId: undefined,
        }
      case 'session.ended':
        mockRollbackSlot = undefined
        return {
          ...projectSessions(state, [], [], now), demoRunning: false, peripheralShowcasePosture: undefined, startedAt: null, pausedSlotIds: [],
          ...briefingLedgerPatch([]), briefingSince: null, briefingDeferredSince: null, reunionContext: null,
          cameraFocus: 'overview', reviewedDecision: null, armedApprovalId: null,
          causalDesk: emptyCausalDesk, inspectedCausalStepId: undefined,
        }
      case 'slots.snapshot': {
        const previous = new Map(state.logicalSessions.map(slot => [attentionKey(slot, state.dataSource), slot]))
        const slots = event.slots.filter(occupied).map(slot =>
          withLocalAttention(slot, state, previous.get(attentionKey(slot, state.dataSource)), now))
        return { ...project(slots, event.logs?.slice(-120) ?? []), pausedSlotIds: event.pausedSlotIds ?? [] }
      }
      case 'slot.paused': {
        const id = state.slots[event.slotIndex].id
        const ids = state.pausedSlotIds.filter(value => value !== id)
        return { pausedSlotIds: event.paused ? [...ids, id] : ids }
      }
      case 'slot.updated': {
        const { patch, slotIndex } = event
        const currentId = event.sessionId ?? state.slots[slotIndex].id
        const previous = state.logicalSessions.find(slot => slot.id === currentId) ?? emptySlot(slotIndex)
        const replaced = patch.id !== undefined && patch.id !== previous.id
        const next = { ...(replaced ? emptySlot(slotIndex) : previous), ...patch }
        if (next.status !== 'NEEDS_APPROVAL') next.pendingApproval = undefined
        if (next.status !== 'CODING' && next.status !== 'NEEDS_APPROVAL') next.diff = undefined
        const slots = state.logicalSessions.filter(slot => slot.id !== previous.id && slot.id !== next.id)
        const candidates: AgentSlot[] = occupied(next) ? [...slots, withLocalAttention(next, state, previous, now)] : slots
        let pausedSlotIds = state.pausedSlotIds
        if (replaced || event.paused !== undefined) {
          pausedSlotIds = pausedSlotIds.filter(id => id !== previous.id && id !== next.id)
          if (event.paused) pausedSlotIds.push(next.id)
        }
        let logs = replaced ? state.sessionLogs.filter(entry => entry.sessionId !== previous.id) : state.sessionLogs
        const entry = event.entry === undefined && patch.lastLog
          ? { id: String(++logId), slotIndex, time: now, message: patch.lastLog }
          : event.entry
        if (entry) logs = [...logs.slice(-119), { ...entry, sessionId: next.id }]
        return { ...project(candidates, logs), pausedSlotIds }
      }
    }
  })
  persistBriefingChanges(before, useDeskStore.getState().attentionLedger)
}

export function resetDeskSession() {
  endRemoteView()
  mockRollbackSlot = undefined
  useDeskStore.setState({
    queuedCount: 0, activeProviders: [], ...briefingLedgerPatch([]), briefingSince: null, briefingDeferredSince: null,
    reunionContext: null, reviewedDecision: null,
    causalDesk: emptyCausalDesk, inspectedCausalStepId: undefined,
    slots: indices.map(emptySlot), logicalSessions: [], physicalAssignment: [], pins: new Map(), intentContracts: new Map(),
    activeSlotIndex: 0, armedApprovalId: null, demoRunning: false, peripheralShowcasePosture: undefined,
    reviewingRollbackApprovalId: undefined,
    startedAt: null, pausedSlotIds: [], logs: [], sessionLogs: [],
  })
}

/** Own the active command transport for the lifetime of the app mounting it. */
export function connectDeskAdapter(adapter: DeskAdapter, runDemo?: () => void, stopDemo?: () => void): () => void {
  connected?.adapter.disconnect()
  const session = { adapter, runDemo, stopDemo }
  connected = session
  resetDeskSession()
  try {
    adapter.connect()
  } catch (error) {
    connected = null
    adapter.disconnect()
    resetDeskSession()
    throw error
  }
  return () => {
    if (session !== connected) return
    connected = null
    adapter.disconnect()
    resetDeskSession()
  }
}
