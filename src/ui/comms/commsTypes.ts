import type { ConnectionStatus } from '../../core/types'
import type { ExecutionSettings } from '../workbenchClient'
import type { FleetPlan } from '../../../daemon/comms/fleet.mjs'

export const agentIds = ['claude', 'codex', 'zcode', 'dsh', 'antigravity', 'lead'] as const
export type AgentId = typeof agentIds[number]

export const agentProfiles: Record<AgentId, { name: string; role: string }> = {
  claude: { name: 'Claude Code', role: 'Architect' },
  codex: { name: 'Codex', role: 'Engineer' },
  zcode: { name: 'ZCode', role: 'Implementer' },
  dsh: { name: 'DeepSeek Harness', role: 'Analyst' },
  antigravity: { name: 'Antigravity', role: 'Explorer' },
  lead: { name: 'Mattie Lead', role: 'Coordinator' },
}

export interface GitSafety {
  autoBranch: boolean
  blockMainCommit: boolean
  blockPush: boolean
}

export interface CommsRoom extends ExecutionSettings {
  id: string
  kind: 'dm' | 'group'
  roomType: 'discussion' | 'workspace'
  name: string
  description: string
  pinned: boolean
  members: AgentId[]
  leadEnabled: boolean
  leadProvider: 'api' | 'claude' | 'codex' | 'heuristic'
  maxTurns: number
  workspaceDir: string | null
  gitSafety: GitSafety
  unreadCount: number
  lastMessageAt: number
  activeRunId: string | null
  branch?: string | null
  builtIn?: boolean
}

export type CommsRoomInput = Pick<CommsRoom, 'name' | 'roomType' | 'members'> & Partial<Pick<CommsRoom,
  'description' | 'pinned' | 'leadEnabled' | 'leadProvider' | 'maxTurns' | 'workspaceDir' | 'gitSafety'>> & ExecutionSettings

export interface DiffCard {
  type: 'diff'
  path: string
  lines: string[]
}

export interface SummaryCard {
  type: 'summary'
  branch?: string | null
  changedFiles: string[]
  testStatus?: string
  text?: string
}

export interface ApprovalCard {
  type: 'approval'
  id: string
  slotId?: string
  command: string
  summary: string
  status: 'pending' | 'approved' | 'aborted' | 'timeout'
  deskOnly?: boolean
}

export interface ErrorCard {
  type: 'error'
  message: string
}

export type CommsCard = DiffCard | SummaryCard | ApprovalCard | ErrorCard

export interface FleetReview {
  files: { path: string; lines: string[]; truncated: boolean; preexisting: boolean; reviewed: boolean; note?: string }[]
  omitted: number
  limited: boolean
  branch: string | null
  version: number
}

export interface ReviewInput { messageId: string; version: number; index: number; reviewed: boolean; note?: string }

export interface CommsMessage {
  fleet?: FleetPlan
  fleetId?: string
  fleetRunId?: string
  finishedAt?: number
  review?: FleetReview
  reviewError?: string
  id: string
  roomId: string
  role: 'user' | 'agent' | 'system'
  senderId: string
  senderName: string
  provider?: string
  channel?: 'wechat'
  content: string
  replyToId?: string
  mentions: string[]
  cards?: CommsCard[]
  status: 'streaming' | 'done' | 'aborted' | 'error'
  createdAt: number
}

export interface ActiveRoomRun {
  fleetId?: string
  phase?: 'waiting' | 'running' | 'comparing'
  pendingCount?: number
  id: string
  roomId: string
  turn: number
  maxTurns: number
  branch?: string | null
  agents?: AgentId[]
}

export interface CommsState {
  rooms: CommsRoom[]
  totalUnread: number
  activeRoomRuns: ActiveRoomRun[]
}

export interface CommsView extends CommsState {
  messages: Record<string, CommsMessage[]>
  status: ConnectionStatus
  error?: string
}

export interface CommsSendInput {
  content: string
  replyToId?: string
  mentions?: string[]
}

export interface CommsRelayInput {
  sourceMessageId: string
  targetAgent: AgentId
  instruction?: string
}

export interface CommsClient {
  subscribe(listener: () => void): () => void
  snapshot(): CommsView
  connect(): void
  disconnect(): void
  watchRoom(roomId: string | null): void
  createRoom(input: CommsRoomInput): Promise<CommsRoom>
  updateRoom(roomId: string, input: Partial<CommsRoomInput>): Promise<CommsRoom>
  deleteRoom(roomId: string): Promise<void>
  send(roomId: string, input: CommsSendInput): Promise<void>
  dispatchFleet(room: CommsRoom, plan: FleetPlan): Promise<string>
  reviewFile(roomId: string, input: ReviewInput): Promise<void>
  relay(roomId: string, input: CommsRelayInput): Promise<void>
  stop(roomId: string, runId?: string): Promise<void>
  markRead(roomId: string): Promise<void>
  promoteTodo(messageId: string): Promise<{ id: string }>
  decideApproval(id: string, decision: 'approve' | 'abort'): Promise<void>
}
