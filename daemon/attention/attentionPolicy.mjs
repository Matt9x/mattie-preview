export const isAttentionPosture = value => value === 'deep_work' || value === 'co_pilot' || value === 'away'
export const maxFocusNoteLength = 200
const singleLine = /[\x00-\x1f\x7f\u2028\u2029]+/g
const normalizeFocusNote = value => value.replace(singleLine, ' ').trim().slice(0, maxFocusNoteLength)

export function defaultAttentionContract(now = 0) {
  return { posture: 'co_pilot', focusNote: '', autoDeepWorkOnFocus: true, cameraGlideOnIntervention: true,
    updatedAt: now, postureEnteredAt: now }
}

export function isAttentionContract(value) {
  return Boolean(value && isAttentionPosture(value.posture) && typeof value.focusNote === 'string' &&
    value.focusNote === normalizeFocusNote(value.focusNote) && typeof value.autoDeepWorkOnFocus === 'boolean' &&
    typeof value.cameraGlideOnIntervention === 'boolean' && Number.isSafeInteger(value.updatedAt) &&
    Number.isSafeInteger(value.postureEnteredAt) && value.postureEnteredAt >= 0 && value.postureEnteredAt <= value.updatedAt &&
    (value.previousPostureBeforeFocus === undefined || isAttentionPosture(value.previousPostureBeforeFocus)))
}

export function updateAttentionContract(contract, patch, now) {
  // Focus owns the effective posture. Explicit choices change its restore target.
  const overridden = contract.previousPostureBeforeFocus !== undefined
  const restore = overridden ? patch.posture ?? contract.previousPostureBeforeFocus : undefined
  const posture = overridden ? contract.posture : patch.posture ?? contract.posture
  const focusNote = patch.focusNote === undefined ? contract.focusNote : normalizeFocusNote(patch.focusNote)
  const autoDeepWorkOnFocus = patch.autoDeepWorkOnFocus ?? contract.autoDeepWorkOnFocus
  const cameraGlideOnIntervention = patch.cameraGlideOnIntervention ?? contract.cameraGlideOnIntervention
  if (restore === contract.previousPostureBeforeFocus && posture === contract.posture &&
      focusNote === contract.focusNote && autoDeepWorkOnFocus === contract.autoDeepWorkOnFocus &&
      cameraGlideOnIntervention === contract.cameraGlideOnIntervention) return contract
  const updatedAt = Math.max(contract.updatedAt, now)
  return { ...contract, ...(overridden && { previousPostureBeforeFocus: restore }),
    posture, focusNote, autoDeepWorkOnFocus, cameraGlideOnIntervention, updatedAt,
    postureEnteredAt: posture === contract.posture ? contract.postureEnteredAt : updatedAt }
}

export function coupleAttentionContractToFocus(contract, previousFocus, nextFocus, now) {
  const before = previousFocus?.phase ?? 'idle'
  const after = nextFocus.phase
  if (after === 'idle' && contract.previousPostureBeforeFocus !== undefined) {
    const { previousPostureBeforeFocus, ...normal } = contract
    const restored = updateAttentionContract(normal, { posture: previousPostureBeforeFocus }, now)
    return { ...restored, updatedAt: Math.max(restored.updatedAt, now) }
  }
  if (before === 'idle' && after !== 'idle' && contract.autoDeepWorkOnFocus && contract.previousPostureBeforeFocus === undefined) {
    return { ...updateAttentionContract(contract, { posture: 'deep_work' }, now),
      previousPostureBeforeFocus: contract.posture, updatedAt: Math.max(contract.updatedAt, now) }
  }
  return contract
}

export const shieldsAttention = (focus, contract) => contract ? contract.posture !== 'co_pilot' :
  Boolean(focus && focus.phase !== 'idle' && focus.suppressNonUrgentAlerts)
export const isCriticalIntent = status => status === 'high_risk' || status === 'scope_conflict'

export function approvalIsUrgent(timestamp, expiresAt, now) {
  const remaining = expiresAt === undefined ? Infinity : expiresAt - now
  return (remaining >= 0 && remaining <= 60_000) || (timestamp >= 0 && now - timestamp >= 300_000)
}

export function evaluateAttentionBreakthrough(contract, card, focus, now) {
  if (!card || contract?.posture === 'away') return false
  return !shieldsAttention(focus, contract) || isCriticalIntent(card.intentStatus) ||
    approvalIsUrgent(card.timestamp, card.expiresAt, now)
}

export function shouldBreakThroughShield(card, focus, now, contract) {
  return evaluateAttentionBreakthrough(contract, card, focus, now)
}
