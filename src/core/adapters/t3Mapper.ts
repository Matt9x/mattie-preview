// T3 Code v0.1.13, bc0f04da94: packages/contracts/src/orchestrationV2.ts.
// The socket adapter routes Effect RPC chunks by subscription ID before calling these methods.
import type { AgentSlot, AgentStatus, CommandOutput, DeskEvent, DiffPreview, LogEntry, PendingApproval, SlotIndex } from '../types'

type Row = Record<string, unknown>
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
const records = (value: unknown) => Array.isArray(value) ? value.filter(record) : []
const id = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const label = (value: unknown, fallback: string) => id(value) ? value.trim().slice(0, 400) : fallback
const ordinal = (row: Row) => typeof row.ordinal === 'number' ? row.ordinal : 0
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const indices: SlotIndex[] = [0, 1, 2, 3]
const working = new Set(['preparing', 'starting', 'running', 'waiting'])
const stopped = new Set(['interrupted', 'failed', 'cancelled', 'rolled_back'])
const approvalKinds = new Set(['command', 'file-read', 'file-change', 'mcp-elicitation', 'permission'])
const activeCommandStates = new Set(['pending', 'running', 'waiting'])
const commandOutputLimit = 16 * 1024

function outputTail(text: string, truncated: boolean) {
  if (text.length <= commandOutputLimit) return { text, truncated }
  const offset = text.length - commandOutputLimit
  const lead = text.charCodeAt(offset)
  return { text: text.slice(lead >= 0xdc00 && lead <= 0xdfff ? offset + 1 : offset), truncated: true }
}

interface TrackedCommand {
  runId: string
  ordinal: number
  observedInRun: boolean
  streamRunning?: boolean
  output: CommandOutput
}

function commandRow(row: Row): row is Row & { id: string; runId: string; input: string } {
  return row.type === 'command_execution' && id(row.id) && id(row.runId) && id(row.input)
}

interface Shell {
  id: string
  title: string
  provider: string
  status: string
  runId?: string
  lastError?: string
  priority: number
  time: string
}

function shellRow(row: unknown): Shell | undefined {
  if (!record(row) || !id(row.id) || !id(row.status) || row.archivedAt || row.deletedAt) return
  const pending = record(row.pendingRuntimeRequest) && id(row.pendingRuntimeRequest.kind) && approvalKinds.has(row.pendingRuntimeRequest.kind)
  return {
    id: row.id, title: label(row.title, 'T3 thread'), provider: label(row.providerInstanceId, 'T3'),
    status: row.status, runId: id(row.activeRunId) ? row.activeRunId : undefined,
    lastError: id(row.lastError) ? label(row.lastError, '') : undefined,
    priority: pending ? 0 : working.has(row.status) ? 1 : row.status === 'queued' ? 2 : 3,
    time: typeof row.updatedAt === 'string' ? row.updatedAt : '',
  }
}

interface Activity { status: AgentStatus; taskLabel: string; lastLog: string }
function runActivity(status: string, error?: string): Activity {
  const active = working.has(status) || status === 'queued'
  const taskLabel = status === 'idle' ? 'Standby' : status.charAt(0).toUpperCase() + status.slice(1).replace('_', ' ')
  return { status: active ? 'THINKING' : status === 'completed' ? 'COMPLETED' : 'IDLE',
    taskLabel, lastLog: error ?? (status === 'idle' ? 'Ready for a task.' : 'Run ' + status.replace('_', ' ') + '.') }
}

function diffPreview(item: Row): DiffPreview | undefined {
  const lines = (value: string) => value.slice(0, 16000).split(/\r?\n/, 60).map(line => line.slice(0, 400))
  let preview: string[]
  if (id(item.diffStr)) preview = lines(item.diffStr)
  else if (typeof item.oldStr === 'string' || typeof item.newStr === 'string') {
    const before = typeof item.oldStr === 'string' && item.oldStr ? lines(item.oldStr).map(line => '-' + line) : []
    const after = typeof item.newStr === 'string' && item.newStr ? lines(item.newStr).map(line => '+' + line) : []
    preview = [...before.slice(0, 30), ...after.slice(0, 30)]
  } else return
  return preview.length ? { path: label(item.fileName, 'Changes'), lines: preview } : undefined
}

