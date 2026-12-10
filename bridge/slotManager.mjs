// Four physical slots. A session keeps its identity while its latest state waits in FIFO order.
const slotCount = 4
export const terminal = status => status === 'IDLE' || status === 'COMPLETED'

export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

export class SlotManager {
  constructor(idleReleaseMs, maxQueued = 64) {
    this.idleReleaseMs = idleReleaseMs
    this.maxQueued = maxQueued
    this.assigned = Array(slotCount).fill(null)
    this.queued = new Map()
    this.order = 0
  }

  availableIndex() {
    const empty = this.assigned.indexOf(null)
    if (empty !== -1) return empty
    let oldest
    for (const lease of this.assigned) {
      if (!lease.managed && terminal(lease.state.status) && (!oldest || lease.lastSeenAt < oldest.lastSeenAt ||
          (lease.lastSeenAt === oldest.lastSeenAt && lease.order < oldest.order))) oldest = lease
    }
    return oldest?.index ?? -1
  }

  touch(lease, now = Date.now()) {
    lease.lastSeenAt = now
    lease.order = ++this.order
  }

  claim({ slotIndex, id, sessionId, provider }, incomingStatus) {
    const explicit = slotIndex !== undefined
    if (explicit && (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slotCount)) {
      throw new RequestError(400, 'slotIndex must be 0–3.')
    }
    const occupant = explicit ? this.assigned[slotIndex] : null
    if (!explicit && (!provider || (!sessionId && !id))) {
      throw new RequestError(400, 'Automatic allocation requires a provider and sessionId or id.')
    }
    if (occupant && !sessionId && !id && !occupant.explicit) {
      throw new RequestError(409, 'Identify the session that owns this slot.')
    }
    const identity = sessionId ?? id ?? occupant?.identity ?? ('slot-' + slotIndex)
    provider ??= occupant?.identity === identity ? occupant.state.provider : 'Local'
    const key = JSON.stringify([provider, identity])
    const existing = this.queued.get(key) ?? this.assigned.find(lease => lease?.key === key)
    if (existing) {
      if (explicit && existing.index !== slotIndex) throw new RequestError(409, 'Session already assigned or queued.')
      if (existing.state.status === 'NEEDS_APPROVAL') throw new RequestError(409, 'This session is waiting for approval.')
      return existing
    }
    // A delayed or retried Stop may outlive its lease. It has no active work to display.
    if (!explicit && terminal(incomingStatus)) return null
    if (occupant && (occupant.managed || !terminal(occupant.state.status))) throw new RequestError(409, 'Finish the current agent before reassigning the slot.')
    const index = explicit ? slotIndex : this.availableIndex()
    if (index === -1 && this.queued.size >= this.maxQueued) throw new RequestError(429, 'Session queue is full.')

    // The UI targets a globally unique slot ID. Providers can reuse the same upstream session ID.
    const preferredId = id ?? identity
    const ids = new Set()
    for (let i = 0; i < slotCount; i++) {
      if (!explicit || i !== index) ids.add('slot-' + i)
      if (this.assigned[i]) ids.add(this.assigned[i].state.id)
    }
    for (const lease of this.queued.values()) ids.add(lease.state.id)
    let displayId = preferredId
    if (explicit && id && ids.has(id) && this.assigned[index]?.state.id !== id) throw new RequestError(409, 'This ID belongs to another slot.')
    for (let n = 1; ids.has(displayId); n++) {
      const suffix = '~' + n
      displayId = preferredId.slice(0, 128 - suffix.length) + suffix
    }
    const lease = { key, identity, explicit, index: index === -1 ? null : index,
      state: { id: displayId, provider, status: 'IDLE' }, message: undefined }
    this.touch(lease)
    if (index === -1) this.queued.set(key, lease)
    else this.assigned[index] = lease
    return lease
  }

  promote() {
    const promoted = []
    for (const [key, lease] of this.queued) {
      const index = this.availableIndex()
      if (index === -1) break
      this.queued.delete(key)
      lease.index = index
      this.assigned[index] = lease
      promoted.push(lease)
    }
    return promoted
  }

  expire(now) {
    const released = []
    const stale = lease => !lease.managed && lease.state.status !== 'NEEDS_APPROVAL' && lease.lastSeenAt + this.idleReleaseMs <= now
    for (const [key, lease] of this.queued) if (stale(lease)) this.queued.delete(key)
    for (const lease of this.assigned) {
      if (!lease || !stale(lease)) continue
      released.push(lease.index)
      this.assigned[lease.index] = null
    }
    return released
  }

  nextExpiry() {
    let deadline = Infinity
    for (const lease of [...this.assigned, ...this.queued.values()]) {
      if (lease && !lease.managed && lease.state.status !== 'NEEDS_APPROVAL') deadline = Math.min(deadline, lease.lastSeenAt + this.idleReleaseMs)
    }
    return deadline
  }

  metadata() {
    const activeProviders = new Set()
    for (const lease of [...this.assigned, ...this.queued.values()]) {
      if (lease && !terminal(lease.state.status)) activeProviders.add(lease.state.provider)
    }
    return { queuedCount: this.queued.size, activeProviders: [...activeProviders].sort() }
  }
}
