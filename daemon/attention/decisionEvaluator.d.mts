import type { DecisionApproval, DecisionCard, DecisionTelemetry, IntentScope } from '../../src/core/attention/decisionEngine'

export const defaultIntentScope: Readonly<IntentScope>
export function compileIntentPathRules(scope: IntentScope): { allowed: string[]; forbidden: string[] }
export function readIntentPathViolation(path: string, rules: ReturnType<typeof compileIntentPathRules>):
  'outside_workspace' | 'protected_file' | 'forbidden' | 'outside_scope' | undefined
export function isSchemaPath(path: string): boolean
export function evaluateDecisionCard(approval: DecisionApproval, scope?: IntentScope, telemetry?: DecisionTelemetry): DecisionCard
