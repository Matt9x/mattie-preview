import { ReconnectingSocket, SocketConfigurationError } from '../core/adapters/reconnectingSocket'
import type { ConnectionStatus } from '../core/types'
import type { PatrolSummary } from '../core/attention/returnBriefing'
import type { LivingSettings, VoiceCue } from './phase7Client'
import { readWeChatStatus, type WeChatStatus } from './wechatTypes'

export interface InboxItem {
  id: string; source: string; title: string; course?: string; body?: string; url?: string
  rawDueText?: string; capturedAt?: string; status?: string; attachments?: { name: string; url?: string }[]
}
export interface Todo {
  id: string; inboxId: string; title: string; course: string; source: string; dueAt: string | null
  priority: string; requirements: string[]; targetDir: string; workflowId: string; status: string
  activeRunId?: string | null; archived?: boolean; updatedAt?: string
  ddlAlertsSent?: Partial<Record<GuardianStage, string | boolean>>
  ddlPrepStatus?: 'preparing' | 'drafted' | 'needs_approval' | 'failed' | 'skipped'
}
export type GuardianStage = 'h72' | 'h24' | 'h3'
export interface Run {
  id: string; todoId: string | null; title?: string; workflowId: string; targetDir: string; status: string; currentNodeId?: string
  retryCounts: Record<string, number>; nodeLogs: Record<string, string[]>; startedAt: string; finishedAt?: string | null
  workflowSnapshot?: Workflow; completedNodeIds?: string[]; activeEdgeId?: string
}
export type ExecutionTarget = 'local' | 'instabox'
export interface ExecutionSettings { executionTarget?: ExecutionTarget; snapshotBeforeRun?: boolean }
export type WorkflowNodeType = 'trigger'|'planner'|'agent_run'|'approval_gate'|'condition'|'loop_guard'|
  'github_sync'|'email_digest'|'email_send'|'file_archive'|'web_patrol'
export interface WorkflowNodeConfig extends ExecutionSettings {
  role?:string;provider?:string;promptTemplate?:string;workingSubpath?:string;summary?:string;expression?:string;maxRetries?:number;useDefaultProvider?:boolean
  mode?:string;repositories?:string[];urls?:string[];createTodos?:boolean;unreadOnly?:boolean;sinceDays?:number;to?:string;subject?:string;body?:string
  sourceDir?:string;dryRun?:boolean;[key:string]:unknown
}
export interface WorkflowNode {
  id:string; type:WorkflowNodeType; label:string; position:{x:number;y:number}
  config:WorkflowNodeConfig
}
export interface WorkflowEdge {id:string;source:string;target:string;label?:string;sourceHandle?:string|null;targetHandle?:string|null}
export interface Workflow {
  id: string; name: string; description: string; revision?:number
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}
export interface Settings extends LivingSettings {
  plannerMode: 'api' | 'cli' | 'heuristic'; apiBaseUrl: string; apiModel: string; cliProvider: 'codex' | 'claude'
  notificationFilters: { apps: string[]; keywords: string[] }; defaultAgents: { spec: string; scaffold: string; repair: string }
  defaultWorkspaceRoot?: string; instaboxCommand?: string; instaboxAutoSnapshot?: boolean; instaboxMode?: 'real' | 'mock'
  planning?: { reviewDir: string }
}
export interface Board { inbox: InboxItem[]; todos: Todo[]; runs: Run[]; workflows: Workflow[]; settings: Settings }
interface Counts { inboxCount: number; pendingTodoCount: number; activeRunCount: number }
type Deadline = { label: string; dueAt: number }
interface View extends Counts {
  status: ConnectionStatus; error?: string; board: Board | null; commsUnread: number
  nextDeadline?: Deadline; patrolActive?: boolean; urgentAlert?: Deadline; voiceCue?: VoiceCue
  blockNudge?: { blockId: string; text: string }
  wechatStatus?: WeChatStatus
}
const emptyCounts: Counts = { inboxCount: 0, pendingTodoCount: 0, activeRunCount: 0 }
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function hasIds(value: unknown): value is {id: string}[] {
  return Array.isArray(value) && value.every(row => object(row) && typeof row.id === 'string')
}
function isBoard(value: unknown): value is Board {
  return object(value) && hasIds(value.inbox) && hasIds(value.todos) && hasIds(value.runs) &&
    hasIds(value.workflows) && object(value.settings)
}
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

