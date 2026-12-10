import type { ConnectionStatus, ReportConnection } from '../types'

interface SocketOptions {
  endpoint: string | ((signal: AbortSignal) => Promise<string>)
  onStatus: ReportConnection
  onMessage(frame: unknown): void
  onOpen?(): void
  onClose?(): void
  heartbeat?(): void
  waitForReady?: boolean
  failureMessage?: string
}

/** A user-editable setting must change before another automatic attempt would help. */
export class SocketConfigurationError extends Error {}

/** Owns one socket generation, its asynchronous credential exchange, and all its timers. */
export class ReconnectingSocket {
  private active = false
  private status: ConnectionStatus = 'idle'
  private attempt = 0
  private socket: WebSocket | null = null
  private controller: AbortController | null = null
  private retry?: ReturnType<typeof setTimeout>
  private deadline?: ReturnType<typeof setTimeout>
  private pulse?: ReturnType<typeof setInterval>

  constructor(private readonly options: SocketOptions) {}

  connect() {
    if (this.active) return
    this.active = true
    this.attempt = 0
    this.open()
  }

  disconnect() {
    this.active = false
    clearTimeout(this.retry)
    this.close()
    this.report('idle')
  }

  /** Called after application-level negotiation, not just the HTTP upgrade. */
  ready() {
    if (this.socket?.readyState !== WebSocket.OPEN) return
    clearTimeout(this.deadline)
    this.report('connected')
  }

  send(frame: unknown): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      this.notice('The connection is offline. Reconnect before sending a command.')
      return false
    }
    try {
      this.socket.send(JSON.stringify(frame))
      return true
    } catch {
      this.retryConnection('Could not send the message. Its delivery was not confirmed.')
      return false
    }
  }

  notice(message: string) {
    this.options.onStatus(this.status, message)
  }

  retryConnection(message: string) {
    if (!this.active) return
    this.close()
    clearTimeout(this.retry)
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(this.attempt++, 4))
    this.report('reconnecting', message)
    this.retry = setTimeout(() => this.open(), delay)
  }

  fail(message: string) {
    this.active = false
    clearTimeout(this.retry)
    this.close()
    this.report('error', message)
  }

  private report(status: ConnectionStatus, message?: string) {
    this.status = status
    this.options.onStatus(status, message)
  }

  private close() {
    this.controller?.abort()
    this.controller = null
    clearTimeout(this.deadline)
    clearInterval(this.pulse)
    const socket = this.socket
    this.socket = null
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
      if (socket.readyState < WebSocket.CLOSING) socket.close()
    }
    this.options.onClose?.()
  }

  private async open() {
    if (!this.active) return
    const controller = new AbortController()
    this.controller = controller
    if (this.attempt === 0) this.report('connecting')
    this.deadline = setTimeout(() => this.retryConnection('The connection handshake timed out.'), 15_000)
    const failure = this.options.failureMessage ?? 'Could not reach the WebSocket endpoint.'
    try {
      const endpoint = typeof this.options.endpoint === 'string'
        ? this.options.endpoint : await this.options.endpoint(controller.signal)
      if (controller.signal.aborted) return
      const url = new URL(endpoint)
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
        throw new SocketConfigurationError('Use a ws:// or wss:// endpoint without embedded credentials or fragments.')
      }
      const socket = new WebSocket(url.href)
      this.socket = socket
      socket.binaryType = 'arraybuffer'
      let waitingForHeartbeat = false
      socket.onopen = () => {
        if (controller.signal.aborted) return
        if (!this.options.waitForReady) this.ready()
        this.options.onOpen?.()
        if (controller.signal.aborted || !this.options.heartbeat) return
        const opened = Date.now()
        this.pulse = setInterval(() => {
          if (waitingForHeartbeat) {
            this.retryConnection('The server stopped responding. Reconnecting…')
            return
          }
          if (Date.now() - opened >= 30_000 && this.status === 'connected') this.attempt = 0
          waitingForHeartbeat = true
          this.options.heartbeat?.()
        }, 15_000)
      }
      socket.onmessage = event => {
        if (controller.signal.aborted) return
        waitingForHeartbeat = false
        // Bound JSON parsing before allocating a second copy of a large binary frame.
        const length = typeof event.data === 'string' ? event.data.length : event.data?.byteLength
        if (typeof length === 'number' && length > 32 * 1024 * 1024) {
          this.fail('The server sent a WebSocket frame too large to display.')
          return
        }
        const text = typeof event.data === 'string' ? event.data
          : event.data instanceof ArrayBuffer ? new TextDecoder().decode(event.data) : null
        if (text === null) return
        try { this.options.onMessage(JSON.parse(text)) }
        catch { this.notice('The server sent an unreadable message.') }
      }
      socket.onerror = () => { if (!controller.signal.aborted) this.retryConnection(failure) }
      socket.onclose = () => { if (!controller.signal.aborted) this.retryConnection(failure) }
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof SocketConfigurationError) this.fail(error.message)
      else if (error instanceof TypeError && typeof this.options.endpoint === 'string') this.fail('Invalid WebSocket endpoint.')
      else this.retryConnection(failure)
    }
  }
}
