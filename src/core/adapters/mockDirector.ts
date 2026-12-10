import { applyDeskEvent, attentionKey, connectDeskAdapter, emptySlot, useDeskStore } from '../deskStore'
import { evaluateDecisionCard, type IntentScope } from '../attention/decisionEngine'
import { amendLocalContract } from '../attention/intentContract'
import type { AbortOptions, AdjustmentResult, AgentSlot, AgentStatus, DeskAdapter, DiffPreview, LightingPreset, PendingApproval, SlotIndex } from '../types'
import { useShowcasePresentation, type ShowcaseAct } from './showcasePresentation'
import { sweepCausalConsistency, type ContextSnapshot, type ExecutionStep } from '../governance/causalEngine'

interface Cue {
  delay: number
  status: AgentStatus
  progress: number
  message: string
  approval?: PendingApproval
  diff?: DiffPreview
}

interface Track {
  index: SlotIndex
  sessionId: string
  cues: Cue[]
  next: number
  remaining: number
  deadline: number
  timer?: ReturnType<typeof setTimeout>
  paused: boolean
  finished: boolean
}

function track(index: SlotIndex, cues: Cue[]): Track {
  return { index, sessionId: 'slot-' + index, cues, next: 0, remaining: cues[0].delay, deadline: 0, paused: false, finished: false }
}

const ticketsDemo: SlotIndex = 2
const demoElapsedMs = 45 * 60_000
const ticketsScope: IntentScope = {
  summary: 'Fix duplicate ticket bug in business logic only (no DB schema changes)',
  allowedPaths: ['src/**', 'tests/**'],
  forbiddenPaths: ['migrations/**', 'prisma/schema.prisma'],
  allowSchemaChange: false,
}
const profiles = [
  { name: 'Frontend Refactor', provider: 'Codex', sourceLabel: 'T3 · Codex', taskLabel: 'Refactor 12 frontend components' },
  { name: 'Paper Synthesis', provider: 'Claude', sourceLabel: 'Bridge · Claude', taskLabel: 'Synthesize 8 research papers' },
  { name: 'Sample Tickets API', provider: 'DeepSeek', sourceLabel: 'Bridge · DeepSeek', taskLabel: 'Fix duplicate tickets', intentScope: ticketsScope },
] as const

const backgroundProfiles: AgentSlot[] = [
  { ...emptySlot(3), id: 'showcase-audit', name: 'Fixture Audit', source: 'mock', provider: 'Claude',
    sourceLabel: 'Bridge · Claude', taskLabel: 'Check test fixtures', status: 'THINKING', progress: .2, lastLog: 'Checking fixture coverage.' },
  { ...emptySlot(3), id: 'showcase-mobile', name: 'Mobile QA', source: 'mock', provider: 'Codex',
    sourceLabel: 'T3 · Codex', taskLabel: 'Check mobile layouts', status: 'TOOL_EXEC', progress: .4, lastLog: 'Checking mobile viewports.' },
  { ...emptySlot(3), id: 'showcase-release', name: 'Release Notes', source: 'mock', provider: 'DeepSeek',
    sourceLabel: 'Bridge · DeepSeek', taskLabel: 'Draft release notes', status: 'CODING', progress: .55, lastLog: 'Drafting release notes.' },
]

const schema: DiffPreview = {
  path: 'prisma/schema.prisma',
  lines: [
    '@@ model Ticket @@',
    '+  dedupKey String? @unique',
    '@@ model TicketSubmission @@',
    '+  requestFingerprint String?',
    '+  @@index([requestFingerprint])',
  ],
}

export class MockDirector implements DeskAdapter {
  private connected = false
  private tracks: Track[] = []
  private actTimer?: ReturnType<typeof setTimeout>
  private autoplay = false
  private runId = 0
  private previousLighting?: LightingPreset

  connect() {
    this.connected = true
    this.showProfiles(false)
  }

