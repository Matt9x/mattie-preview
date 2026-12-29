import type { AgentStatus } from '../src/core/types'

export type TaskStatus = 'queued' | 'waiting' | 'running' | 'reviewing' | 'awaiting' | 'paused' |
  'taken_over' | 'ready' | 'verified' | 'blocked' | 'failed' | 'canceled'
export type VeyraAction = 'approve' | 'reject'
export interface VeyraDecision {
  decisionId: string
  title: string
  expiresAt: string
  allowedActions: VeyraAction[]
  destinationsCount: number
  reviewRequired: boolean
  hasFileCheck: boolean
}
export interface VeyraTarget {
  origin: string
  epoch: number
  taskId: string
  revision: number
  decisionId: string
}
export type VeyraOutcome = 'applied' | 'stale' | 'forbidden' | 'rejected' | 'unavailable' | 'unconfirmed'
export interface VeyraTask {
  taskId: string
  revision: number
  taskStatus: TaskStatus
  animationStatus: AgentStatus
  verificationState: 'queued' | 'waiting_event' | 'running' | 'reviewing' | 'awaiting_decision' | 'paused' |
    'taken_over' | 'ready_unverified' | 'verified' | 'blocked' | 'failed' | 'canceled'
  verificationScope: 'file_checks_v1' | 'none'
  needsDecision: boolean
  paused: boolean
  readOnly: boolean
  decision?: VeyraDecision
  failureCategory: string | null
  taskKind: string
  displayAlias: string
  stepCount: number
  budget: { currency: 'micro_usd'; estimate: number; spent: number; limit: number; accounting: 'measured' | 'upper_bound' }
}
export interface VeyraSnapshot {
  type: 'projection.snapshot'
  protocol: 3
  direction: 'veyra_to_mattie'
  origin: string
  epoch: number
  seq: number
  observedAt: string
  availability: 'online' | 'unavailable'
  mode: 'live' | 'demo'
  tasks: VeyraTask[]
}
export function isVeyraSnapshot(value: unknown, capabilities?: string[]): value is VeyraSnapshot
export function validCapabilities(list: unknown): list is string[]

export type CameraTarget = 'overview' | 'terminal' | 'deck'
export type RemotePoint = { x:number; y:number }
export interface RemoteOffer {
  type:'desk.remote.state'
  state:'pending' | 'active'
  sessionId:string
  endedSessionId:null
  verificationCode:string
  deviceLabel:string
  remainingSeconds:number
  restoreCameraFocus:false
}
export type RemoteState = RemoteOffer | {
  type:'desk.remote.state'; state:'idle'; sessionId:null; endedSessionId:string
  verificationCode:null; deviceLabel:null; remainingSeconds:0; restoreCameraFocus:boolean
}
export type ViewportInput = {type:'desk.remote.input'; sessionId:string; seq:number} & (
  {key:'next'|'previous'|'select_slot'; activeSlotIndex:0|1|2|3} |
  {key:'focus'; cameraFocus:CameraTarget} |
  {key:'move'; cursor:RemotePoint} |
  {key:'tap'; cursor:RemotePoint; cameraFocus:'terminal'; activeSlotIndex:0|1|2|3} |
  {key:'tap'; cursor:RemotePoint; cameraFocus:'overview'}
)
export function validRemoteState(frame:unknown): frame is RemoteState
export function validViewportInput(frame:unknown): frame is ViewportInput
