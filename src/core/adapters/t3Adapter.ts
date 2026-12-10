import { applyDeskEvent } from '../deskStore'
import type { AbortOptions, AdjustmentResult, AdjustmentTarget, DeskAdapter, DeskEvent, ReportConnection } from '../types'
import { ReconnectingSocket, SocketConfigurationError } from './reconnectingSocket'
import { T3Mapper } from './t3Mapper'

// t3 v0.1.13 (bc0f04da94f6): Effect RPC JSON, orchestration protocol 2.
// Upstream contracts: packages/contracts/src/{orchestrationV2,environment,rpc}.ts
type Request =
  | { kind: 'shell' }
  | { kind: 'thread'; threadId: string }
  | { kind: 'output'; threadId: string; itemId: string }
  | { kind: 'output-details'; threadId: string; itemId: string }
  | { kind: 'command'; key: string; deadline: ReturnType<typeof setTimeout>; resolve(result: AdjustmentResult): void }

type T3ControlCommand =
  | { type: 'runtime-request.respond'; requestId: string; decision: 'accept' | 'decline' }
  | { type: 'run.interrupt'; runId: string; holdQueue: boolean }
  | { type: 'queue.resume' }
  | { type: 'message.dispatch'; messageId: string; createdBy: 'user'; creationSource: 'web'; text: string;
      attachments: []; dispatchMode: { type: 'queue_after_active' } }

const readOnlyFailure = /read[ -]?only|permission denied|forbidden|not authorized|orchestration:operate/i

function newId(prefix: string) {
  const bytes = crypto.getRandomValues(new Uint32Array(4))
  return prefix + Array.from(bytes, value => value.toString(16).padStart(8, '0')).join('')
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function connectionUrl(endpoint: string, token: string, signal: AbortSignal) {
  let url: URL
  try { url = new URL(endpoint) }
  catch { throw new SocketConfigurationError('Invalid T3 endpoint URL.') }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new SocketConfigurationError('Use a ws:// or wss:// T3 endpoint and enter its access token separately.')
  }
  if (url.pathname === '/') url.pathname = '/ws'
  url.searchParams.set('orchestrationProtocol', '2')
  if (!token) return url.href

  // A browser cannot set WebSocket Authorization headers. Exchange the bearer
  // for a fresh short-lived ticket on this origin for every socket generation.
  const ticketUrl = new URL('/api/auth/websocket-ticket/rpc', url)
  ticketUrl.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  const response = await fetch(ticketUrl, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, signal,
    credentials: 'omit', cache: 'no-store', redirect: 'error',
  })
  if (response.status === 401 || response.status === 403) {
    throw new SocketConfigurationError('T3 refused the access token. Enter an unexpired T3 bearer session token.')
  }
  if (response.status === 404 || response.status === 426) {
    throw new SocketConfigurationError('This endpoint does not support the T3 v0.1.13 RPC ticket API.')
  }
  if (!response.ok) throw new Error('T3 ticket exchange unavailable.')
  const payload: unknown = await response.json()
  if (!record(payload) || typeof payload.ticket !== 'string' || !payload.ticket.trim()) {
    throw new SocketConfigurationError('The T3 endpoint returned an invalid WebSocket ticket.')
  }
  url.searchParams.set('wsTicket', payload.ticket)
  return url.href
}

function failureMessage(exit: unknown) {
  if (!record(exit) || !Array.isArray(exit.cause)) return 'The T3 request was rejected.'
  for (const cause of exit.cause) {
    if (!record(cause)) continue
    const detail = cause.error
    if (record(detail) && typeof detail.message === 'string') return 'T3: ' + detail.message.slice(0, 240)
  }
  return 'T3 rejected the request. Check the token permissions and server version.'
}

export class T3Adapter implements DeskAdapter {
  private readonly transport: ReconnectingSocket
  private readonly mapper = new T3Mapper()
  private readonly requests = new Map<string, Request>()
  private readonly initializedThreads = new Set<string>()
  private readonly commandStreams = new Map<string, { itemId: string; requestId: string; detailId?: string }>()
  private shellReady = false
  private generation = 0
  private sequence = 0

  constructor(endpoint: string, token: string | undefined, report: ReportConnection,
    private readonly event: (update: DeskEvent) => void = applyDeskEvent) {
    this.transport = new ReconnectingSocket({
      endpoint: signal => connectionUrl(endpoint, token?.trim() ?? '', signal),
      failureMessage: token?.trim()
        ? 'Could not connect to T3. Check the endpoint, bearer token and server availability.'
        : 'Could not open T3. Check the endpoint and enter a bearer from t3 auth session issue if this browser has no T3 session.',
      waitForReady: true, onStatus: report,
      onOpen: () => { this.request('orchestration.subscribeShell', {}, { kind: 'shell' }) },
      onClose: () => this.reset(),
      onMessage: frame => {
        for (const message of Array.isArray(frame) ? frame : [frame]) this.receive(message)
      },
      heartbeat: () => { this.transport.send({ _tag: 'Ping' }) },
    })
  }