  disconnect() {
    this.connected = false
    this.stopDemo()
  }

  stopDemo() {
    const act = useShowcasePresentation.getState().act
    if (act === 'idle') return
    this.clearTimers()
    this.tracks = []
    this.setAct('idle')
    applyDeskEvent({ type: 'session.ended' })
    const desk = useDeskStore.getState()
    if (this.previousLighting && desk.lightingPreset === 'morning') desk.setLightingPreset(this.previousLighting)
    this.previousLighting = undefined
    if (this.connected) this.showProfiles(false)
  }

  private setAct(act: ShowcaseAct) {
    const closing = act === 'passage' || act === 'reunion'
    useShowcasePresentation.setState({
      act,
      shieldedCount: closing ? 18 : act === 'calm' || act === 'intervention' ? 12 : 0,
      elapsedMs: closing ? demoElapsedMs : 0,
      skip: act === 'noise' ? () => this.startQuietDesk() : () => {},
    })
  }

  private showProfiles(running: boolean) {
    const now = Date.now()
    const previous = useDeskStore.getState().logicalSessions
    const slots = profiles.map((profile, index): AgentSlot => {
      const slot = emptySlot(index as SlotIndex)
      const scope = 'intentScope' in profile ? profile.intentScope : undefined
      const upstreamSlotId = running && index === ticketsDemo ? 'showcase-tickets-' + this.runId : undefined
      const contract = previous.find(session => session.id === slot.id && session.upstreamSlotId === upstreamSlotId)?.intentContract ??
        (scope && amendLocalContract('mock:' + (upstreamSlotId ?? slot.id), undefined, scope, now))
      return { ...slot, ...profile, name: index === 0 && !running ? 'Refactor' : profile.name,
        source: 'mock', upstreamSlotId, intentContract: contract }
    })
    if (running) slots.push(...backgroundProfiles)
    applyDeskEvent({ type: 'slots.snapshot', slots })
    const sample = slots[ticketsDemo]
    const original = sample.intentContract
    if (!original) return
    const sessionKey = attentionKey(sample, 'mock')
    const context: ContextSnapshot = { contextVersion: 1, workspaceKey: 'showcase-tickets', updatedAt: now,
      updatedBySession: sessionKey, fileFingerprints: { 'src/services/tickets.ts': 'showcase-delivery-v1' } }
    const step: ExecutionStep = { stepId: sessionKey + ':deduplication', sessionKey, workspaceKey: context.workspaceKey,
      summary: 'Delivered the ticket deduplication guard', contractId: original.id, contractVersion: 1, contextVersion: 1,
      touchedPaths: ['src/services/tickets.ts'], preconditionPaths: [], operation: 'edit', createdAt: now, status: 'valid' }
    const current = useDeskStore.getState().intentContracts.get(sessionKey) ?? original
    applyDeskEvent({ type: 'governance.causal', snapshot: {
      steps: sweepCausalConsistency([step], current, context), snapshots: [context],
    } })
  }

  runDemo({ autoplay = false }: { autoplay?: boolean } = {}) {
    if (!this.connected || useDeskStore.getState().demoRunning) return
    this.clearTimers()
    this.autoplay = autoplay
    applyDeskEvent({ type: 'session.started' })
    this.setAct('noise')
    this.actTimer = setTimeout(() => this.startQuietDesk(), 4_500)
  }

