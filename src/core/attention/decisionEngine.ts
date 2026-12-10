import { defaultIntentScope, evaluateDecisionCard } from '../../../daemon/attention/decisionEvaluator.mjs'
import type { DataSourceMode, DiffPreview, SlotIndex } from '../types'

export { defaultIntentScope, evaluateDecisionCard }

export interface IntentScope {
  summary: string
  allowedPaths?: string[]
  forbiddenPaths?: string[]
  allowSchemaChange?: boolean
  allowExternalSend?: boolean
  allowGitPush?: boolean
}

export interface DecisionApproval {
  id: string
  command: string
  summary: string
  diff?: DiffPreview
  paths?: string[]
  action?: 'edit' | 'schema_change' | 'email_send' | 'external_send' | 'file_delete' | 'git_push'
  rationale?: string
  schemaTableCount?: number
}

export interface DecisionTelemetry {
  slotIndex?: SlotIndex
  provider?: string
  source?: DataSourceMode
  projectLabel?: string
  timestamp?: number
  diffPreview?: DiffPreview
  testsPassed?: number
  testsTotal?: number
  diffInspected?: boolean
  expiresAt?: number
  reevaluatedFromVersion?: number
}

export interface DecisionCard {
  id: string
  slotIndex: SlotIndex
  provider: string
  source: DataSourceMode
  projectLabel: string
  timestamp: number
  headline: string
  rationale: string
  impact: string
  evidence: string
  intentStatus: 'aligned' | 'uncertain' | 'scope_conflict' | 'high_risk'
  intentReason: string
  recommendedAction: 'approve' | 'inspect' | 'adjust' | 'abort'
  recommendation: string
  diffPreview?: DiffPreview
  rawCommand: string
  contractVersion: number
  reevaluatedFromVersion?: number
  expiresAt?: number
}