  connect() { this.transport.connect() }
  disconnect() { this.transport.disconnect() }

  async approve(approvalId: string, slotId?: string) {
    const target = slotId === undefined ? this.mapper.approval(approvalId) : this.mapper.target(slotId)
    if (this.controlFailure(target?.threadId) || !target || target.approvalId !== approvalId) return false
    const result = await this.respond(target.threadId, approvalId, 'accept')
    return result.status === 'forwarded'
  }

  pause(slotId: string) {
    const target = this.mapper.target(slotId)
    if (this.controlFailure(target?.threadId) || !target) return
    if (target.queueHeld) {
      this.dispatch(target.threadId, { type: 'queue.resume' })
    } else if (target.runId) {
      // This is the upstream Stop/hold-queue command. Only queued work can resume.
      this.dispatch(target.threadId, { type: 'run.interrupt', runId: target.runId, holdQueue: true })
    } else {
      this.transport.notice('This T3 thread has no active run to interrupt or held queue to resume.')
    }
  }

  adjustDecision(approvalId: string, guidance: string, options?: AdjustmentTarget): Promise<AdjustmentResult> {
    const target = options?.sessionId === undefined ? this.mapper.approval(approvalId) : this.mapper.target(options.sessionId)
    if (!target) {
      return Promise.resolve(this.shellReady ? this.failure('stale', 'This T3 approval is no longer pending.') :
        this.failure('disconnected', 'T3 is offline or synchronizing. No command was sent.'))
    }
    return this.abort('t3:' + target.threadId, { approvalId, guidance, actor: options?.actor })
  }

  async abort(slotId: string, options: AbortOptions = {}): Promise<AdjustmentResult> {
    const target = this.mapper.target(slotId)
    const blocked = this.controlFailure(target?.threadId)
    if (blocked || !target) return blocked ?? this.failure('stale', 'This T3 thread is no longer available.')
    if (options.approvalId !== undefined && target.approvalId !== options.approvalId) {
      return this.failure('stale', 'This T3 approval is no longer pending on the selected thread.')
    }
    const generation = this.generation
    const { threadId, approvalId, runId } = target
    const guidance = options.guidance?.trim()
    const response = approvalId ? await this.respond(threadId, approvalId, 'decline') :
      runId ? await this.dispatch(threadId, { type: 'run.interrupt', runId, holdQueue: !guidance }) :
        this.failure('stale', 'This T3 thread has no active run or pending approval.')
    if (!guidance || response.status !== 'forwarded') return response
    if (generation !== this.generation) return this.failure('disconnected', 'T3 disconnected before it received the guidance.')
    const unavailable = this.controlFailure(threadId)
    if (unavailable) return unavailable
    const result = await this.dispatch(threadId, {
      type: 'message.dispatch', messageId: newId('mattie-message-'), createdBy: 'user', creationSource: 'web',
      text: guidance, attachments: [], dispatchMode: { type: 'queue_after_active' },
    })
    return result.status === 'forwarded' ? { status: 'dispatched', dispatchedToThread: true } : result
  }

  private respond(threadId: string, requestId: string, decision: 'accept' | 'decline') {
    return this.dispatch(threadId, { type: 'runtime-request.respond', requestId, decision })
  }

  private controlFailure(threadId?: string) {
    if (!this.shellReady) return this.failure('disconnected', 'T3 is offline or synchronizing. No command was sent.')
    if (!threadId || !this.initializedThreads.has(threadId)) {
      return this.failure('stale', 'This T3 target is no longer available or is still synchronizing.')
    }
  }

  private failure(status: AdjustmentResult['status'], message: string): AdjustmentResult {
    this.transport.notice(message)
    return { status, dispatchedToThread: false, message }
  }

  private async dispatch(threadId: string, command: T3ControlCommand): Promise<AdjustmentResult> {
    if ([...this.requests.values()].some(pending => pending.kind === 'command' && pending.key === threadId)) {
      return this.failure('busy', 'Waiting for T3 to acknowledge the previous command.')
    }
    return new Promise(resolve => {
      const id = String(++this.sequence)
      const deadline = setTimeout(() => {
        this.requests.delete(id)
        resolve(this.failure('unconfirmed', 'T3 did not acknowledge the command. Check the thread before retrying.'))
      }, 15_000)
      this.requests.set(id, { kind: 'command', key: threadId, deadline, resolve })
      if (!this.transport.send({ _tag: 'Request', id, tag: 'orchestration.dispatchCommand', headers: [],
        payload: { ...command, threadId, commandId: newId('mattie-') } })) {
        clearTimeout(deadline)
        this.requests.delete(id)
        resolve({ status: 'disconnected', dispatchedToThread: false, message: 'The T3 command could not be delivered.' })
      }
    })
  }