interface Target { threadId: string; runId?: string; approvalId?: string; queueHeld: boolean }
interface RuntimeRequest { kind: string; nodeId?: string; createdAt?: number }
class Thread {
  cursor = -1
  hydrated = false
  lifecycleSequence: number
  runBoundary = -1
  runId?: string
  runStatus: string
  activity: Activity
  diff?: DiffPreview
  diffNodeId?: string
  held = new Set<string>()
  requests = new Map<string, RuntimeRequest>()
  prompts = new Map<string, PendingApproval>()
  command?: TrackedCommand
  previous?: AgentSlot
  previousHeld = false

  constructor(public shell: Shell, readonly index: SlotIndex, seq: number) {
    this.lifecycleSequence = seq
    this.runBoundary = seq
    this.runId = shell.runId
    this.runStatus = shell.status
    this.activity = runActivity(shell.status, shell.lastError)
  }

  lifecycle(status: string, runId: string | undefined, seq: number, error?: string) {
    if (seq < this.lifecycleSequence) return
    this.lifecycleSequence = seq
    if (runId !== this.runId) this.runBoundary = seq
    if (runId !== this.runId || !working.has(status) || !working.has(this.runStatus)) {
      this.activity = runActivity(status, error)
      if (runId !== this.runId || !working.has(status)) {
        this.diff = undefined
        this.diffNodeId = undefined
        this.requests.clear()
        this.prompts.clear()
      }
    }
    this.runId = runId
    this.runStatus = status
  }

  run(row: Row, seq: number) {
    if (!id(row.id) || !id(row.status) || row.threadId !== this.shell.id) return
    if (row.status === 'queued' && row.queueHeld === true) this.held.add(row.id)
    else this.held.delete(row.id)
    if (row.status === 'queued' && this.runId) return
    if (row.status === 'completed' || stopped.has(row.status)) {
      if (this.runId === row.id) this.lifecycle(row.status, undefined, seq)
    } else if (working.has(row.status) || row.status === 'queued') {
      this.lifecycle(row.status, row.status === 'queued' ? undefined : row.id, seq)
    }
  }

  request(row: Row) {
    if (!id(row.id) || !id(row.status) || !id(row.kind) || !approvalKinds.has(row.kind)) return
    if (row.status === 'pending' && record(row.responseCapability) && row.responseCapability.type === 'live') {
      const time = typeof row.createdAt === 'string' ? Date.parse(row.createdAt) : NaN
      this.requests.set(row.id, { kind: row.kind, nodeId: id(row.nodeId) ? row.nodeId : undefined,
        createdAt: Number.isFinite(time) ? time : this.requests.get(row.id)?.createdAt })
    } else if (['resolved', 'expired', 'cancelled', 'pending'].includes(row.status)) {
      this.requests.delete(row.id)
      this.prompts.delete(row.id)
    }
  }

  item(row: Row) {
    if (row.threadId !== this.shell.id || !this.runId || row.runId !== this.runId) return
    if (row.type === 'approval_request') {
      if (id(row.requestId) && id(row.requestKind) && approvalKinds.has(row.requestKind) &&
        (row.status === 'running' || row.status === 'pending' || row.status === 'waiting')) {
        this.prompts.set(row.requestId, { id: row.requestId, command: label(row.prompt, row.requestKind),
          summary: label(row.reason, label(row.prompt, 'Approve ' + row.requestKind + '?')) })
      }
      return
    }
    switch (row.type) {
      case 'reasoning':
      case 'proposed_plan':
        this.activity = { status: 'THINKING', taskLabel: label(row.title, 'Thinking'),
          lastLog: label(row.text ?? row.markdown, 'Planning the next step.') }
        break
      case 'file_change':
        if (!id(row.fileName)) return
        this.diff = diffPreview(row)
        this.diffNodeId = id(row.nodeId) ? row.nodeId : undefined
        this.activity = { status: 'CODING', taskLabel: label(row.fileName, 'Editing'), lastLog: 'Editing ' + label(row.fileName, 'file') }
        break
      case 'command_execution':
        if (!id(row.input)) return
        this.activity = { status: 'TOOL_EXEC', taskLabel: 'Running command',
          lastLog: label(row.output, '$ ' + label(row.input, 'command')) }
        break
      case 'file_search':
      case 'web_search':
      case 'dynamic_tool':
        this.activity = { status: 'TOOL_EXEC', taskLabel: label(row.title, 'Using tool'),
          lastLog: label(row.toolName ?? row.pattern ?? row.title, row.type.replace('_', ' ')) }
        break
    }
  }