  private startQuietDesk() {
    if (useShowcasePresentation.getState().act !== 'noise') return
    clearTimeout(this.actTimer)
    this.actTimer = undefined
    const approval = {
      id: 'showcase-tickets-' + ++this.runId,
      command: 'Apply proposed changes to prisma/schema.prisma',
      summary: 'Change two schema tables to prevent duplicate tickets.',
    }
    this.tracks = [
      track(0, [
        { delay: 0, status: 'THINKING', progress: 0.1, message: 'Reviewing 12 frontend components.' },
        { delay: 1_400, status: 'CODING', progress: 0.55, message: 'Refactoring components and their shared styles.' },
        { delay: 1_600, status: 'TOOL_EXEC', progress: 0.86, message: 'Checking the updated components.' },
      ]),
      track(1, [
        { delay: 0, status: 'THINKING', progress: 0.1, message: 'Collecting research notes from 8 papers.' },
        { delay: 2_400, status: 'THINKING', progress: 0.64, message: 'Synthesizing 8 papers and reconciling conflicting findings.' },
      ]),
      track(ticketsDemo, [
        { delay: 0, status: 'THINKING', progress: 0.1, message: 'Tracing how repeated intake creates duplicate tickets.' },
        { delay: 1_550, status: 'CODING', progress: 0.4, message: 'Reproduced duplicates during concurrent ticket intake.' },
        { delay: 1_950, status: 'NEEDS_APPROVAL', progress: 0.7, message: approval.summary, approval, diff: schema },
      ]),
    ]
    this.setAct('calm')
    this.showProfiles(true)
    const desk = useDeskStore.getState()
    desk.setActiveSlot(0)
    desk.setCameraFocus('overview')
    if (desk.lightingPreset !== 'morning') {
      this.previousLighting = desk.lightingPreset
      desk.setLightingPreset('morning')
    }
    for (const lane of this.tracks) this.schedule(lane)
  }

  approve(approvalId: string) {
    const owner = this.tracks.find(lane => lane.index === ticketsDemo)
    const request = owner && this.session(owner)?.pendingApproval
    if (!owner || request?.id !== approvalId) return
    this.finishTrack(owner, 'TOOL_EXEC', 'Approval received. Applying the mock schema change.')
    this.beginPassage(owner, 'Mock schema change applied. Duplicate-ticket check passed.')
  }

  async adjustDecision(approvalId: string, guidance: string): Promise<AdjustmentResult> {
    const lane = this.tracks.find(track => track.index === ticketsDemo)
    if (!lane || this.session(lane)?.pendingApproval?.id !== approvalId) {
      return { status: 'stale', dispatchedToThread: false, message: 'This approval is no longer pending.' }
    }
    this.finishTrack(lane, 'CODING', 'Schema change declined. Guidance: ' + guidance)
    this.beginPassage(lane, 'Application-layer deduplication delivered. Schema unchanged.')
    return { status: 'forwarded', dispatchedToThread: false }
  }

  pause(slotId: string) {
    const lane = this.activeTrack(slotId)
    if (!lane) return
    if (lane.timer !== undefined) {
      lane.remaining = Math.max(0, lane.deadline - Date.now())
      clearTimeout(lane.timer)
      lane.timer = undefined
    }
    this.setPaused(lane, !lane.paused)
    applyDeskEvent({
      type: 'slot.updated', slotIndex: lane.index, sessionId: lane.sessionId,
      patch: { lastLog: lane.paused ? 'Paused at the control deck.' : 'Resumed at the control deck.' },
    })
    this.schedule(lane)
  }

  abort(slotId: string, options?: AbortOptions) {
    const lane = this.activeTrack(slotId)
    if (!lane) return
    if (options?.guidance && options.approvalId) return this.adjustDecision(options.approvalId, options.guidance)
    if (lane.index === ticketsDemo) {
      if (this.session(lane)?.pendingApproval) {
        this.finishTrack(lane, 'IDLE', 'Schema change stopped at the control deck.')
        this.beginPassage(lane, 'Review closed. Schema unchanged.')
      } else {
        this.stopDemo()
      }
      return
    }
    this.finishTrack(lane, 'IDLE', 'Task aborted at the control deck.')
  }

  private finishTrack(lane: Track, status: AgentStatus, lastLog: string) {
    clearTimeout(lane.timer)
    lane.timer = undefined
    lane.finished = true
    applyDeskEvent({ type: 'slot.updated', slotIndex: lane.index, sessionId: lane.sessionId,
      paused: false, patch: { status, progress: status === 'COMPLETED' ? 1 : status === 'IDLE' ? 0 : .75, lastLog } })
    lane.paused = false
  }

