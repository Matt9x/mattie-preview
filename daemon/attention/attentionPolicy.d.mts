import type { DecisionCard } from '../../src/core/attention/decisionEngine'
import type { AttentionContract, AttentionContractPatch, AttentionPosture } from '../../src/core/attention/attentionContract'
import type { FocusState } from '../../src/core/focusState'

type ShieldState = Pick<FocusState, 'phase' | 'suppressNonUrgentAlerts'>
type ShieldCard = Pick<DecisionCard, 'timestamp' | 'expiresAt'> & { intentStatus?: DecisionCard['intentStatus'] }

export function isAttentionPosture(value: unknown): value is AttentionPosture
export const maxFocusNoteLength: number
export function defaultAttentionContract(now?: number): AttentionContract
export function isAttentionContract(value: unknown): value is AttentionContract
export function updateAttentionContract(contract: AttentionContract, patch: AttentionContractPatch, now: number): AttentionContract
export function coupleAttentionContractToFocus(contract: AttentionContract, previousFocus: Pick<FocusState, 'phase'> | undefined,
  nextFocus: Pick<FocusState, 'phase'>, now: number): AttentionContract
export function shieldsAttention(focus: ShieldState | undefined, contract?: AttentionContract): boolean
export function isCriticalIntent(status?: DecisionCard['intentStatus']): boolean
export function approvalIsUrgent(timestamp: number, expiresAt: number | undefined, now: number): boolean
export function evaluateAttentionBreakthrough(contract: AttentionContract | undefined, card: ShieldCard | undefined,
  focus: ShieldState | undefined, now: number): boolean
export function shouldBreakThroughShield(card: ShieldCard | undefined, focus: ShieldState | undefined, now: number,
  contract?: AttentionContract): boolean
