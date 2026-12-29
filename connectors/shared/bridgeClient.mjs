import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const connectMs = 350
const defaultApprovalMs = 120_000
const maxBytes = 64 * 1024

// Node 20.0 predates AbortSignal.any(). Abort the controller after use to detach listeners.
export function linkAbort(controller, signal) {
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', () => controller.abort(), { once: true, signal: controller.signal })
}

function endpoint(path, options) {
  const url = new URL(options.bridgeUrl ?? process.env.MATTIE_BRIDGE_URL ?? 'http://127.0.0.1:4190')
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid bridge URL')
  return new URL(path, url.origin)
}

export function approvalTimeoutMs(value = process.env.MATTIE_APPROVAL_TIMEOUT_MS) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? Math.min(n, 600_000) : defaultApprovalMs
}

// Fetch forbids port 4190 (Sieve). Node's HTTP transport also exposes the actual
// socket connection so an approval can wait for a person without extending dial time.
function socketJson(url, body, timeoutMs, signal, headers, includeIntake = false) {
  return new Promise(resolve => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    if (signal?.aborted || data?.length > maxBytes) return resolve(undefined)
    const req = transport(url, {
      agent: false, method: data ? 'POST' : 'GET', signal,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers } : headers,
    })
    const dial = setTimeout(() => req.destroy(new Error('Connect timeout')), connectMs)
    const total = setTimeout(() => req.destroy(new Error('Response timeout')), timeoutMs)
    function finish(value) {
      clearTimeout(dial)
      clearTimeout(total)
      resolve(value)
    }
    req.on('socket', socket => {
      socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => clearTimeout(dial))
    })
    req.on('error', () => finish(undefined))
    req.on('response', res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy()
        return finish(undefined)
      }
      let length = 0
      const chunks = []
      res.on('data', chunk => {
        length += chunk.length
        if (length > maxBytes) return res.destroy()
        chunks.push(chunk)
      })
      res.on('error', () => finish(undefined))
      res.on('aborted', () => finish(undefined))
      res.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString())
          if (includeIntake && result?.ok === true) result.universalIntakeAvailable = res.headers['x-mattie-intake'] === '1'
          finish(result)
        }
        catch { finish(undefined) }
      })
    })
    req.end(data)
  })
}

async function quickJson(path, body, options) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), connectMs)
  try {
    const url = endpoint(path, options)
    linkAbort(controller, options.signal)
    // Use the same transport on custom ports so first-use fetch initialization
    // cannot consume a cold hook's status budget.
    return await socketJson(url, body, connectMs, controller.signal, undefined, options.includeIntake)
  } catch { return undefined }
  finally { clearTimeout(timer); controller.abort() }
}

export async function healthCheck(options = {}) {
  const health = await quickJson('/health', undefined, options)
  return health?.ok === true ? health : undefined
}

export function postEvent(payload, options = {}) {
  return quickJson('/api/event', payload, options)
}

export async function postIntakeEvent(payload, { bridgeUrl, token, timeoutMs = 1800 } = {}) {
  const url = endpoint('/api/intake/event', { bridgeUrl })
  if (url.hostname !== '127.0.0.1' || typeof token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(token)) return undefined
  const controller = new AbortController()
  try {
    return await socketJson(url, payload, timeoutMs, controller.signal, { Authorization: 'Bearer ' + token })
  } finally { controller.abort() }
}

export async function requestApproval(payload, options = {}) {
  const timeoutMs = approvalTimeoutMs(options.timeoutMs ?? payload.timeoutMs)
  const controller = new AbortController()
  const deadline = setTimeout(() => controller.abort(), timeoutMs)
  try {
    linkAbort(controller, options.signal)
    const begin = performance.now()
    const health = await healthCheck({ ...options, signal: controller.signal })
    if (!health || health.connectedClients === 0 || controller.signal.aborted) return
    const remaining = Math.floor(timeoutMs - (performance.now() - begin))
    if (remaining < 1) return
    const reply = await socketJson(endpoint('/api/approval/request', options),
      { ...payload, timeoutMs: remaining }, remaining, controller.signal,
      { 'X-Mattie-Hook-Callback': typeof options.onAdjustment === 'function' ? 'adjustment' : 'decision' })
    if (reply?.reason === 'shutdown') return
    if (reply?.decision === 'abort' && typeof reply.guidance === 'string') {
      options.onAdjustment?.(reply.guidance.slice(0,500))
    }
    if (reply?.decision === 'approve' || reply?.decision === 'abort') return reply.decision
  } catch { return undefined }
  finally { clearTimeout(deadline); controller.abort() }
}