function localEndpoint(value: string) {
  let url: URL
  try { url = new URL(value) } catch { throw new SocketConfigurationError('Set a valid loopback bridge URL in Connection & mode.') }
  if (!['ws:','wss:'].includes(url.protocol) || !['localhost','127.0.0.1','[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new SocketConfigurationError('Workbench needs a loopback bridge URL without credentials, query parameters or a fragment.')
  }
  return url.href
}

/** The Chromium fetch port restrictions do not apply to a user-configured bridge WebSocket. */
export class WorkbenchClient {
  private readonly transport: ReconnectingSocket
  private view: View = { ...emptyCounts, status: 'idle', board: null, commsUnread: 0 }
  private listeners = new Set<() => void>()
  private pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private expanded = false
  private epoch = 0
  private requestId = 0
  private sequence = 0
  private fetchId = 0
  private cueId = 0
  private latest: { todos?: Todo[]; runs?: Run[]; workflows?:Workflow[] } = {}
  private refreshTimer?: ReturnType<typeof setTimeout>
  private readingSettings = false
  private observeWeChat = false

  constructor(readonly endpoint: string, private readonly onPatrolSummary?: (report: PatrolSummary) => void) {
    this.transport = new ReconnectingSocket({
      endpoint: async () => localEndpoint(endpoint), onOpen: () => this.watch(), onMessage: f => this.receive(f),
      heartbeat: () => { this.transport.send({type:'ping'}) },
      onStatus: (status, error) => this.patch({status, error}),
      onClose: () => {
        this.epoch++
        clearTimeout(this.refreshTimer)
        for (const p of this.pending.values()) {
          clearTimeout(p.timer); p.reject(new Error('Bridge disconnected. Check the workbench before retrying.'))
        }
        this.pending.clear(); this.latest = {}; this.patch({ ...emptyCounts, board: null, commsUnread: 0,
          nextDeadline: undefined, patrolActive: false, urgentAlert: undefined, voiceCue: undefined, blockNudge: undefined,
          wechatStatus: undefined })
      },
    })
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  snapshot = () => this.view
  private patch(patch: Partial<View>) {
    this.view = { ...this.view, ...patch }
    this.listeners.forEach(f => f())
  }
  connect() { this.transport.connect() }
  disconnect() { this.transport.disconnect() }
  setReadingSettings(value: boolean) { this.readingSettings = value }
  setObserveWeChat(value: boolean) {
    if (this.observeWeChat === value) return
    this.observeWeChat = value
    if (!value) this.patch({ wechatStatus: undefined })
    if (this.view.status === 'connected') this.watch()
  }
  setExpanded(expanded: boolean) {
    if (this.expanded === expanded) return
    this.expanded = expanded
    this.epoch++
    this.latest = {}; clearTimeout(this.refreshTimer)
    if (!expanded) this.patch({ board: null })
    if (this.view.status === 'connected') this.watch()
  }
  private watch() {
    this.transport.send({type:'workbench.subscribe', countsOnly: !this.expanded, commsSummary:true, wechatStatus:this.observeWeChat})
    if (this.expanded) void this.refresh()
  }
  async refresh() {
    if (!this.expanded || this.view.status !== 'connected') return
    const epoch = this.epoch, sequence = this.sequence, fetchId = ++this.fetchId
    try {
      const body = await this.request('GET', '/api/workbench')
      if (epoch !== this.epoch || fetchId !== this.fetchId) return
      if (!isBoard(body)) throw new Error('This bridge returned an unsupported workbench snapshot.')
      this.patch({ board: sequence === this.sequence ? body : {...body, ...this.latest}, error: undefined })
    } catch (error) {
      if (epoch === this.epoch && fetchId === this.fetchId) this.patch({error: error instanceof Error ? error.message : 'Could not read the workbench.'})
    }
  }
  request(method: Method, path: string, body?: unknown): Promise<unknown> {
    if (this.view.status !== 'connected') return Promise.reject(new Error('Connect to the local bridge first.'))
    const id = 'wb-' + (++this.requestId)
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('No bridge response. Check the workbench before retrying.'))
      }, method === 'GET' ? 12_000 : 120_000)
      this.pending.set(id, {timer,resolve,reject})
      if (!this.transport.send({type:'workbench.request',id,method,path,body})) {
        clearTimeout(timer); this.pending.delete(id); reject(new Error('Could not send the workbench request.'))
      }
    })
  }
  private receive(frame: unknown) {
    if (!object(frame)) return
    if (frame.type === 'wechat_status') {
      const status = this.observeWeChat && readWeChatStatus(frame)
      if (status) this.patch({ wechatStatus: status })
      return
    }
    if (frame.type === 'attention_patrol') {
      const { id, projectLabel, summary } = frame
      if (typeof id === 'string' && id && typeof projectLabel === 'string' && projectLabel && typeof summary === 'string') {
        this.onPatrolSummary?.({ id, projectLabel, summary })
      }
      return
    }
    if (frame.type === 'jarvis_voice_cue') {
      const { text, category, urgent } = frame
      if (typeof text === 'string' && text && (category === 'briefing' || category === 'ddl' || category === 'approval' || category === 'nudge')) {
        this.patch({ voiceCue: { id: String(++this.cueId), text, category, urgent: urgent === true } })
      }
      return
    }
    if (frame.type === 'jarvis_alert' && object(frame.payload) && frame.payload.kind === 'time_block_nudge') {
      const { blockId, text } = frame.payload
      if (typeof blockId === 'string' && typeof text === 'string') this.patch({ blockNudge: { blockId, text } })
      return
    }
    if (frame.type === 'jarvis_alert' && object(frame.payload) && frame.payload.urgent === true) {
      const { title, dueAt } = frame.payload
      if (typeof title === 'string' && typeof dueAt === 'string' && Number.isFinite(Date.parse(dueAt))) {
        this.patch({ urgentAlert: { label: title, dueAt: Date.parse(dueAt) } })
      }
      return
    }
    if (frame.type === 'comms_summary') {
      const {totalUnread}=frame
      if(typeof totalUnread==='number' && Number.isSafeInteger(totalUnread) && totalUnread>=0 && totalUnread!==this.view.commsUnread){
        this.patch({commsUnread:totalUnread})
      }
      return
    }
    if (frame.type === 'workbench.response' && typeof frame.id === 'string') {
      const call = this.pending.get(frame.id)
      if (!call) return
      clearTimeout(call.timer); this.pending.delete(frame.id)
      if (typeof frame.status === 'number' && frame.status >= 200 && frame.status < 300) call.resolve(frame.body)
      else {
        const body = object(frame.body) ? frame.body : {}
        call.reject(Object.assign(new Error(typeof body.error==='string' ? body.error.slice(0,300) : 'Workbench request failed.'), {
          status:frame.status, errors:Array.isArray(body.errors) ? body.errors.filter(e=>object(e) &&
            typeof e.code==='string' && typeof e.message==='string') : [],
        }))
      }
      return
    }
    if (frame.type === 'error') {
      if (this.expanded) this.patch({error:'This bridge could not handle the workbench request. Check that Phase 4A is running.'})
      return
    }
    if (frame.type !== 'workbench') return
    const {inboxCount, pendingTodoCount, activeRunCount} = frame
    if (![inboxCount,pendingTodoCount,activeRunCount].every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return
    const counts = {inboxCount,pendingTodoCount,activeRunCount} as Counts
    const deadline = frame.nextDeadline
    const nextDeadline = object(deadline) && typeof deadline.label === 'string' && typeof deadline.dueAt === 'string' &&
      Number.isFinite(Date.parse(deadline.dueAt)) ? { label: deadline.label, dueAt: Date.parse(deadline.dueAt) } : undefined
    const activity = { nextDeadline, patrolActive: frame.patrolActive === true }
    const inboxChanged = inboxCount !== this.view.inboxCount
    if (this.expanded) {
      this.sequence++
      if (hasIds(frame.todos)) this.latest.todos = frame.todos as Todo[]
      if (hasIds(frame.runs)) this.latest.runs = frame.runs as Run[]
      if (hasIds(frame.workflows)) this.latest.workflows = frame.workflows as Workflow[]
      this.patch({...counts, ...activity, ...(this.view.board ? {board:{...this.view.board,...this.latest}} : {})})
      // Inbox and settings live in the full snapshot. The streamed lists cover todos and runs.
      if (inboxChanged || this.readingSettings) {
        clearTimeout(this.refreshTimer)
        this.refreshTimer = setTimeout(() => void this.refresh(), inboxChanged ? 70 : 240)
      }
    } else this.patch({...counts, ...activity})
  }
}
