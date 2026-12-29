import { emptySlot } from '../deskStore'
import { projectVeyra, type ProjectionAdapter } from './veyraAdapter'
import type { VeyraAction, VeyraTarget, VeyraOutcome } from '../../../bridge/veyraSchema.mjs'
import type { IntentScope } from '../attention/decisionEngine'
import type { AttentionLedgerQuery, GovernanceEvent } from '../attention/attentionLedger'
import type { AttentionContractPatch } from '../attention/attentionContract'
import type { FocusState } from '../focusState'
import type {
  AbortOptions, ActiveSources, AgentSlot, ConnectionSettings, ConnectionStatus, DeskAdapter, DeskEvent, LiveSource, LogEntry, SlotIndex, SourceConnections,
} from '../types'

const sources: LiveSource[] = ['bridge', 't3']
const indices: SlotIndex[] = [0, 1, 2, 3]
const idle = { status: 'idle' as const, error: null }

type LeaseSummary = { queuedCount: number; activeProviders: string[] }
export interface SourceAdapterSink {
  projection?(snapshot: unknown, capabilities?: string[]): void
  event(event: DeskEvent): void
  focus(state: FocusState): void
  leases(summary: LeaseSummary): void
  report(status: ConnectionStatus, error?: string): void
}
export type SourceAdapterFactory = (source: LiveSource, settings: ConnectionSettings, sink: SourceAdapterSink) => DeskAdapter

interface Channel {
  adapter?: ProjectionAdapter
  settings: ConnectionSettings
  status: ConnectionStatus
  error: string | null
  slots: AgentSlot[]
  logs: LogEntry[]
  paused: Set<string>
}
interface Assignment { source: LiveSource; channel: Channel; slot: AgentSlot }
const defaultLeases: LeaseSummary = { queuedCount: 0, activeProviders: [] }
const identity = (source: LiveSource, slot: AgentSlot) => JSON.stringify([source, slot.id])
const occupied = (slot: AgentSlot) => slot.status !== 'IDLE' || slot.id !== 'slot-' + slot.slotIndex ||
  slot.provider !== 'Local' || slot.name !== 'Slot ' + (slot.slotIndex + 1)

export class MultiSourceAggregator implements DeskAdapter {
  private channels = new Map<LiveSource, Channel>()
  private slots = new Map<string, Assignment>()
  private approvals = new Map<string, Assignment>()
  private mirrors: AgentSlot[] = []
  private combined = false
  private active = false
  private logId = 0

  constructor(private readonly createAdapter: SourceAdapterFactory, private readonly output: {
    event: SourceAdapterSink['event'],
    focus: SourceAdapterSink['focus'],
    leases: SourceAdapterSink['leases'],
    report(connections: SourceConnections): void,
  }) {}

  connect() { this.active = true }

  configure(activeSources: ActiveSources, settings: ConnectionSettings, restart?: LiveSource | 'all') {
    if (!this.active) return
    this.combined ||= activeSources.bridge && activeSources.t3
    for (const source of sources) {
      const previous = this.channels.get(source)
      const endpointChanged = previous && (source === 'bridge' ? previous.settings.bridgeUrl !== settings.bridgeUrl :
        previous.settings.t3Url !== settings.t3Url || previous.settings.t3Token !== settings.t3Token)
      if (previous && (!activeSources[source] || endpointChanged || restart === source || restart === 'all')) this.remove(source, previous)
      if (activeSources[source] && !this.channels.has(source)) this.add(source, settings)
    }
    this.publish()
    this.report()
  }

  disconnect() {
    this.active = false
    for (const [source, channel] of this.channels) this.remove(source, channel)
    this.slots.clear()
    this.approvals.clear()
    this.combined = false
  }

  decideVeyra(target: VeyraTarget, action: VeyraAction): Promise<VeyraOutcome> {
    return this.channels.get('bridge')?.adapter?.decideVeyra?.(target,action) ?? Promise.resolve('unavailable')
  }

  approve(id: string) {
    const owner = this.approvals.get(id)
    if (owner?.slot.pendingApproval) return owner.channel.adapter?.approve(owner.slot.pendingApproval.id, owner.slot.id)
  }

  approvePhysical(id: string, slotId?: string) {
    const owner = this.approvals.get(id)
    if (!owner?.slot.pendingApproval || (slotId !== undefined && this.slots.get(slotId) !== owner)) return
    return owner.channel.adapter?.approvePhysical?.(owner.slot.pendingApproval.id, owner.slot.id)
  }

  pause(id: string) {
    const owner = this.slots.get(id)
    if (owner) owner.channel.adapter?.pause(owner.slot.id)
  }

  abort(id: string, options?: AbortOptions) {
    const owner = this.slots.get(id)
    if (!owner) return
    if (options?.approvalId !== undefined && this.approvals.get(options.approvalId) !== owner) return
    return owner.channel.adapter?.abort(owner.slot.id, { ...options, approvalId: owner.slot.pendingApproval?.id })
  }