  commandItem(row: Row, historical = false) {
    if (!commandRow(row) || row.threadId !== this.shell.id) return
    const latest = this.command
    const same = latest?.output.id === row.id && latest.runId === row.runId ? latest : undefined
    const active = activeCommandStates.has(String(row.status))
    const observedInRun = active || row.runId === this.runId || same?.observedInRun === true
    if (!same && !historical && row.runId !== this.runId) return
    if (!same && latest?.runId === row.runId && ordinal(row) < latest.ordinal) return
    if (!observedInRun && typeof row.output !== 'string') return
    const previous = same?.output
    const persisted = same?.streamRunning === undefined && typeof row.output === 'string'
      ? outputTail(row.output, false) : undefined
    const output: CommandOutput = {
      id: row.id, command: row.input.slice(0, 4_096),
      text: persisted?.text ?? previous?.text ?? '',
      truncated: persisted?.truncated ?? previous?.truncated ?? false,
      running: active && same?.streamRunning !== false,
      exitCode: typeof row.exitCode === 'number' && Number.isSafeInteger(row.exitCode) ? row.exitCode : previous?.exitCode ?? null,
    }
    if (same && previous && same.observedInRun === observedInRun && output.command === previous.command && output.text === previous.text &&
      output.truncated === previous.truncated && output.running === previous.running && output.exitCode === previous.exitCode) return
    this.command = { runId: row.runId, ordinal: ordinal(row), observedInRun, streamRunning: same?.streamRunning, output }
  }

  commandFrame(itemId: string, frame: Row) {
    const command = this.command
    if (!command || command.output.id !== itemId || command.streamRunning === false ||
      (frame.kind !== 'replace' && frame.kind !== 'append') || typeof frame.text !== 'string' ||
      typeof frame.truncated !== 'boolean' || typeof frame.running !== 'boolean') return
    if (frame.kind === 'append' && command.streamRunning === undefined) return
    const previous = command.output
    const append = frame.kind === 'append'
    const tail = outputTail(append ? previous.text + frame.text : frame.text, frame.truncated || (append && previous.truncated))
    const running = frame.running && previous.running
    command.streamRunning = frame.running
    if (tail.text !== previous.text || tail.truncated !== previous.truncated || running !== previous.running) {
      command.output = { ...previous, ...tail, running }
    }
  }

  approval(): PendingApproval | undefined {
    const request = this.requests.entries().next().value
    if (!request) return
    const [requestId, { kind, createdAt }] = request
    const pending = this.prompts.get(requestId) ?? { id: requestId, command: kind, summary: 'Approve ' + kind + '?' }
    return { ...pending, requestedAt: createdAt, ...(kind === 'file-change' && { action: 'edit' as const }) }
  }

  update(): boolean {
    const approval = this.approval()
    const { status, taskLabel, lastLog } = approval
      ? { status: 'NEEDS_APPROVAL' as const, taskLabel: approval.command, lastLog: approval.summary } : this.activity
    const request = approval && this.requests.get(approval.id)
    // A patch from other work in the same run cannot establish this request's scope.
    const approvalDiff = request?.kind === 'file-change' && request.nodeId && request.nodeId === this.diffNodeId
      ? this.diff : undefined
    const slot: AgentSlot = { id: 't3:' + this.shell.id, slotIndex: this.index, name: this.shell.title,
      provider: this.shell.provider, status, taskLabel, lastLog, progress: status === 'COMPLETED' ? 1 : 0,
      diff: approval ? approvalDiff : status === 'CODING' ? this.diff : undefined, pendingApproval: approval,
      ...(this.command && { commandOutput: this.command.output }) }
    const previous = this.previous
    const paused = this.held.size > 0
    if (previous && previous.name === slot.name && previous.provider === slot.provider &&
      previous.status === status && previous.taskLabel === taskLabel && previous.lastLog === lastLog &&
      previous.diff === slot.diff && previous.commandOutput === slot.commandOutput && previous.pendingApproval?.id === approval?.id &&
      previous.pendingApproval?.requestedAt === approval?.requestedAt && this.previousHeld === paused) return false
    this.previous = slot
    this.previousHeld = paused
    return true
  }
}

export class T3Mapper {
  private catalog = new Map<string, Shell>()
  private assigned = new Map<string, Thread>()
  private shellCursor = -1
  private synchronized = false
  private logs: LogEntry[] = []
  private logId = 0

