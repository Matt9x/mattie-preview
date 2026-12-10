import { linkAbort, postEvent, requestApproval } from '../shared/bridgeClient.mjs'
import { normalizeTool } from '../../bridge/providers/normalize.mjs'
import { createHash } from 'node:crypto'

export const name = 'mattie'

const defaults = {
  session: 'session/event', turnStart: 'turn/start', thinking: 'step/start',
  toolCall: 'tool/call', toolResult: 'tool/result', turnEnd: 'turn/end',
  approval: 'approval/request', error: 'agent/request-error',
}

function toolInput(value) {
  if (typeof value !== 'string') return value && typeof value === 'object' ? value : {}
  if (value.length > 64 * 1024) return {}
  try { return JSON.parse(value) ?? {} } catch { return {} }
}

export function apply(ctx, config = {}) {
  const events = { ...defaults, ...config.events }
  const lifetime = new AbortController()
  const commsSession = /^mattie-comms:[a-f0-9-]{36}$/.test(process.env.MATTIE_COMMS_SESSION_ID ?? '') ? process.env.MATTIE_COMMS_SESSION_ID : undefined
  const client = { bridgeUrl: commsSession ? process.env.MATTIE_BRIDGE_URL : config.bridgeUrl,
    timeoutMs: config.timeoutMs, signal: lifetime.signal }
  const sending = new Map()
  const previews = new Map()
  const disposers = []

  function identity(id) {
    if (typeof id !== 'string' || !id.trim()) return
    // Session IDs can be user-assigned, including paths. Only an opaque key is needed on the wire.
    return { sessionId: commsSession ?? ('dsh-' + createHash('sha256').update(id).digest('hex').slice(0, 24)),
      provider: 'DeepSeek Harness', name: 'DeepSeek Harness' }
  }

  // Cordis broadcasts do not await listeners. Keep writes ordered per session,
  // coalescing bursts while a previous request is in flight.
  function report(who, fields) {
    if (!who || lifetime.signal.aborted) return
    const payload = { ...who, ...fields }
    const flight = sending.get(who.sessionId)
    if (flight) { flight.latest = payload; return }
    const batch = { latest: payload }
    sending.set(who.sessionId, batch)
    void (async () => {
      try {
        while (batch.latest && !lifetime.signal.aborted) {
          const current = batch.latest
          batch.latest = undefined
          await postEvent(current, client)
        }
      } finally { sending.delete(who.sessionId) }
    })()
  }

  function bind(event, handler) {
    if (typeof event !== 'string' || !event) return
    const off = ctx.on(event, handler)
    if (typeof off === 'function') disposers.push(off)
    else if (typeof ctx.off === 'function') disposers.push(() => ctx.off(event, handler))
  }

  bind(events.session, (session, record) => {
    const who = identity(session?.id)
    if (!who || !record) return
    const data = record.data ?? {}
    switch (record.type) {
      case events.turnStart:
      case events.thinking:
        report(who, { status: 'THINKING', taskLabel: 'Thinking', log: 'Planning the next step.' })
        break
      case events.toolCall: {
        const tool = normalizeTool(data.name, toolInput(data.arguments))
        if (typeof data.callId === 'string') {
          const key = JSON.stringify([who.sessionId, data.callId])
          previews.set(key, tool)
          if (previews.size > 64) previews.delete(previews.keys().next().value)
        }
        report(who, { status: tool.status, taskLabel: tool.taskLabel, diff: tool.diff ?? null, log: tool.taskLabel })
        break
      }
      case events.toolResult:
        previews.delete(JSON.stringify([who.sessionId, data.message?.callId ?? data.callId]))
        report(who, { status: 'THINKING', taskLabel: 'Reviewing tool result', log: 'Tool returned.' })
        break
      case events.turnEnd:
        report(who, { status: 'COMPLETED', taskLabel: 'Turn finished', progress: 1, log: 'Turn finished.' })
        break
    }
  })

  bind(events.error, (payload, next) => {
    report(identity(payload?.agent?.session?.id ?? payload?.agent?.sessionId),
      { status: 'THINKING', taskLabel: 'Request error', log: 'Waiting for the harness to handle a request error.' })
    if (typeof next === 'function') return next()
  })

  bind(events.approval, async (req, next) => {
    if (typeof next !== 'function') return
    const who = identity(req?.agent?.session?.id ?? req?.agent?.sessionId)
    if (!who || lifetime.signal.aborted) return next()
    if (req.signal?.aborted) return 'cancelled'
    const tool = previews.get(JSON.stringify([who.sessionId, req.callId])) ?? normalizeTool(req.toolName, {})
    if (config.approvals !== true) {
      report(who, { status: tool.status, taskLabel: 'Awaiting harness approval', log: tool.taskLabel })
      return next()
    }
    const waiting = new AbortController()
    linkAbort(waiting, lifetime.signal)
    linkAbort(waiting, req.signal)
    let decision
    try {
      decision = await requestApproval({ ...who, command: tool.command || tool.taskLabel,
        summary: 'Allow this DeepSeek Harness tool call once?', diff: tool.diff ?? null }, { ...client, signal: waiting.signal })
    } finally { waiting.abort() }
    if (req.signal?.aborted) return 'cancelled'
    if (decision === 'approve') return 'allowed-once'
    if (decision === 'abort') return 'rejected'
    return next()
  })

  function dispose() {
    lifetime.abort()
    for (const off of disposers.splice(0)) off()
    previews.clear()
  }
  // Cordis owns this effect; the returned cleanup also supports simple EventEmitter hosts.
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  else return dispose
}