  private activeTrack(slotId: string) {
    const lane = this.tracks.find(item => item.sessionId === slotId)
    const slot = lane && this.session(lane)
    return slot && slot.status !== 'IDLE' ? lane : undefined
  }

  private session(lane: Track) {
    return useDeskStore.getState().logicalSessions.find(slot => slot.id === lane.sessionId)
  }

  private setPaused(lane: Track, paused: boolean) {
    lane.paused = paused
    applyDeskEvent({ type: 'slot.updated', slotIndex: lane.index, sessionId: lane.sessionId, patch: {}, paused })
  }

  private schedule(lane: Track) {
    if (lane.paused || lane.finished || lane.timer !== undefined) return
    const cue = lane.cues[lane.next]
    const advance = () => {
      lane.timer = undefined
      const desk = useDeskStore.getState()
      const slot = this.session(lane)
      if (!slot) return
      const approval = cue.approval
      const proposal = approval && {
        ...approval, action: 'schema_change' as const, diff: cue.diff, schemaTableCount: 2,
        rationale: 'The agent wants to reject repeated submissions at the database layer by adding fields to two tables.',
      }
      const pendingApproval = proposal && {
        ...proposal,
        decisionCard: evaluateDecisionCard(proposal, slot.intentContract ?? slot.intentScope, {
          slotIndex: lane.index, provider: slot.provider, source: 'mock', projectLabel: slot.name, timestamp: Date.now(),
        }),
      }
      applyDeskEvent({
        type: 'slot.updated', slotIndex: lane.index, sessionId: lane.sessionId,
        patch: { status: cue.status, progress: cue.progress, lastLog: cue.message, diff: cue.diff, pendingApproval,
          upstreamApprovalId: pendingApproval?.id },
      })
      if (pendingApproval) {
        this.setAct('intervention')
        const index = this.session(lane)?.physicalSlotIndex
        if (index !== undefined) desk.setActiveSlot(index)
        if (this.autoplay) {
          const { id, decisionCard } = pendingApproval
          this.actTimer = setTimeout(() => {
            this.actTimer = undefined
            void this.adjustDecision(id, decisionCard.recommendation)
          }, 1_800)
        }
      }
      lane.next += 1
      lane.finished = lane.next === lane.cues.length
      if (!lane.finished) {
        lane.remaining = lane.cues[lane.next].delay
        this.schedule(lane)
      }
    }
    if (lane.remaining === 0) {
      advance()
    } else {
      lane.deadline = Date.now() + lane.remaining
      lane.timer = setTimeout(advance, lane.remaining)
    }
  }

  private beginPassage(campusLane: Track, closingLog: string) {
    this.clearTimers()
    this.setAct('passage')
    this.actTimer = setTimeout(() => {
      this.actTimer = undefined
      const frontend = this.tracks[0]
      if (this.session(frontend)?.status !== 'IDLE') {
        this.finishTrack(frontend, 'COMPLETED', '12 component edits delivered. 18/18 tests passed.')
      }
      this.finishTrack(campusLane, 'COMPLETED', closingLog)
      useDeskStore.setState({ briefingSince: Date.now() - demoElapsedMs })
      this.setAct('reunion')
    }, 1_100)
  }

  private clearTimers() {
    for (const lane of this.tracks) {
      clearTimeout(lane.timer)
      lane.timer = undefined
      lane.finished = true
    }
    clearTimeout(this.actTimer)
    this.actTimer = undefined
  }
}

export function connectShowcase() {
  const director = new MockDirector()
  const autoplay = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('showcase') === 'autoplay'
  return connectDeskAdapter(director, () => director.runDemo({ autoplay }), () => director.stopDemo())
}