  resetCursors() {
    this.shellCursor = -1
    this.synchronized = false
    for (const thread of this.assigned.values()) {
      thread.cursor = -1
      thread.hydrated = false
      thread.lifecycleSequence = -1
      thread.runBoundary = -1
      thread.requests.clear()
      thread.prompts.clear()
      thread.held.clear()
      thread.diff = undefined
      thread.diffNodeId = undefined
      thread.activity = runActivity(thread.runStatus)
      if (thread.command) thread.command.streamRunning = undefined
    }
  }

  get shellReady() { return this.synchronized }

  threadIds() { return [...this.assigned.keys()].sort(compare) }

  target(slotId: string): Target | undefined {
    if (!this.synchronized || !slotId.startsWith('t3:')) return
    const thread = this.assigned.get(slotId.slice(3))
    if (!thread) return
    return { threadId: thread.shell.id, runId: thread.runId, approvalId: thread.approval()?.id, queueHeld: thread.held.size > 0 }
  }

  threadReady(threadId: string) { return this.assigned.get(threadId)?.hydrated === true }

  commandTarget(threadId: string) {
    const thread = this.assigned.get(threadId)
    return thread?.hydrated && thread.command?.observedInRun ? thread.command.output.id : undefined
  }

  commandNeedsExitCode(threadId: string, itemId: string) {
    const command = this.assigned.get(threadId)?.command?.output
    return command?.id === itemId && command.exitCode === null
  }

  commandOutput(threadId: string, itemId: string, frame: unknown): DeskEvent[] {
    const thread = this.assigned.get(threadId)
    if (!thread || !this.synchronized || !record(frame)) return []
    thread.commandFrame(itemId, frame)
    return this.update(thread) ? [this.snapshot()] : []
  }

  commandDetails(threadId: string, itemId: string, item: unknown): DeskEvent[] {
    const thread = this.assigned.get(threadId)
    if (!thread || !this.synchronized || thread.command?.output.id !== itemId || !record(item) || item.id !== itemId) return []
    thread.commandItem(item)
    return this.update(thread) ? [this.snapshot()] : []
  }

  approval(approvalId: string): Target | undefined {
    if (!this.synchronized) return
    const matches = [...this.assigned.values()].filter(thread => thread.approval()?.id === approvalId)
    if (matches.length === 1) return this.target('t3:' + matches[0].shell.id)
  }

  shell(value: unknown): DeskEvent[] {
    if (!record(value)) return []
    let seq: number
    if (value.kind === 'snapshot') {
      const snapshot = value.snapshot
      if (!record(snapshot) || !sequence(snapshot.snapshotSequence) || !Array.isArray(snapshot.threads)) return []
      seq = snapshot.snapshotSequence
      if (seq <= this.shellCursor) return []
      this.catalog.clear()
      for (const row of snapshot.threads) {
        const shell = shellRow(row)
        if (shell) this.catalog.set(shell.id, shell)
      }
      this.synchronized = true
    } else {
      if (!this.synchronized || !sequence(value.sequence) || value.sequence <= this.shellCursor || value.location !== 'active') return []
      seq = value.sequence
      if (value.kind === 'thread.updated') {
        const shell = shellRow(value.thread)
        if (!shell) return []
        this.catalog.set(shell.id, shell)
      } else if (value.kind === 'thread.removed' && id(value.threadId)) this.catalog.delete(value.threadId)
      else return []
    }
    this.shellCursor = seq
    const candidates = [...this.catalog.values()].sort((a, b) => a.priority - b.priority ||
      compare(b.time, a.time) || compare(a.id, b.id))
    for (const key of this.assigned.keys()) {
      if (this.catalog.has(key)) continue
      this.assigned.delete(key)
    }
    candidates.forEach((shell, position) => {
      let thread = this.assigned.get(shell.id)
      if (!thread) {
        thread = new Thread(shell, indices[position % indices.length], seq)
        this.assigned.set(shell.id, thread)
      } else if (thread.shell !== shell) {
        thread.shell = shell
        thread.lifecycle(shell.status, shell.runId, seq, shell.lastError)
      }
      this.update(thread)
    })
    return [this.snapshot()]
  }

