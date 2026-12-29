import { applyDeskEvent, registerDeskCommands, useDeskStore } from '../../core/deskStore'
import type { AgentSlot } from '../../core/types'
import { extractMentions } from './commsMentions'
import { executeFleet, validateFleet, type FleetPlan } from '../../../daemon/comms/fleet.mjs'
import type { ReviewInput } from './commsTypes'
import {
  agentIds, agentProfiles, type ActiveRoomRun, type AgentId, type ApprovalCard, type CommsClient, type CommsMessage,
  type CommsRelayInput, type CommsRoom, type CommsRoomInput, type CommsSendInput, type CommsView, type DiffCard,
} from './commsTypes'

const branch = 'mattie/coursework-demo'
const maxMessages = 200
const workspaceDiff: DiffCard = {
  type: 'diff',
  path: 'notes/acceptance.md',
  lines: ['@@ -1,2 +1,3 @@', ' # Acceptance', '-Run the example.', '+Run the baseline example.', '+Record the edge-case result.'],
}
const roleReplies: Record<AgentId, string> = {
  claude: 'Start by naming the expected behavior and the constraints. Then isolate the smallest change that satisfies both.',
  codex: 'I would reproduce the current behavior, change one entry point, and add a focused regression check.',
  zcode: 'I suggest separating the core behavior from the interface so both paths can be checked independently.',
  dsh: 'I would compare a baseline and two edge cases, then record which assumption each check can rule out.',
  antigravity: 'I would walk the full interaction and check the points where the user needs feedback or control.',
  lead: 'I would turn this into one scoped task and one review question, then ask for approval before expanding the work.',
}

type Run = ActiveRoomRun & { controller: AbortController; liveAgents: Set<AgentId> }
type DeskTrack = { id: string; previous: AgentSlot; releaseTimer?: ReturnType<typeof setTimeout> }
type ApprovalDecision = { decision: 'approve' | 'abort'; guidance?: string }
type Approval = { slotId?: string; settle(result: ApprovalDecision): void }

let idSequence = 0
function id() { return `sandbox-${Date.now().toString(36)}-${(++idSequence).toString(36)}` }

function roomModel(roomId: string, fields: CommsRoomInput): CommsRoom {
  return {
    id: roomId, kind: 'group', description: '', pinned: false, leadEnabled: false, leadProvider: 'heuristic', maxTurns: 4,
    workspaceDir: null, gitSafety: { autoBranch: true, blockMainCommit: true, blockPush: true }, unreadCount: 0,
    lastMessageAt: 0, activeRunId: null, ...fields,
  }
}

function seeds() {
  const rooms = agentIds.map<CommsRoom>(agent => ({
    ...roomModel(`dm-${agent}`, { name: agentProfiles[agent].name, members: [agent], roomType: 'discussion' }),
    kind: 'dm', builtIn: true,
  }))
  rooms.push(
    { ...roomModel('coursework-lab', {
      name: 'coursework-lab', description: 'Prepare an implementation and check its acceptance criteria.',
      roomType: 'workspace', members: ['claude', 'codex', 'zcode'], pinned: true, workspaceDir: 'sandbox/coursework-lab',
    }), builtIn: true },
    { ...roomModel('research-debate', {
      name: 'research-debate', description: 'Compare assumptions and plan a short review.',
      roomType: 'discussion', members: ['claude', 'codex', 'dsh'], pinned: true,
    }), builtIn: true },
  )
  const now = Date.now()
  const samples: Record<string, [AgentId, string]> = {
    'coursework-lab': ['codex', 'I outlined a baseline check in `notes/acceptance.md`. Mention @codex to preview a change, or ask @claude for a review.'],
    'research-debate': ['dsh', 'One run can show whether the example works. Test the same assumption on a second input before drawing a conclusion.'],
  }
  const messages = Object.fromEntries(rooms.map(room => {
    const [agent, content] = samples[room.id] ?? [room.members[0], `Ready to help. ${roleReplies[room.members[0]]}`]
    room.lastMessageAt = now
    return [room.id, [{
      id: id(), roomId: room.id, role: 'agent', senderId: agent, senderName: agentProfiles[agent].name,
      provider: 'sandbox', status: 'done', content, mentions: extractMentions(content), createdAt: now,
    } satisfies CommsMessage]]
  }))
  return { rooms, messages }
}

