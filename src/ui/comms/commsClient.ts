import { ReconnectingSocket, SocketConfigurationError } from '../../core/adapters/reconnectingSocket'
import { validPrerequisites, type FleetPlan } from '../../../daemon/comms/fleet.mjs'
import type { ReviewInput } from './commsTypes'
import {
  agentIds, type ActiveRoomRun, type CommsCard, type CommsClient, type CommsMessage, type CommsRelayInput,
  type CommsRoom, type CommsRoomInput, type CommsSendInput, type CommsView,
} from './commsTypes'

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'
type TranscriptEvent = { message: CommsMessage } | { messageId: string; delta: string; offset?: number }
type PendingRequest = { resolve(body: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

const maxMessages = 200
const supportedAgents = new Set<string>(agentIds)
const emptyView: CommsView = { rooms: [], messages: {}, totalUnread: 0, activeRoomRuns: [], status: 'idle' }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function optionalText(value: unknown) {
  return value == null || typeof value === 'string'
}

function isRoom(value: unknown): value is CommsRoom {
  return object(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.description === 'string' && (value.kind === 'group' || value.kind === 'dm') &&
    (value.roomType === 'discussion' || value.roomType === 'workspace') &&
    typeof value.pinned === 'boolean' && typeof value.leadEnabled === 'boolean' &&
    typeof value.leadProvider === 'string' && ['api', 'claude', 'codex', 'heuristic'].includes(value.leadProvider) &&
    strings(value.members) && value.members.every(id => supportedAgents.has(id)) &&
    count(value.maxTurns) && value.maxTurns >= 1 && value.maxTurns <= 8 &&
    count(value.unreadCount) && count(value.lastMessageAt) &&
    (value.workspaceDir === null || typeof value.workspaceDir === 'string') &&
    (value.activeRunId === null || typeof value.activeRunId === 'string') && optionalText(value.branch) &&
    (value.executionTarget === undefined || value.executionTarget === 'local' || value.executionTarget === 'instabox') &&
    (value.snapshotBeforeRun === undefined || typeof value.snapshotBeforeRun === 'boolean') &&
    (value.builtIn === undefined || typeof value.builtIn === 'boolean') && object(value.gitSafety) &&
    typeof value.gitSafety.autoBranch === 'boolean' && typeof value.gitSafety.blockMainCommit === 'boolean' &&
    typeof value.gitSafety.blockPush === 'boolean'
}

function isCard(value: unknown): value is CommsCard {
  if (!object(value)) return false
  switch (value.type) {
    case 'diff': return typeof value.path === 'string' && strings(value.lines)
    case 'summary': return strings(value.changedFiles) && optionalText(value.branch) &&
      optionalText(value.testStatus) && optionalText(value.text)
    case 'approval': return typeof value.id === 'string' && typeof value.command === 'string' &&
      typeof value.summary === 'string' && typeof value.status === 'string' && ['pending', 'approved', 'aborted', 'timeout'].includes(value.status)
    case 'error': return typeof value.message === 'string'
    default: return false
  }
}

function validFleet(value: Record<string, unknown>) {
  const { fleet, review } = value
  const earlier = new Set<string>()
  return optionalText(value.fleetId) && optionalText(value.fleetRunId) && optionalText(value.reviewError) &&
    (value.finishedAt === undefined || count(value.finishedAt)) &&
    (fleet === undefined || object(fleet) && typeof fleet.goal === 'string' &&
      (fleet.mode === 'parallel' || fleet.mode === 'serial' || fleet.mode === 'auto') && Array.isArray(fleet.tasks) &&
      fleet.tasks.length >= 1 && fleet.tasks.length <= 4 && fleet.tasks.every(task => {
        if (!object(task) || typeof task.agent !== 'string' || !supportedAgents.has(task.agent) || earlier.has(task.agent) ||
          !validPrerequisites(task.after, earlier) || (task.after?.length && fleet.mode !== 'auto')) return false
        earlier.add(task.agent)
        return typeof task.task === 'string' && strings(task.paths)
      })) &&
    (review === undefined || object(review) && count(review.version) && count(review.omitted) &&
      optionalText(review.branch) && typeof review.limited === 'boolean' && Array.isArray(review.files) &&
      review.files.every(file => object(file) && typeof file.path === 'string' && strings(file.lines) &&
        optionalText(file.note) && typeof file.truncated === 'boolean' && typeof file.preexisting === 'boolean' && typeof file.reviewed === 'boolean'))
}

function isMessage(value: unknown): value is CommsMessage {
  return object(value) && typeof value.id === 'string' && typeof value.roomId === 'string' &&
    typeof value.senderId === 'string' && typeof value.senderName === 'string' &&
    typeof value.role === 'string' && ['user', 'agent', 'system'].includes(value.role) &&
    typeof value.status === 'string' && ['streaming', 'done', 'aborted', 'error'].includes(value.status) &&
    typeof value.content === 'string' && strings(value.mentions) && count(value.createdAt) &&
    Number.isFinite(new Date(value.createdAt).getTime()) && optionalText(value.replyToId) && validFleet(value) &&
    (value.cards === undefined || (Array.isArray(value.cards) && value.cards.every(isCard)))
}

function isRun(value: unknown): value is ActiveRoomRun {
  return object(value) && typeof value.id === 'string' && typeof value.roomId === 'string' &&
    optionalText(value.fleetId) && (value.pendingCount === undefined || count(value.pendingCount)) &&
    (value.phase === undefined || value.phase === 'waiting' || value.phase === 'running' || value.phase === 'comparing') &&
    count(value.turn) && count(value.maxTurns) && optionalText(value.branch) &&
    (value.agents === undefined || (strings(value.agents) && value.agents.every(id => supportedAgents.has(id))))
}

function endpointUrl(endpoint: string) {
  let url: URL
  try { url = new URL(endpoint) } catch { throw new SocketConfigurationError('Enter a valid Local Bridge WebSocket URL.') }
  if (!['ws:', 'wss:'].includes(url.protocol) || !['localhost', '127.0.0.1'].includes(url.hostname) ||
    url.username || url.password || url.search || url.hash) {
    throw new SocketConfigurationError('Comms requires a Local Bridge URL on 127.0.0.1 or localhost.')
  }
  return url.href
}

function roomPath(roomId: string, suffix = '') {
  return `/api/comms/rooms/${encodeURIComponent(roomId)}${suffix}`
}

function applyTranscriptEvent(messages: CommsMessage[], event: TranscriptEvent): CommsMessage[] {
  if ('message' in event) {
    const { message } = event
    const index = messages.findIndex(row => row.id === message.id)
    if (index === -1) return [...messages, message].slice(-maxMessages)
    const previous = messages[index]
    if (previous.finishedAt && !message.finishedAt ||
        previous.review && previous.review.version > (message.review?.version ?? -1)) return messages
    if (previous.status !== 'streaming' && message.status === 'streaming') return messages
    const content = message.status === 'streaming' && previous.content.startsWith(message.content)
      ? previous.content : message.content
    const updated = messages.slice()
    updated[index] = { ...message, content }
    return updated
  }
  const index = messages.findIndex(row => row.id === event.messageId)
  if (index === -1 || messages[index].status !== 'streaming') return messages
  const current = messages[index]
  const offset = event.offset ?? current.content.length
  if (offset !== current.content.length) return messages
  const updated = messages.slice()
  updated[index] = { ...current, content: current.content + event.delta }
  return updated
}

class LiveCommsClient implements CommsClient {
  private readonly transport: ReconnectingSocket
  private view = emptyView
  private listeners = new Set<() => void>()
  private pending = new Map<string, PendingRequest>()
  private requestId = 0
  private fleetDependencies = false
  private epoch = 0
  private summarySequence = 0
  private roomChanges: Map<string, CommsRoom | null> | null = null
  private watchedRoomId: string | null = null
  private history: { roomId: string; events: TranscriptEvent[] } | null = null

  constructor(endpoint: string) {
    this.transport = new ReconnectingSocket({
      endpoint: async () => endpointUrl(endpoint),
      onStatus: (status, error) => this.patch({ status, error }),
      onOpen: () => {
        this.transport.send({ type: 'comms.subscribe' })
        void this.loadState()
        if (this.watchedRoomId) void this.loadHistory(this.watchedRoomId)
      },
      onMessage: value => this.receive(value),
      onClose: () => this.closeRequests(),
      heartbeat: () => { this.transport.send({ type: 'ping' }) },
    })
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.view
  connect() { this.transport.connect() }
  disconnect() { this.transport.disconnect() }

  watchRoom(roomId: string | null) {
    if (roomId === this.watchedRoomId) return
    this.watchedRoomId = roomId
    this.history = null
    this.patch({ messages: {} })
    if (roomId && this.view.status === 'connected') void this.loadHistory(roomId)
  }

  async createRoom(input: CommsRoomInput) {
    return this.roomResult(await this.request('POST', '/api/comms/rooms', input))
  }

  async updateRoom(roomId: string, input: Partial<CommsRoomInput>) {
    return this.roomResult(await this.request('PATCH', roomPath(roomId), input))
  }

  async deleteRoom(roomId: string) { await this.request('DELETE', roomPath(roomId)) }
  async send(roomId: string, input: CommsSendInput) { await this.request('POST', roomPath(roomId, '/messages'), input) }
  async dispatchFleet(room: CommsRoom, plan: FleetPlan) {
    // An older Bridge would silently drop the prerequisite and launch both turns.
    if (!this.fleetDependencies && plan.tasks.some(task => task.after?.length)) {
      throw new Error('Update and reconnect Local Bridge to run plans with explicit dependencies.')
    }
    const result = await this.request('POST', roomPath(room.id, '/fleet'), { ...plan, workspaceDir: room.workspaceDir })
    if (!object(result) || !isMessage(result.message) || !result.message.fleet) throw new Error('Check the room before retrying dispatch.')
    return result.message.id
  }
  async reviewFile(roomId: string, input: ReviewInput) {
    await this.request('POST', roomPath(roomId, '/review'), input)
  }
  async relay(roomId: string, input: CommsRelayInput) { await this.request('POST', roomPath(roomId, '/relay'), input) }
  async stop(roomId: string, runId?: string) { await this.request('POST', roomPath(roomId, '/stop'), { runId }) }
  async markRead(roomId: string) { await this.request('POST', roomPath(roomId, '/read')) }

  async promoteTodo(messageId: string) {
    const response = await this.request('POST', `/api/comms/messages/${encodeURIComponent(messageId)}/promote-todo`)
    if (!object(response) || !object(response.todo) || typeof response.todo.id !== 'string') {
      throw new Error('The bridge returned an unsupported Todo.')
    }
    return { id: response.todo.id }
  }

  async decideApproval(id: string, decision: 'approve' | 'abort') {
    if (this.view.status !== 'connected' || !this.transport.send({ type: decision, approvalId: id })) {
      throw new Error('Connect Local Bridge to answer this approval.')
    }
  }

  private patch(patch: Partial<CommsView>) {
    this.view = { ...this.view, ...patch }
    this.listeners.forEach(listener => listener())
  }

  private roomResult(body: unknown) {
    if (!object(body) || !isRoom(body.room)) throw new Error('The bridge returned an unsupported room.')
    return body.room
  }

  private closeRequests() {
    this.epoch++
    this.fleetDependencies = false
    this.history = null
    this.roomChanges = null
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(new Error('Bridge disconnected. Check the room before retrying.'))
    }
    this.pending.clear()
    this.patch({ rooms: [], messages: {}, totalUnread: 0, activeRoomRuns: [] })
  }

  private request(method: Method, path: string, body?: unknown): Promise<unknown> {
    if (this.view.status !== 'connected') return Promise.reject(new Error('Connect Local Bridge first.'))
    const id = `comms-${++this.requestId}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('The bridge did not answer. Check the room before retrying.'))
      }, 12_000)
      this.pending.set(id, { resolve, reject, timer })
      if (!this.transport.send({ type: 'comms.request', id, method, path, body })) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error('Could not send the Comms request.'))
      }
    })
  }

  private async loadState() {
    const epoch = this.epoch
    const sequence = this.summarySequence
    const updates = new Map<string, CommsRoom | null>()
    this.roomChanges = updates
    try {
      const body = await this.request('GET', '/api/comms/state')
      if (epoch !== this.epoch) return
      if (!object(body) || !Array.isArray(body.rooms) || !body.rooms.every(isRoom) ||
        !count(body.totalUnread) || !Array.isArray(body.activeRoomRuns) || !body.activeRoomRuns.every(isRun)) {
        throw new Error('This bridge returned an unsupported Comms snapshot.')
      }
      this.fleetDependencies = body.fleetDependencies === true
      const rooms = new Map(body.rooms.map(room => [room.id, room]))
      updates.forEach((room, id) => { if (room) rooms.set(id, room); else rooms.delete(id) })
      this.patch({
        rooms: [...rooms.values()], error: undefined,
        ...(sequence === this.summarySequence && { totalUnread: body.totalUnread, activeRoomRuns: body.activeRoomRuns }),
      })
    } catch (error) {
      if (epoch === this.epoch) this.patch({ error: error instanceof Error ? error.message : 'Could not read Comms.' })
    } finally {
      if (this.roomChanges === updates) this.roomChanges = null
    }
  }

  private async loadHistory(roomId: string) {
    const history = { roomId, events: [] as TranscriptEvent[] }
    this.history = history
    try {
      const body = await this.request('GET', roomPath(roomId, '/messages'))
      if (this.history !== history) return
      if (!object(body) || !Array.isArray(body.messages) ||
        !body.messages.every(message => isMessage(message) && message.roomId === roomId)) {
        throw new Error('The bridge returned an unsupported transcript.')
      }
      const messages = history.events.reduce<CommsMessage[]>(applyTranscriptEvent, body.messages.slice(-maxMessages))
      this.patch({ messages: { [roomId]: messages } })
    } catch (error) {
      if (this.history === history) this.patch({ error: error instanceof Error ? error.message : 'Could not read the transcript.' })
    } finally {
      if (this.history === history) this.history = null
    }
  }

  private transcript(roomId: string, event: TranscriptEvent) {
    if (roomId !== this.watchedRoomId) return
    if (this.history?.roomId === roomId) this.history.events.push(event)
    const messages = this.view.messages[roomId] ?? []
    const updated = applyTranscriptEvent(messages, event)
    if (updated !== messages) this.patch({ messages: { [roomId]: updated } })
  }

  private changeRoom(id: string, room: CommsRoom | null) {
    this.roomChanges?.set(id, room)
    const rooms = room ? this.view.rooms.slice() : this.view.rooms.filter(item => item.id !== id)
    if (room) {
      const index = rooms.findIndex(item => item.id === id)
      if (index === -1) rooms.push(room)
      else rooms[index] = room
    } else if (id === this.watchedRoomId) this.watchRoom(null)
    this.patch({ rooms })
  }

  private receive(frame: unknown) {
    if (!object(frame)) return
    switch (frame.type) {
      case 'comms.response': {
        if (typeof frame.id !== 'string') return
        const request = this.pending.get(frame.id)
        if (!request) return
        this.pending.delete(frame.id)
        clearTimeout(request.timer)
        if (typeof frame.status === 'number' && frame.status >= 200 && frame.status < 300) request.resolve(frame.body)
        else {
          const message = object(frame.body) && typeof frame.body.error === 'string' ? frame.body.error : 'Comms request failed.'
          request.reject(Object.assign(new Error(message), { status: frame.status }))
        }
        break
      }
      case 'comms_summary':
        if (count(frame.totalUnread) && Array.isArray(frame.activeRoomRuns) && frame.activeRoomRuns.every(isRun)) {
          this.summarySequence++
          this.patch({ totalUnread: frame.totalUnread, activeRoomRuns: frame.activeRoomRuns })
        }
        break
      case 'comms_room':
        if (isRoom(frame.room)) this.changeRoom(frame.room.id, frame.room)
        else if (frame.deleted === true && typeof frame.roomId === 'string') this.changeRoom(frame.roomId, null)
        break
      case 'comms_message':
        if (isMessage(frame.message)) this.transcript(frame.message.roomId, { message: frame.message })
        break
      case 'comms_stream':
        if (typeof frame.roomId === 'string' && typeof frame.messageId === 'string' && typeof frame.delta === 'string') {
          this.transcript(frame.roomId, { messageId: frame.messageId, delta: frame.delta, offset: count(frame.offset) ? frame.offset : undefined })
        }
        break
      case 'error':
        this.patch({ error: typeof frame.message === 'string' ? frame.message : 'The bridge could not handle this command.' })
        break
    }
  }
}

export function createLiveComms(endpoint: string): CommsClient {
  return new LiveCommsClient(endpoint)
}