  thread(threadId: string, value: unknown): DeskEvent[] {
    const thread = this.assigned.get(threadId)
    if (!thread || !this.synchronized || !record(value)) return []
    if (value.kind === 'snapshot') {
      const seq = value.snapshotSequence
      const p = value.projection
      if (!sequence(seq) || seq <= thread.cursor || !record(p) || !record(p.thread) || p.thread.id !== threadId ||
        !Array.isArray(p.runs) || !Array.isArray(p.turnItems) || !Array.isArray(p.runtimeRequests)) return []
      thread.cursor = seq
      thread.hydrated = true
      const runs = records(p.runs).filter(row => row.threadId === threadId && id(row.id) && id(row.status))
      thread.held = new Set(runs.filter(row => row.status === 'queued' && row.queueHeld === true).map(row => String(row.id)))
      if (seq >= thread.lifecycleSequence) {
        const newest = (a: Row, b: Row) => ordinal(b) - ordinal(a)
        const run = runs.filter(row => working.has(String(row.status))).sort(newest)[0] ?? runs.sort(newest)[0]
        if (run) thread.lifecycle(String(run.status), working.has(String(run.status)) ? String(run.id) : undefined, seq)
      }
      if (seq < thread.runBoundary) return this.update(thread) ? [this.snapshot()] : []
      thread.requests.clear()
      thread.prompts.clear()
      // Only current-run items can update activity or contribute prompt text.
      const turnItems = records(p.turnItems).sort((a, b) => ordinal(a) - ordinal(b))
      for (const item of turnItems) thread.item(item)
      const runOrdinals = new Map(runs.map(run => [run.id, ordinal(run)]))
      const runOrder = (runId: unknown) => id(runId) && runId === thread.runId ? Infinity : runOrdinals.get(runId) ?? -1
      const newestCommand = turnItems.filter(item => commandRow(item) && item.threadId === threadId && runOrder(item.runId) >= 0)
        .sort((a, b) => (runOrder(a.runId) === runOrder(b.runId)
          ? ordinal(b) - ordinal(a) : runOrder(b.runId) - runOrder(a.runId)))[0]
      if (newestCommand && runOrder(newestCommand.runId) >= runOrder(thread.command?.runId)) thread.commandItem(newestCommand, true)
      const nodeIds = new Set(records(p.nodes).filter(node => node.runId === thread.runId && id(node.id)).map(node => node.id))
      for (const request of records(p.runtimeRequests)) {
        if (thread.runId && nodeIds.has(request.nodeId)) thread.request(request)
      }
    } else if (value.kind === 'event') {
      const e = value.event
      if (!sequence(value.sequence) || value.sequence <= thread.cursor || !record(e) ||
        e.threadId !== threadId || !id(e.type) || !record(e.payload)) return []
      const row = e.payload
      if (row.threadId !== undefined && row.threadId !== threadId) return []
      thread.cursor = value.sequence
      if (e.type === 'run.updated' || e.type === 'run.created') thread.run(row, value.sequence)
      else if (e.type === 'turn-item.updated') {
        thread.commandItem(row)
        thread.item(row)
      }
      else if (e.type === 'runtime-request.updated' && thread.runId && value.sequence >= thread.runBoundary &&
        (e.runId === undefined || e.runId === thread.runId)) thread.request(row)
      else if (e.type === 'provider-session.attached' || e.type === 'provider-session.updated') {
        if (id(row.driver) && id(row.status) && !thread.runId) {
          thread.activity = { status: 'IDLE', taskLabel: label(row.driver, 'Provider'), lastLog: 'Provider session ' + label(row.status, 'updated') + '.' }
        }
      } else return []
    } else return []
    return this.update(thread) ? [this.snapshot()] : []
  }

  private update(thread: Thread) {
    const previousLog = thread.previous?.lastLog
    if (!thread.update() || !thread.previous) return false
    const { id, lastLog, slotIndex } = thread.previous
    if (lastLog !== previousLog) {
      this.logs = [...this.logs.slice(-119), { id: String(++this.logId), sessionId: id, slotIndex,
        time: Date.now(), message: lastLog }]
    }
    return true
  }

  private snapshot(): DeskEvent {
    const threads = [...this.assigned.values()]
    return { type: 'slots.snapshot', slots: threads.flatMap(thread => thread.previous ? [thread.previous] : []),
      pausedSlotIds: threads.filter(thread => thread.previousHeld).map(thread => 't3:' + thread.shell.id),
      logs: this.logs }
  }
}
