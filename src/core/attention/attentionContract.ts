import { evaluateAttentionBreakthrough as evaluatePolicy } from '../../../daemon/attention/attentionPolicy.mjs'
import type { FocusState } from '../focusState'
import type { DecisionCard } from './decisionEngine'

export type AttentionPosture = 'deep_work' | 'co_pilot' | 'away'

export interface AttentionContract {
  posture: AttentionPosture
  focusNote: string
  autoDeepWorkOnFocus: boolean
  cameraGlideOnIntervention: boolean
  updatedAt: number
  postureEnteredAt: number
  previousPostureBeforeFocus?: AttentionPosture
}

export type AttentionContractPatch = Partial<Pick<AttentionContract,
  'posture' | 'focusNote' | 'autoDeepWorkOnFocus' | 'cameraGlideOnIntervention'>>

export {
  coupleAttentionContractToFocus, defaultAttentionContract, isAttentionContract, updateAttentionContract,
} from '../../../daemon/attention/attentionPolicy.mjs'

export function evaluateAttentionBreakthrough(
  contract: AttentionContract,
  decisionCard: Pick<DecisionCard, 'intentStatus' | 'timestamp' | 'expiresAt'> | undefined,
  focusState: FocusState | undefined,
  now: number,
) {
  return evaluatePolicy(contract, decisionCard, focusState, now)
}