  adjustDecision(approvalId: string, guidance: string, target?: AbortOptions) {
    const owner = this.approvals.get(approvalId)
    const upstreamApprovalId = owner?.slot.pendingApproval?.id
    const adapter = owner?.channel.adapter
    if (!owner || !adapter || !upstreamApprovalId) return Promise.resolve({
      status: 'stale' as const, dispatchedToThread: false, message: 'This approval is no longer available on its source.',
    })
    return adapter.adjustDecision
      ? adapter.adjustDecision(upstreamApprovalId, guidance, { actor: target?.actor, sessionId: owner.slot.id })
      : adapter.abort(owner.slot.id, { ...target, approvalId: upstreamApprovalId, guidance })
  }

  setIntentScope(id: string, scope: IntentScope) {
    const owner = this.slots.get(id)
    if (owner) owner.channel.adapter?.setIntentScope?.(owner.slot.id, scope)
  }

  focusCommand(command: Parameters<NonNullable<DeskAdapter['focusCommand']>>[0]) {
    const bridge = this.channels.get('bridge')?.adapter
    return bridge?.focusCommand?.(command) ?? Promise.reject(new Error('Connect the Local Bridge to control this timer.'))
  }

  getAttentionContracts() {
    return this.channels.get('bridge')?.adapter?.getAttentionContracts?.() ??
      Promise.reject(new Error('The Local Bridge is unavailable.'))
  }

  getHumanAttentionContract() {
    return this.channels.get('bridge')?.adapter?.getHumanAttentionContract?.() ??
      Promise.reject(new Error('The Local Bridge is unavailable.'))
  }

  putHumanAttentionContract(patch: AttentionContractPatch) {
    return this.channels.get('bridge')?.adapter?.putHumanAttentionContract?.(patch) ??
      Promise.reject(new Error('The Local Bridge is unavailable.'))
  }

  putAttentionContract(sessionKey: string, scope: IntentScope) {
    return this.channels.get('bridge')?.adapter?.putAttentionContract?.(sessionKey, scope) ??
      Promise.reject(new Error('The Local Bridge is unavailable.'))
  }

  getAttentionLedger(query?: AttentionLedgerQuery) {
    return this.channels.get('bridge')?.adapter?.getAttentionLedger?.(query) ??
      Promise.reject(new Error('The Local Bridge is unavailable.'))
  }

  appendAttentionLedger(event: GovernanceEvent) {
    return this.channels.get('bridge')?.adapter?.appendAttentionLedger?.(event) ??
      Promise.reject(new Error('The Local Bridge is unavailable.'))
  }

  getCausalState() {
    return this.channels.get('bridge')?.adapter?.getCausalState?.() ?? Promise.reject(new Error('Local Bridge is unavailable.'))
  }

  rescopeCausalStep(stepId: string, note: string) {
    return this.channels.get('bridge')?.adapter?.rescopeCausalStep?.(stepId, note) ?? Promise.reject(new Error('Local Bridge is unavailable.'))
  }

  requestCausalRollback(stepId: string) {
    return this.channels.get('bridge')?.adapter?.requestCausalRollback?.(stepId) ?? Promise.reject(new Error('Local Bridge is unavailable.'))
  }

  recordReunionRecovery(durationMs: number) {
    return this.channels.get('bridge')?.adapter?.recordReunionRecovery?.(durationMs) ?? Promise.resolve()
  }

  private add(source: LiveSource, settings: ConnectionSettings) {
    const channel: Channel = {
      settings, status: 'connecting', error: null, slots: indices.map(emptySlot), logs: [], paused: new Set(),
    }
    this.channels.set(source, channel)
    const current = () => this.active && this.channels.get(source) === channel
    try {
      channel.adapter = this.createAdapter(source, settings, {
        projection: (snapshot, caps) => {
          if (!current() || source !== 'bridge') return
          this.mirrors = projectVeyra(snapshot, caps)
          this.publish()
        },
        event: event => { if (current()) this.receive(channel, event) },
        focus: focus => { if (current() && source === 'bridge') this.output.focus(focus) },
        leases: leases => { if (current() && source === 'bridge') this.output.leases(leases) },
        report: (status, error) => {
          if (!current()) return
          const changed = status !== channel.status
          channel.status = status
          channel.error = error ?? null
          if (changed) this.publish()
          this.report()
        },
      })
      channel.adapter.connect()
    } catch (error) {
      channel.status = 'error'
      channel.error = error instanceof Error ? error.message : 'Could not open the connection. Check the endpoint and reconnect.'
      channel.adapter?.disconnect()
      channel.adapter = undefined
    }
  }

  private remove(source: LiveSource, channel: Channel) {
    if (source === 'bridge') this.mirrors = []
    this.channels.delete(source)
    channel.adapter?.disconnect()
    if (source === 'bridge') this.output.leases(defaultLeases)
  }

  private report() {
    const connection = (source: LiveSource) => {
      const channel = this.channels.get(source)
      return channel ? { status: channel.status, error: channel.error } : idle
    }
    this.output.report({ bridge: connection('bridge'), t3: connection('t3') })
  }