function fail(message: string, status: number): never {
  throw Object.assign(new Error(message), { status })
}

function messageText(content: string) {
  const text = content.trim()
  if (!text || text.length > 12000) fail('Write a message between 1 and 12,000 characters.', 400)
  return text
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    function cancel() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

class SandboxCommsClient implements CommsClient {
  private view: CommsView = { ...seeds(), totalUnread: 0, activeRoomRuns: [], status: 'idle' }
  private listeners = new Set<() => void>()
  private runs = new Map<string, Run>()
  private approvals = new Map<string, Approval>()
  private tracks = new Map<AgentSlot['slotIndex'], DeskTrack>()
  private queued = new Set<() => void>()
  private workers = 0
  private watchedRoomId: string | null = null
  private releaseDesk?: () => void

  constructor(private readonly delayMs: number) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.view

  connect() {
    this.publish({ status: 'connected' })
    this.publishUnread()
  }

  disconnect() {
    this.watchedRoomId = null
    this.publish({ status: 'idle' })
  }

  watchRoom(roomId: string | null) { this.watchedRoomId = roomId }

  async createRoom(input: CommsRoomInput) {
    const room = this.validateRoom(roomModel(id(), input))
    this.publish({ rooms: [...this.view.rooms, room], messages: { ...this.view.messages, [room.id]: [] } })
    return room
  }

  async updateRoom(roomId: string, input: Partial<CommsRoomInput>) {
    const room = this.room(roomId)
    if (room.activeRunId && Object.keys(input).some(key => key !== 'pinned')) this.assertAvailable(room)
    const directory = input.workspaceDir === undefined ? room.workspaceDir : input.workspaceDir?.trim() || null
    const settings = room.kind === 'dm' ? {
      ...input, name: room.name, members: room.members, leadEnabled: false,
      roomType: directory && room.members[0] !== 'lead' ? 'workspace' as const : 'discussion' as const,
    } : { ...input, roomType: room.roomType }
    const next = this.validateRoom({ ...room, ...settings })
    if (next.workspaceDir !== room.workspaceDir) next.branch = null
    this.replaceRoom(next)
    return next
  }

  async deleteRoom(roomId: string) {
    const room = this.room(roomId)
    if (room.builtIn || room.activeRunId) fail('This room cannot be deleted.', 409)
    const messages = { ...this.view.messages }
    delete messages[roomId]
    this.publish({ rooms: this.view.rooms.filter(item => item.id !== roomId), messages })
  }

  async send(roomId: string, input: CommsSendInput) {
    const room = this.room(roomId)
    this.assertAvailable(room)
    const content = messageText(input.content)
    if (input.replyToId) this.message(roomId, input.replyToId)
    const mentions = extractMentions(content, room.members)
    const user = this.append(room, 'user', content, { replyToId: input.replyToId, mentions })
    if (room.kind === 'group' && room.leadEnabled) {
      const targets = mentions.includes('all') ? room.members : room.members.filter(agent => mentions.includes(agent))
      this.start(room, user, targets, true)
      return
    }
    const targets = room.kind === 'dm' || mentions.includes('all') ? room.members : room.members.filter(agent => mentions.includes(agent))
    if (targets.length) this.start(room, user, targets, false)
    else this.append(room, 'system', 'Mention @claude, @codex… or enable Lead Mode in Room Settings.')
  }

  async dispatchFleet(selected: CommsRoom, input: FleetPlan) {
    const room = this.room(selected.id)
    this.assertAvailable(room)
    const { content, mentions, fleet } = validateFleet(room, input)
    const user = this.append(room, 'user', content, { mentions, fleet, fleetRunId: id() })
    this.start(room, user, mentions, false)
    return user.id
  }

  async reviewFile(roomId: string, input: ReviewInput) {
    const message = this.message(roomId, input.messageId)
    const review = message.review
    if (!review || review.version !== input.version || !review.files[input.index]) fail('Check the latest review.', 409)
    this.updateMessage(message, { review: { ...review, version: review.version + 1,
      files: review.files.map((file, index) => index === input.index
        ? { ...file, reviewed: input.reviewed, note: input.note?.trim() ?? file.note } : file) } })
  }

  async relay(roomId: string, { sourceMessageId, targetAgent, instruction }: CommsRelayInput) {
    const room = this.room(roomId)
    this.assertAvailable(room)
    const source = this.message(roomId, sourceMessageId)
    if (!room.members.includes(targetAgent)) fail('Select a member of this room.', 400)
    const task = messageText(instruction?.trim() || 'Review the output above.')
    const user = this.append(room, 'user', `@${targetAgent} ${task}`, { replyToId: source.id, mentions: [targetAgent] })
    this.start(room, user, [targetAgent], false)
  }

  async stop(roomId: string, runId?: string) {
    this.room(roomId)
    if (runId !== undefined && this.runs.get(roomId)?.id !== runId) fail('This run already ended.', 409)
    this.stopRun(roomId)
  }

  async markRead(roomId: string) {
    const room = this.room(roomId)
    if (room.unreadCount) this.replaceRoom({ ...room, unreadCount: 0 })
  }

  async promoteTodo(_messageId: string): Promise<{ id: string }> {
    throw new Error('Connect Local Bridge to create a Todo.')
  }

  async decideApproval(id: string, decision: 'approve' | 'abort') {
    if (!this.settleApproval(id, decision)) fail('This approval has already been answered.', 409)
  }

  private room(roomId: string) {
    return this.view.rooms.find(item => item.id === roomId) ?? fail('Room not found.', 404)
  }

  private message(roomId: string, messageId: string) {
    return this.view.messages[roomId]?.find(item => item.id === messageId) ?? fail('Message not found in this room.', 404)
  }

  private validateRoom(room: CommsRoom) {
    const name = room.name.trim().replace(/^#+/, '')
    const members = [...new Set(room.members)]
    if (!name || name.length > 80) fail('Enter a room name up to 80 characters.', 400)
    if (!members.length || members.some(agent => !agentIds.includes(agent))) fail('Select at least one room member.', 400)
    if (!Number.isInteger(room.maxTurns) || room.maxTurns < 1 || room.maxTurns > 8) fail('Set Max Turns between 1 and 8.', 400)
    return { ...room, name, members, workspaceDir: room.workspaceDir?.trim() || null }
  }

  private assertAvailable(room: CommsRoom) {
    if (this.runs.has(room.id)) fail('Stop the active turn or wait for it to finish.', 409)
  }

  private publish(patch: Partial<CommsView>) {
    const rooms = patch.rooms ?? this.view.rooms
    const totalUnread = rooms.reduce((total, room) => total + room.unreadCount, 0)
    const changed = totalUnread !== this.view.totalUnread
    this.view = { ...this.view, ...patch, totalUnread }
    if (changed) this.publishUnread()
    this.listeners.forEach(listener => listener())
  }

  private publishUnread() {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mattie:comms-unread', { detail: this.view.totalUnread }))
    }
  }

  private replaceRoom(room: CommsRoom) {
    this.publish({ rooms: this.view.rooms.map(row => row.id === room.id ? room : row) })
  }

  private append(room: CommsRoom, role: CommsMessage['role'], content: string, fields: Partial<CommsMessage> = {}) {
    const message: CommsMessage = {
      id: id(), roomId: room.id, role, senderId: role, senderName: role === 'user' ? 'You' : 'Mattie',
      content, status: 'done', mentions: [], createdAt: Date.now(), ...fields,
    }
    const watching = this.watchedRoomId === room.id && (typeof document === 'undefined' || !document.hidden)
    const unread = role !== 'user' && !watching
    this.publish({
      rooms: this.view.rooms.map(row => row.id === room.id ? {
        ...row, lastMessageAt: message.createdAt, unreadCount: row.unreadCount + Number(unread),
      } : row),
      messages: { ...this.view.messages, [room.id]: [...this.view.messages[room.id], message].slice(-maxMessages) },
    })
    return message
  }

  private updateMessage(message: CommsMessage, change: Partial<CommsMessage>) {
    const updated = { ...message, ...change }
    this.publish({
      messages: { ...this.view.messages, [message.roomId]: this.view.messages[message.roomId].map(row => row.id === message.id ? updated : row) },
    })
    if (message.fleetId && change.cards) this.publishRuns()
    return updated
  }

  private publishRuns() {
    const activeRoomRuns = [...this.runs.values()].map(({ id, roomId, turn, maxTurns, branch, liveAgents, fleetId }) => ({
      id, roomId, turn, maxTurns, branch, agents: [...liveAgents],
      ...(fleetId && { fleetId, phase: 'running' as const, pendingCount: this.view.messages[roomId].filter(message =>
        message.fleetId === fleetId && message.cards?.some(card => card.type === 'approval' && card.status === 'pending')).length }),
    }))
    this.publish({ activeRoomRuns })
  }

  private start(room: CommsRoom, user: CommsMessage, targets: AgentId[], lead: boolean) {
    const run: Run = {
      id: user.fleetRunId ?? id(), roomId: room.id, turn: 0, maxTurns: lead ? room.maxTurns : targets.length,
      fleetId: user.fleet ? user.id : undefined,
      controller: new AbortController(), liveAgents: new Set(), branch: room.roomType === 'workspace' && room.gitSafety.autoBranch ? branch : room.branch,
    }
    this.runs.set(room.id, run)
    this.replaceRoom({ ...this.room(room.id), activeRunId: run.id, branch: run.branch })
    this.publishRuns()
    this.bindDesk()
    void this.execute(room, user, targets, lead, run).catch(error => {
      if (!run.controller.signal.aborted) this.append(room, 'system', error instanceof Error ? error.message : 'The sandbox turn failed.')
    }).finally(() => {
      if (user.fleet && this.view.messages[room.id]?.includes(user)) {
        const files = new Map<string, DiffCard>()
        for (const message of this.view.messages[room.id]) {
          if (message.fleetId !== user.id || message.status !== 'done') continue
          for (const card of message.cards ?? []) if (card.type === 'diff') files.set(card.path, card)
        }
        this.updateMessage(user, { finishedAt: Date.now(), review: files.size ? {
          version: 0, branch: run.branch ?? null, omitted: 0, limited: false,
          files: [...files.values()].map(({ path, lines }) => ({ path, lines, preexisting: false, truncated: false, reviewed: false })),
        } : undefined })
      }
      this.finishRun(run)
    })
  }

  private async execute(room: CommsRoom, user: CommsMessage, explicit: AgentId[], lead: boolean, run: Run) {
    if (!lead) {
      if (user.fleet) {
        await executeFleet(user.fleet, run.controller.signal, ({ agent }) => this.runTurn(room, user, agent, run))
        return
      }
      await Promise.all(explicit.map(agent => this.runTurn(room, user, agent, run)))
      return
    }
    await delay(this.delayMs, run.controller.signal)
    const inferred = /\b(code|tests?|implement|fix|refactor)\b/i.test(user.content) && room.members.includes('codex')
      ? 'codex' : room.members[0]
    const targets = (explicit.length ? explicit : [inferred]).slice(0, run.maxTurns)
    const reviewer = targets.length < run.maxTurns ? room.members.find(agent => !targets.includes(agent) && agent !== 'lead') : undefined
    const names = targets.map(agent => agentProfiles[agent].name).join(', ')
    this.append(room, 'agent', `I’ll hand the task to ${names}${reviewer ? `, then ask ${agentProfiles[reviewer].name} for one review` : ''}.`, {
      senderId: 'lead', senderName: agentProfiles.lead.name, provider: 'sandbox', replyToId: user.id,
    })
    let latest: CommsMessage | undefined
    for (const agent of targets) latest = await this.runTurn(room, user, agent, run)
    if (reviewer && latest?.status === 'done') await this.runTurn(room, latest, reviewer, run, true)
  }

  private async runTurn(room: CommsRoom, context: CommsMessage, agent: AgentId, run: Run, review = false) {
    const signal = run.controller.signal
    await this.acquire(signal)
    let track: DeskTrack | undefined
    let bubble: CommsMessage | undefined
    try {
      signal.throwIfAborted()
      run.turn++
      run.liveAgents.add(agent)
      this.publishRuns()
      track = this.claimDesk(room, agent)
      bubble = this.append(room, 'agent', '', {
        ...(context.fleet && { fleetId: context.id }),
        senderId: agent, senderName: agentProfiles[agent].name, provider: 'sandbox', status: 'streaming', replyToId: context.id,
      })
      await delay(this.delayMs, signal)
      if (room.roomType === 'workspace' && agent !== 'lead' && !review) {
        const assignment = context.fleet?.tasks.find(task => task.agent === agent)
        const diff = assignment ? { ...workspaceDiff, path: assignment.paths[0],
          lines: ['@@ -1 +1,2 @@', ' # Sandbox example', '+Simulated change by ' + agentProfiles[agent].name] } : workspaceDiff
        const command = 'Apply sample update to ' + diff.path
        bubble = this.updateMessage(bubble, { content: assignment ? 'Simulating: ' + assignment.task : 'I prepared a small update that records the baseline and edge-case checks.' })
        this.project(track, { status: 'CODING', progress: .45, lastLog: 'Prepared a simulated change.', diff })
        await delay(this.delayMs, signal)
        const approval: ApprovalCard = {
          type: 'approval', id: id(), slotId: track?.id, command, summary: 'Approve the preview change for this sandbox turn?', status: 'pending',
        }
        const result = this.waitForApproval(approval, signal)
        bubble = this.updateMessage(bubble, { cards: [approval] })
        this.project(track, { status: 'NEEDS_APPROVAL', progress: .65, lastLog: approval.summary,
          pendingApproval: { ...approval, action: 'edit', diff } })
        const { decision, guidance } = await result
        signal.throwIfAborted()
        bubble = this.updateMessage(bubble, { cards: [{ ...approval, status: decision === 'approve' ? 'approved' : 'aborted' }] })
        if (decision === 'abort') {
          this.releaseTrack(track)
          if (guidance) this.append(room, 'user', guidance, { replyToId: bubble.id })
          return this.updateMessage(bubble, { status: 'aborted' })
        }
        this.project(track, { status: 'TOOL_EXEC', progress: .85, lastLog: 'Checking the simulated result.' })
        await delay(this.delayMs, signal)
        bubble = this.updateMessage(bubble, {
          content: assignment ? 'Simulated ' + diff.path + '. No local files changed.' : 'The sample update is ready. The preview records the baseline and the edge-case result.', status: 'done',
          cards: [...(bubble.cards ?? []), diff, {
            type: 'summary', branch: run.branch, changedFiles: [diff.path], testStatus: 'Simulated checks passed',
          }],
        })
      } else {
        const quoted = context.replyToId ? this.view.messages[room.id].find(message => message.id === context.replyToId) : undefined
        const excerpt = (review ? context : quoted)?.content.trim().replace(/\s+/g, ' ').slice(0, 125)
        const response = excerpt ? `For “${excerpt}”\n\n${roleReplies[agent]}` : roleReplies[agent]
        bubble = this.updateMessage(bubble, { content: response, status: 'done' })
      }
      this.completeTrack(track)
      return bubble
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      if (signal.aborted) this.releaseTrack(track)
      run.liveAgents.delete(agent)
      this.publishRuns()
      this.releaseWorker()
    }
  }

  private async acquire(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.workers < 4) { this.workers++; return }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        this.queued.delete(grant)
        reject(signal.reason)
      }
      this.queued.add(grant)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  private releaseWorker() {
    const next = this.queued.values().next().value
    if (!next) { this.workers--; return }
    this.queued.delete(next)
    next()
  }

  private waitForApproval(card: ApprovalCard, signal: AbortSignal) {
    return new Promise<ApprovalDecision>(resolve => {
      const timer = setTimeout(() => settle({ decision: 'abort' }), 120_000)
      const cancel = () => settle({ decision: 'abort' })
      const settle = (result: ApprovalDecision) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        this.approvals.delete(card.id)
        resolve(result)
      }
      this.approvals.set(card.id, { slotId: card.slotId, settle })
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  private settleApproval(approvalId: string, decision: 'approve' | 'abort', guidance?: string) {
    const approval = this.approvals.get(approvalId)
    if (!approval) return false
    approval.settle({ decision, guidance })
    return true
  }

  private stopRun(roomId: string) {
    const run = this.runs.get(roomId)
    if (!run) return
    run.controller.abort()
    const messages = this.view.messages[roomId].map(message => message.status === 'streaming' ? {
      ...message, status: 'aborted' as const,
      cards: message.cards?.map(card => card.type === 'approval' && card.status === 'pending' ? { ...card, status: 'aborted' as const } : card),
    } : message)
    this.publish({ messages: { ...this.view.messages, [roomId]: messages } })
    this.finishRun(run)
  }

  private finishRun(run: Run) {
    if (this.runs.get(run.roomId) !== run) return
    this.runs.delete(run.roomId)
    this.replaceRoom({ ...this.room(run.roomId), activeRunId: null })
    this.publishRuns()
    if (!this.runs.size) this.releaseDesk?.()
  }

  private bindDesk() {
    if (this.releaseDesk) return
    const removeCommands = registerDeskCommands({
      approve: id => this.settleApproval(id, 'approve'),
      adjust: (id, guidance) => this.settleApproval(id, 'abort', guidance),
      abort: slotId => {
        const approval = [...this.approvals.values()].find(item => item.slotId === slotId)
        approval?.settle({ decision: 'abort' })
        return Boolean(approval)
      },
    })
    const unsubscribe = useDeskStore.subscribe((state, old) => {
      if (old.dataSource === 'mock' && state.dataSource !== 'mock') {
        for (const roomId of this.runs.keys()) this.stopRun(roomId)
      }
    })
    this.releaseDesk = () => {
      removeCommands()
      unsubscribe()
      this.releaseDesk = undefined
    }
  }

  private claimDesk(room: CommsRoom, agent: AgentId) {
    const desk = useDeskStore.getState()
    if (desk.dataSource !== 'mock' || desk.demoRunning) return
    const slot = desk.slots.find(item => item.status === 'IDLE' || item.status === 'COMPLETED')
    if (!slot) return
    const old = this.tracks.get(slot.slotIndex)
    clearTimeout(old?.releaseTimer)
    const track: DeskTrack = { id: id(), previous: old?.previous ?? slot }
    this.tracks.set(slot.slotIndex, track)
    applyDeskEvent({ type: 'slot.updated', slotIndex: slot.slotIndex, patch: {
      id: track.id, name: agentProfiles[agent].name, provider: agentProfiles[agent].name, status: 'THINKING', taskLabel: room.name,
      progress: .1, lastLog: 'Simulating the Comms turn.',
    } })
    return track
  }

  private project(track: DeskTrack | undefined, patch: Partial<AgentSlot>) {
    if (!track) return
    const { dataSource, demoRunning, logicalSessions } = useDeskStore.getState()
    const slotIndex = track.previous.slotIndex
    if (dataSource === 'mock' && !demoRunning && logicalSessions.some(session => session.id === track.id)) {
      applyDeskEvent({ type: 'slot.updated', slotIndex, sessionId: track.id, patch })
    }
  }

  private completeTrack(track: DeskTrack | undefined) {
    this.project(track, { status: 'COMPLETED', progress: 1, lastLog: 'Comms preview complete.' })
    if (track) track.releaseTimer = setTimeout(() => this.releaseTrack(track), 900)
  }

  private releaseTrack(track: DeskTrack | undefined) {
    if (!track || this.tracks.get(track.previous.slotIndex) !== track) return
    clearTimeout(track.releaseTimer)
    this.tracks.delete(track.previous.slotIndex)
    this.project(track, track.previous)
  }
}

export function createCommsSandbox({ delayMs = 580 } = {}): CommsClient {
  return new SandboxCommsClient(delayMs)
}

export const commsSandbox = createCommsSandbox()
