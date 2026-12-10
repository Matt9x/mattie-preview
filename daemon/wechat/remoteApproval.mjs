import { randomInt } from 'node:crypto'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const codeTtlMs = 5 * 60_000
const commandPattern = /^\s*(approve|abort)\s+([a-z0-9]{4})\s*$/i
const inactive = 'This remote code is no longer active. Check the current Orange Key request on your Mattie desk.'

function mobileLine(value, limit) {
  return String(value ?? '').replace(/[\x00-\x20\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0,limit)
}

export function formatRemoteApproval(card, code, sanitize = value => value) {
  const concise = (text, limit) => mobileLine(sanitize(text), limit)
  const details = [
    concise(card.headline, 180),
    'Impact: ' + concise(card.impact, 160),
    'Intent: ' + (card.intentStatus === 'aligned' ? 'ALIGNED' : card.intentStatus === 'uncertain' ? 'UNVERIFIED' : 'CONFLICT'),
    'Mattie suggests: ' + concise(card.recommendation, 260),
  ]
  if (code) details.push('Reply "APPROVE ' + code + '" or "ABORT ' + code +
    '" within 5 min (or press the 3D Orange Key on desk).')
  return details.join('\n')
}

export function createRemoteApprovals({ now = Date.now } = {}) {
  const pending = new Map()
  // Avoid reissuing a code during the daemon lifetime, including after a disconnect.
  const issuedCodes = new Map()
  const active = gate => !gate.used && gate.attempts < 3 && now() < gate.expiresAt && gate.isPending()

  function newCode() {
    for (let attempt = 0; attempt < 64; attempt++) {
      const code = Array.from({ length:4 }, () => alphabet[randomInt(alphabet.length)]).join('')
      if (!issuedCodes.has(code)) return code
    }
    return null
  }

  return {
    issue({ approvalId, boundUserId, expiresAt, resolve, isPending }) {
      if (!approvalId || !boundUserId || pending.has(approvalId) || !isPending()) return null
      const expires = Math.min(now() + codeTtlMs, expiresAt ?? Number.POSITIVE_INFINITY)
      if (!(expires > now())) return null
      const code = newCode()
      if (!code) return null
      const gate = { approvalId, boundUserId, code, expiresAt:expires, attempts:0, used:false, resolve, isPending }
      pending.set(approvalId, gate)
      issuedCodes.set(code, { approvalId, boundUserId })
      return { code, expiresAt:expires }
    },
    isActive(approvalId) {
      const gate = pending.get(approvalId)
      return Boolean(gate && active(gate))
    },
    invalidate(approvalId, expectedCode) {
      if (expectedCode === undefined || pending.get(approvalId)?.code === expectedCode) pending.delete(approvalId)
    },
    clear() {
      pending.clear()
    },
    activeCount() {
      return [...pending.values()].filter(active).length
    },
    redactCodes(text) {
      return text.replace(/\b[A-Z0-9]{4}\b/gi, word =>
        issuedCodes.has(word.toUpperCase()) ? '[confirmation code]' : word)
    },
    handle(text, boundUserId) {
      const match = commandPattern.exec(text)
      if (!match) return { matched:false }
      const decision = match[1].toLowerCase()
      const code = match[2].toUpperCase()
      const issued = issuedCodes.get(code)
      if (issued) {
        if (issued.boundUserId !== boundUserId) return { matched:true, reply:null }
        const gate = pending.get(issued.approvalId)
        if (!gate || gate.code !== code || !active(gate)) return { matched:true, reply:inactive }
        // Claim first. A synchronous bridge resolver can reenter invalidate().
        gate.used = true
        let resolved = false
        try { resolved = gate.resolve(decision) === true } catch { /* The desk still owns the action. */ }
        pending.delete(gate.approvalId)
        if (!resolved) return { matched:true, reply:inactive }
        return { matched:true, decision, reply:decision === 'approve'
          ? 'Approved ' + code + ' — resuming on Mattie desk.'
          : 'Aborted ' + code + '.' }
      }
      const candidate = [...pending.values()].reverse().find(gate =>
        gate.boundUserId === boundUserId && active(gate))
      if (!candidate) return { matched:true, reply:inactive }
      candidate.attempts++
      return { matched:true, reply:candidate.attempts === 3
        ? 'Remote code locked after 3 invalid attempts — approve via the 3D Signal Orange key on your desk.'
        : 'Invalid remote code. Check the confirmation code in the approval message.' }
    },
  }
}