  private request(tag: string, payload: unknown, context: Request) {
    const id = String(++this.sequence)
    this.requests.set(id, context)
    if (this.transport.send({ _tag: 'Request', id, tag, payload, headers: [] })) return id
    this.requests.delete(id)
  }

  private reset() {
    this.generation++
    for (const request of this.requests.values()) {
      if (request.kind !== 'command') continue
      clearTimeout(request.deadline)
      request.resolve({ status: 'disconnected', dispatchedToThread: false, message: 'T3 disconnected before confirming delivery.' })
    }
    this.requests.clear()
    this.initializedThreads.clear()
    this.commandStreams.clear()
    this.shellReady = false
    this.mapper.resetCursors()
  }

  private receive(message: unknown) {
    if (!record(message)) return
    if (message._tag === 'Defect') {
      this.transport.retryConnection('T3 reported a protocol failure. Reconnecting…')
      return
    }
    const { requestId } = message
    if (typeof requestId !== 'string' && typeof requestId !== 'number') return
    const id = String(requestId)
    const request = this.requests.get(id)
    if (!request) return
    if (message._tag === 'Exit') {
      this.requests.delete(id)
      const error = !record(message.exit) || message.exit._tag !== 'Success'
      if (request.kind === 'command') {
        clearTimeout(request.deadline)
        if (error) {
          const failure = failureMessage(message.exit)
          request.resolve(this.failure(readOnlyFailure.test(failure) ? 'read_only' : 'rejected', failure))
        } else request.resolve({ status: 'forwarded', dispatchedToThread: false })
      } else if (request.kind === 'output') {
        const stream = this.commandStreams.get(request.threadId)
        if (!error && stream?.requestId === id && this.mapper.commandNeedsExitCode(request.threadId, request.itemId)) {
          stream.detailId = this.request('orchestration.getTurnItem', {
            threadId: request.threadId, itemId: request.itemId,
          }, { ...request, kind: 'output-details' })
        }
      } else if (request.kind === 'output-details') {
        if (!error && record(message.exit) && record(message.exit.value)) {
          this.mapper.commandDetails(request.threadId, request.itemId, message.exit.value.item).forEach(this.event)
        }
      } else if (error) {
        if (request.kind === 'shell') this.transport.fail(failureMessage(message.exit))
        else {
          this.initializedThreads.delete(request.threadId)
          this.stopCommandStream(request.threadId)
          this.transport.notice(failureMessage(message.exit))
        }
      } else {
        this.transport.retryConnection('The T3 subscription ended. Refreshing the desk…')
      }
      return
    }
    if (message._tag !== 'Chunk' || !Array.isArray(message.values) ||
      request.kind === 'command' || request.kind === 'output-details') return
    for (const item of message.values) {
      if (!record(item)) continue
      if (request.kind === 'shell') {
        this.mapper.shell(item).forEach(this.event)
        if (!this.shellReady && this.mapper.shellReady) {
          this.shellReady = true
          this.transport.ready()
        }
      } else if (request.kind === 'thread') {
        const events = this.mapper.thread(request.threadId, item)
        events.forEach(this.event)
        if (this.mapper.threadReady(request.threadId)) this.initializedThreads.add(request.threadId)
      } else {
        this.mapper.commandOutput(request.threadId, request.itemId, item).forEach(this.event)
      }
    }
    this.transport.send({ _tag: 'Ack', requestId })
    if (request.kind === 'shell' && this.shellReady) this.subscribeThreads()
    if (request.kind === 'thread') this.subscribeCommandOutput(request.threadId)
  }

  private subscribeThreads() {
    const missing = new Set(this.mapper.threadIds())
    for (const [id, request] of this.requests) {
      if (request.kind !== 'thread') continue
      if (missing.delete(request.threadId)) continue
      this.requests.delete(id)
      this.initializedThreads.delete(request.threadId)
      this.stopCommandStream(request.threadId)
      this.transport.send({ _tag: 'Interrupt', requestId: id })
    }
    for (const threadId of missing) {
      this.request('orchestration.subscribeThread', { threadId, acceptBoundedSnapshot: true }, { kind: 'thread', threadId })
    }
  }

  private subscribeCommandOutput(threadId: string) {
    const itemId = this.mapper.commandTarget(threadId)
    if (itemId === this.commandStreams.get(threadId)?.itemId) return
    this.stopCommandStream(threadId)
    if (!itemId) return
    const requestId = this.request('orchestration.subscribeCommandOutput', { threadId, itemId }, { kind: 'output', threadId, itemId })
    if (requestId) this.commandStreams.set(threadId, { itemId, requestId })
  }

  private stopCommandStream(threadId: string) {
    const stream = this.commandStreams.get(threadId)
    if (!stream) return
    this.commandStreams.delete(threadId)
    for (const requestId of [stream.requestId, stream.detailId]) {
      if (requestId && this.requests.delete(requestId)) this.transport.send({ _tag: 'Interrupt', requestId })
    }
  }
}
