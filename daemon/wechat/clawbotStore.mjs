import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { createSecretVault, defaultDataDir } from '../secrets.mjs'
import { writeAtomic, writerLock } from '../store.mjs'
import { defaultIlinkBaseUrl, validateIlinkBaseUrl, validateIlinkBoundBaseUrl } from './ilinkClient.mjs'

export const defaultClawbotTokenTtlMs = 14.5 * 60 * 60_000
export const clawbotStatuses = Object.freeze(['disconnected','qr_pending','connected','token_expired','error'])
const isRecord = value => value != null && typeof value === 'object' && !Array.isArray(value)
const optionalTime = value => Number.isFinite(value) && value >= 0 ? value : null
export const normalizeClawbotOwnerId = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= 256 && !/[\x00-\x20\x7f]/.test(value) ? value : null
const validCursor = value => typeof value === 'string' && value.length <= 16 * 1024 && !/[\x00-\x20\x7f]/.test(value)

function normalizeState(input, redact) {
  const baseUrl = validateIlinkBaseUrl(input.baseUrl ?? (process.env.MATTIE_WECHAT_BASE_URL || defaultIlinkBaseUrl))
  const boundBaseUrl = input.boundBaseUrl ? validateIlinkBoundBaseUrl(baseUrl, input.boundBaseUrl) : null
  const owner = normalizeClawbotOwnerId(input.boundUserId)
  if (redact(baseUrl) !== baseUrl || boundBaseUrl && redact(boundBaseUrl) !== boundBaseUrl ||
    owner && redact(owner) !== owner) throw new Error('The WeChat host or owner contains credential material.')
  return {
    enabled: input.enabled === true,
    status: clawbotStatuses.includes(input.status) ? input.status : 'disconnected',
    baseUrl,
    boundBaseUrl,
    boundUserId: owner,
    contextTokenUpdatedAt: optionalTime(input.contextTokenUpdatedAt),
    tokenTtlMs: Number.isSafeInteger(input.tokenTtlMs) && input.tokenTtlMs > 0 ?
      Math.min(defaultClawbotTokenTtlMs, input.tokenTtlMs) : defaultClawbotTokenTtlMs,
    lastInboundAt: optionalTime(input.lastInboundAt),
    lastOutboundAt: optionalTime(input.lastOutboundAt),
    pushBriefing: input.pushBriefing !== false,
    pushDdl: input.pushDdl !== false,
    pushWeeklyReview: input.pushWeeklyReview !== false,
    pushApprovals: input.pushApprovals !== false,
    missedNotifications: Array.isArray(input.missedNotifications) ? input.missedNotifications
      .filter(row => isRecord(row) && typeof row.id === 'string' && typeof row.category === 'string' &&
        typeof row.summary === 'string' && optionalTime(row.createdAt) !== null)
      .slice(-10).map(row => ({
        id: redact(row.id).slice(0, 128), category: redact(row.category).slice(0, 32),
        summary: redact(row.summary).slice(0, 600), createdAt: row.createdAt,
      })) : [],
    audit: Array.isArray(input.audit) ? input.audit.filter(row => row?.event === 'sender_rejected' &&
      optionalTime(row.createdAt) !== null).slice(-64).map(row =>
      ({ event: 'sender_rejected', createdAt: row.createdAt })) : [],
    seenMessageIds: Array.isArray(input.seenMessageIds) ? [...new Set(input.seenMessageIds.filter(value =>
      typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))].slice(-128) : [],
  }
}

async function readState(file) {
  try {
    const entry = await lstat(file)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 128 * 1024) throw new Error()
    const state = JSON.parse(await readFile(file, 'utf8'))
    if (!isRecord(state)) throw new Error()
    return state
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw new Error('Cannot read the local WeChat ClawBot state. The original file was preserved.')
  }
}

export async function openClawbotStore({ dataDir = defaultDataDir(), vault } = {}) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const directory = await realpath(dataDir)
  let lock
  try { lock = await writerLock(directory, 'clawbot') }
  catch (error) {
    if (error.code === 'EADDRINUSE') throw Object.assign(new Error('Another Mattie bridge owns this WeChat store.'), { status:409 })
    throw new Error('Cannot acquire the local WeChat state writer.')
  }
  const release = () => new Promise(resolve => lock.close(resolve))
  try {
    const store = await openClawbotFiles(path.join(directory, 'wechat-clawbot.json'), vault ?? await createSecretVault(directory))
    let closing
    return { ...store, close() { return closing ??= store.close().finally(release) } }
  } catch (error) {
    await release()
    throw error
  }
}

async function openClawbotFiles(file, vault) {
  const stored = await readState(file)
  let { cursor = '' } = await vault.getWechatCredentials()
  let state = normalizeState(stored, vault.redactText)
  let pending = Promise.resolve()
  let closed = false

  function queue(operation) {
    if (closed) return Promise.reject(new Error('The WeChat ClawBot store is closed.'))
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  const snapshot = () => ({ ...structuredClone(state), cursor })
  return {
    snapshot,
    update(mutate) {
      return queue(async () => {
        const draft = snapshot()
        const result = mutate(draft)
        if (result?.then) throw new Error('WeChat state mutations must be synchronous.')
        if (!validCursor(draft.cursor)) throw new Error('The WeChat poll cursor is invalid.')
        // A pairing or context secret cannot survive the state allowlist.
        const next = normalizeState(draft, vault.redactText)
        const payload = JSON.stringify(next)
        if (payload !== JSON.stringify(state)) {
          await writeAtomic(file, payload + '\n')
          state = next
        }
        if (draft.cursor !== cursor) {
          await vault.setWechatCredentials({ cursor: draft.cursor || null })
          cursor = draft.cursor
        }
        return structuredClone(result)
      })
    },
    async readCredentials() {
      await pending
      const { cursor: _cursor, ...credentials } = await vault.getWechatCredentials()
      return credentials
    },
    writeCredentials(patch) {
      return queue(async () => {
        if (!isRecord(patch) || Object.keys(patch).some(key => !['botToken','botId','contextToken'].includes(key))) {
          throw new Error('Invalid WeChat credentials.')
        }
        await vault.setWechatCredentials(patch)
      })
    },
    clearCredentials() {
      return queue(async () => {
        await vault.setWechatCredentials({ botToken: null, botId: null, contextToken: null, cursor: null })
        cursor = ''
      })
    },
    async close() { closed = true; await pending },
  }
}

export async function readClawbotDoctorStatus(dataDir = defaultDataDir(), now = Date.now()) {
  const file = path.join(path.resolve(dataDir), 'wechat-clawbot.json')
  const state = await readState(file)
  if (state.enabled !== true || !['connected','token_expired'].includes(state.status)) return 'Disconnected'
  const vault = await createSecretVault(dataDir)
  const credentials = await vault.getWechatCredentials()
  if (!credentials.botToken || !credentials.botId) return 'Disconnected'
  const ttl = Number.isSafeInteger(state.tokenTtlMs) && state.tokenTtlMs > 0 ?
    Math.min(state.tokenTtlMs, defaultClawbotTokenTtlMs) : defaultClawbotTokenTtlMs
  if (state.status === 'token_expired' || !credentials.contextToken ||
    optionalTime(state.contextTokenUpdatedAt) === null || now - state.contextTokenUpdatedAt >= ttl) return 'Token expired'
  return 'Connected'
}
