import type { IntentContract } from '../../src/core/attention/intentContract'
import type { ContextSnapshot, ExecutionStep } from '../../src/core/governance/causalEngine'

export function sweepCausalConsistency(
  steps: readonly ExecutionStep[], contract?: IntentContract, latestContext?: ContextSnapshot,
  previousContext?: ContextSnapshot | readonly ContextSnapshot[], options?: { validateCurrentIntent?: boolean },
): ExecutionStep[]

export function rescopeExecutionStep(
  step: ExecutionStep, contract: IntentContract | undefined, latestContext: ContextSnapshot | undefined, note: string, now: number,
): ExecutionStep | undefined