  private receive(channel: Channel, event: DeskEvent) {
    if (event.type === 'slots.snapshot') {
      channel.slots = event.slots
      channel.logs = event.logs?.slice(-120) ?? []
      channel.paused = new Set(event.pausedSlotIds)
    } else if (event.type === 'slot.updated') {
      const index = channel.slots.findIndex(slot => event.sessionId ? slot.id === event.sessionId : slot.slotIndex === event.slotIndex)
      const previous = channel.slots[index] ?? emptySlot(event.slotIndex)
      const replaced = event.patch.id !== undefined && event.patch.id !== previous.id
      const next = { ...(replaced ? emptySlot(event.slotIndex) : previous), ...event.patch }
      if (next.status !== 'NEEDS_APPROVAL') next.pendingApproval = undefined
      if (next.status !== 'CODING' && next.status !== 'NEEDS_APPROVAL') next.diff = undefined
      if (index < 0) channel.slots = [...channel.slots, next]
      else channel.slots[index] = next
      if (replaced || event.paused !== undefined) {
        channel.paused.delete(previous.id)
        channel.paused.delete(next.id)
        if (event.paused) channel.paused.add(next.id)
      }
      if (replaced) channel.logs = channel.logs.filter(entry => entry.slotIndex !== event.slotIndex)
      const entry = event.entry === undefined && event.patch.lastLog
        ? { id: String(++this.logId), slotIndex: event.slotIndex, time: Date.now(), message: event.patch.lastLog } : event.entry
      if (entry) channel.logs = [...channel.logs.slice(-119), entry]
    } else if (event.type === 'slot.paused') {
      const id = channel.slots.find(slot => slot.slotIndex === event.slotIndex)?.id
      if (!id) return
      if (event.paused) channel.paused.add(id)
      else channel.paused.delete(id)
    } else if (event.type === 'attention.contract' || event.type === 'attention.ledger' || event.type === 'attention.posture' ||
        event.type === 'governance.causal') {
      this.output.event(event)
      return
    } else return
    this.publish()
  }

  private publish() {
    // Attaching a read-only source must not renumber pending Bridge approvals.
    // Only namespace a single transport if a native ID actually collides.
    if (!this.combined && this.mirrors.length) {
      const ids = new Set(this.mirrors.map(slot => slot.id))
      this.combined = this.channels.get('bridge')?.slots.some(slot => ids.has(slot.id)) ?? false
    }
    const slots: AgentSlot[] = []
    const logs: LogEntry[] = []
    const pausedSlotIds: string[] = []
    this.slots.clear()
    this.approvals.clear()
    for (const source of sources) {
      const channel = this.channels.get(source)
      if (!channel) continue
      const candidates = channel.slots.filter(occupied)
      const publicIds = new Map<string, string>()
      const upstreamApprovalCounts = new Map<string, number>()
      for (const slot of candidates) if (slot.pendingApproval) {
        const { id } = slot.pendingApproval
        upstreamApprovalCounts.set(id, (upstreamApprovalCounts.get(id) ?? 0) + 1)
      }
      for (const slot of candidates) {
        const id = this.combined ? identity(source, slot) : slot.id
        publicIds.set(slot.id, id)
        const owner = { source, channel, slot }
        this.slots.set(id, owner)
        const upstreamApprovalId = slot.pendingApproval?.id
        const sharedApprovalId = upstreamApprovalId !== undefined && (upstreamApprovalCounts.get(upstreamApprovalId) ?? 0) > 1
        const approvalId = upstreamApprovalId && (this.combined || sharedApprovalId ?
          JSON.stringify([source, slot.id, upstreamApprovalId]) : upstreamApprovalId)
        if (approvalId) this.approvals.set(approvalId, owner)
        const decisionCard = slot.pendingApproval?.decisionCard
        const pendingApproval = approvalId && slot.pendingApproval ? { ...slot.pendingApproval, id: approvalId,
          ...(decisionCard && { decisionCard: { ...decisionCard, id: approvalId, source } }),
        } : undefined
        slots.push({ ...slot, id, pendingApproval, source, sourceLabel: (source === 'bridge' ? 'Bridge' : 'T3') + ' · ' + slot.provider,
          upstreamSlotId: slot.id, upstreamApprovalId })
        if (channel.paused.has(slot.id)) pausedSlotIds.push(id)
      }
      for (const entry of channel.logs) {
        const upstream = entry.sessionId ?? candidates.find(slot => slot.slotIndex === entry.slotIndex)?.id
        const sessionId = upstream && publicIds.get(upstream)
        if (sessionId) logs.push({ ...entry, sessionId, id: this.combined ? JSON.stringify([source, entry.id]) : entry.id })
        else if (!this.combined) logs.push({ ...entry, sessionId: undefined })
      }
    }
    if (this.combined) logs.sort((a, b) => a.time - b.time)
    // Deliberately omit mirrors from this.slots and this.approvals (command routing).
    for (const mirror of this.mirrors) {
      slots.push(mirror)
      if (mirror.veyra?.task.paused) pausedSlotIds.push(mirror.id)
    }
    this.output.event({ type: 'slots.snapshot', slots, logs: logs.slice(-120), pausedSlotIds })
  }
}
