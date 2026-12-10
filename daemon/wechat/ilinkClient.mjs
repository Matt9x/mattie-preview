import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export const defaultIlinkBaseUrl = 'https://ilinkai.weixin.qq.com'
const qrLifetimeMs = 5 * 60_000
const maxBodyBytes = 2 * 1024 * 1024
const maxCursorChars = 16 * 1024
const channelVersion = '3.0.0/mattie-0.3'
const requestFailure = Symbol('iLink request failure')
const wechatDomain = host => host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
const isRecord = value => value != null && typeof value === 'object' && !Array.isArray(value)
const validAtom = (value, max = 4096) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && value.trim() === value && !/[\x00-\x20\x7f]/.test(value)
const fail = (message, { status = 502, retryable = false, timeout = false } = {}) =>
  Object.assign(new Error(message), { status, retryable, timeout, [requestFailure]:true })

export function validateIlinkBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 512 || !raw.trim()) {
    throw fail('Enter a valid iLink base URL.', { status: 400 })
  }
  let url
  try { url = new URL(raw) } catch { throw fail('Enter a valid iLink base URL.', { status: 400 }) }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw fail('The iLink base URL must use HTTPS, or HTTP on loopback.', { status: 400 })
  }
  if (url.username || url.password || url.search || url.hash) {
    throw fail('The iLink base URL cannot contain credentials, a query string or a fragment.', { status: 400 })
  }
  return url.origin + url.pathname.replace(/\/+$/, '')
}

export function validateIlinkBoundBaseUrl(baseUrl, raw) {
  let target
  try { target = validateIlinkBaseUrl(raw) } catch { throw fail('WeChat returned an untrusted host during pairing.') }
  const original = new URL(baseUrl)
  const next = new URL(target)
  if (original.origin === next.origin) return target
  if (original.protocol === 'https:' && !original.port && wechatDomain(original.hostname) &&
      next.protocol === 'https:' && !next.port && wechatDomain(next.hostname)) return target
  throw fail('WeChat returned an untrusted host during pairing.')
}

function qrDisplay(value) {
  if (typeof value !== 'string' || !value || value.length > 512 * 1024) {
    throw fail('WeChat did not provide a usable pairing QR code.')
  }
  if (/^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(value)) {
    return { qrUrl: null, qrImageDataUrl: value }
  }
  if (value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) throw fail('WeChat did not provide a usable pairing QR code.')
  // Display the provider payload in a locally generated QR, never as an image URL to fetch.
  if (!/^(?:https:\/\/|weixin:\/\/)/i.test(value)) throw fail('WeChat did not provide a usable pairing QR code.')
  return { qrUrl: value }
}

function errorCode(value) {
  for (const v of [value.errcode, value.ret]) if (Number.isSafeInteger(v) && v !== 0) return v
}

async function readJson(response) {
  if (!response.body || Number(response.headers.get('content-length')) > maxBodyBytes) {
    throw fail('WeChat returned a missing or oversized response.')
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > maxBodyBytes) throw fail('WeChat returned an oversized response.')
    chunks.push(chunk)
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, length).toString('utf8'), (key, value, context) =>
      key === 'message_id' && typeof value === 'number' && /^\d+$/.test(context?.source ?? '') ? context.source : value)
    if (isRecord(parsed)) return parsed
  } catch { /* Avoid including iLink response text in an error. */ }
  throw fail('WeChat returned an invalid response.')
}

function normalizeInbound(message) {
  if (!isRecord(message) || message.message_type !== 1 || message.message_state === 1 ||
    message.group_id || message.delete_time_ms || !validAtom(message.from_user_id, 256) ||
    !validAtom(message.context_token)) return []
  const items = Array.isArray(message.item_list) ? message.item_list : []
  const text = items.filter(item => item?.type === 1 && typeof item.text_item?.text === 'string')
    .map(item => item.text_item.text).join('\n').slice(0, 4000)
  const id = validAtom(message.message_id, 128) ? message.message_id :
    validAtom(message.client_id, 128) ? message.client_id :
      createHash('sha256').update(JSON.stringify([
        message.from_user_id, message.context_token, message.seq, message.create_time_ms, items,
      ])).digest('hex')
  return [{ id, fromUserId: message.from_user_id, contextToken: message.context_token, text }]
}

function mockClient(now) {
  let polls = 0
  let expiresAt = 0
  return {
    async startQrLogin({ signal } = {}) {
      signal?.throwIfAborted()
      polls = 0
      expiresAt = now() + qrLifetimeMs
      return { qrUrl: 'https://weixin.qq.com/mock-mattie-pair', qrToken: 'mattie-fixture-qr', expiresAt }
    },
    async pollQrStatus(qrToken, { signal } = {}) {
      signal?.throwIfAborted()
      if (qrToken !== 'mattie-fixture-qr' || now() >= expiresAt) return { status: 'expired' }
      if (!polls++) return { status: 'waiting' }
      return { status: 'confirmed', botToken: 'mattie-fixture-bot-token', botId: 'mattie-fixture-bot-id',
        boundUserId: 'mattie-fixture-owner@im.wechat' }
    },
    async getUpdates({ cursor = '', signal } = {}) {
      await delay(1000, undefined, { signal, ref: false })
      return { messages: [], cursor }
    },
    async sendText({ botToken, toUserId, contextToken, text, signal } = {}) {
      signal?.throwIfAborted()
      if (!validAtom(contextToken)) return { ok: false, expiredToken: true, errorCode: -14 }
      return validAtom(botToken) && validAtom(toUserId, 256) && typeof text === 'string' && text.trim() ?
        { ok: true } : { ok: false, errorMessage: 'WeChat test message is incomplete.' }
    },
  }
}

export function createIlinkClient({
  baseUrl = process.env.MATTIE_WECHAT_BASE_URL || defaultIlinkBaseUrl, transport = 'ilink', fetchImpl = fetch, now = Date.now,
} = {}) {
  if (transport === 'mock') return mockClient(now)
  if (transport !== 'ilink') throw fail('Choose the iLink or mock transport.', { status: 400 })
  baseUrl = validateIlinkBaseUrl(baseUrl)
  let qrSession
  let longPollMs = 45_000

  async function request(base, route, { body, botToken, signal, timeoutMs = 12_000 } = {}) {
    const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '196608' }
    if (body !== undefined) Object.assign(headers, {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
    })
    if (botToken !== undefined) {
      if (!validAtom(botToken)) throw fail('WeChat bot credentials are missing or invalid.', { status: 401 })
      headers.Authorization = 'Bearer ' + botToken
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      requestSignal.throwIfAborted()
      const response = await fetchImpl(base + '/ilink/bot/' + route, {
        method: body === undefined ? 'GET' : 'POST', headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: requestSignal, redirect: 'error', cache: 'no-store', credentials: 'omit',
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 401 || response.status === 403) throw fail('WeChat rejected the bot credentials.', { status: response.status })
        throw fail('WeChat did not accept the iLink request.', { retryable: response.status === 429 || response.status >= 500 })
      }
      return await readJson(response)
    } catch (error) {
      if (signal?.aborted) throw new DOMException('The WeChat request was cancelled.', 'AbortError')
      if (timeout.aborted) throw fail('The WeChat request timed out.', { retryable: true, timeout: true })
      if (error?.[requestFailure]) throw error
      throw fail('Could not reach WeChat iLink.', { retryable: true })
    }
  }

  const metadata = { channel_version: channelVersion, bot_agent: 'Mattie/0.3' }
  return {
    async startQrLogin({ signal } = {}) {
      const result = await request(baseUrl, 'get_bot_qrcode?bot_type=3', {
        body: { local_token_list: [] }, signal,
      })
      if (errorCode(result) || !validAtom(result.qrcode)) throw fail('WeChat could not start the QR pairing session.')
      const display = qrDisplay(result.qrcode_img_content)
      const current = now()
      const serverExpiry = Number(result.expire_time ?? result.expiresAt)
      const given = serverExpiry < 10_000_000_000 ? serverExpiry * 1000 : serverExpiry
      const expiresAt = given > current ? Math.min(given, current + qrLifetimeMs) : current + qrLifetimeMs
      qrSession = { token: result.qrcode, base: baseUrl, expiresAt }
      return { ...display, qrToken: qrSession.token, expiresAt }
    },
    async pollQrStatus(qrToken, { signal } = {}) {
      if (!validAtom(qrToken)) throw fail('Start a new WeChat QR session.', { status: 400 })
      const active = qrSession?.token === qrToken ? qrSession : undefined
      if (active && now() >= active.expiresAt) {
        qrSession = undefined
        return { status: 'expired' }
      }
      const current = active?.base ?? baseUrl
      const result = await request(current, 'get_qrcode_status?qrcode=' + encodeURIComponent(qrToken),
        { signal, timeoutMs: 35_000 }).catch(error => {
        if (error.retryable) return { status: 'wait' }
        throw error
      })
      if (errorCode(result)) throw fail('WeChat could not verify the QR pairing session.')
      switch (result.status) {
        case 'wait':
        case 'waiting': return { status: 'waiting' }
        case 'scaned':
        case 'scanned': return { status: 'scanned' }
        case 'scaned_but_redirect': {
          if (active && result.redirect_host) active.base = validateIlinkBoundBaseUrl(baseUrl, 'https://' + result.redirect_host)
          return { status: 'scanned' }
        }
        case 'expired':
          if (active) qrSession = undefined
          return { status: 'expired' }
        case 'confirmed': {
          if (active) qrSession = undefined
          if (!validAtom(result.bot_token) || !validAtom(result.ilink_bot_id, 256)) {
            throw fail('WeChat confirmed pairing without the required bot credentials.')
          }
          return { status: 'confirmed', botToken: result.bot_token, botId: result.ilink_bot_id,
            baseUrl: result.baseurl ? validateIlinkBoundBaseUrl(baseUrl, result.baseurl) : current,
            accountId: validAtom(result.account_id, 256) ? result.account_id : result.ilink_bot_id,
            boundUserId: validAtom(result.ilink_user_id, 256) ? result.ilink_user_id : undefined }
        }
        case 'need_verifycode':
        case 'confirmed_but_need_verifycode':
        case 'verify_code_blocked':
          throw fail('WeChat requested an additional phone PIN to pair this account. This pairing flow accepts QR confirmation only.',
            { status: 409 })
        case 'binded_redirect':
          throw fail('WeChat reports that this bot is already bound. Start a new pairing in WeChat.', { status: 409 })
        default:
          throw fail('WeChat returned an unrecognized QR status.')
      }
    },
    async getUpdates({ botToken, cursor = '', signal } = {}) {
      if (typeof cursor !== 'string' || cursor.length > maxCursorChars) throw fail('The WeChat poll cursor is invalid.')
      for (let attempt = 0; ; attempt++) {
        let result
        try {
          result = await request(baseUrl, 'getupdates', {
            body: { get_updates_buf: cursor, base_info: metadata }, botToken: botToken ?? '',
            signal, timeoutMs: longPollMs,
          })
        } catch (error) {
          if (error.timeout) return { messages: [], cursor }
          if (error.status === 401 || error.status === 403) {
            return { messages: [], cursor, authFailed: true, errorCode: error.status }
          }
          if (!error.retryable || attempt === 2) throw error
          await delay(250 * 2 ** attempt, undefined, { signal, ref: false })
          continue
        }
        const code = errorCode(result)
        if (code === -14) return { messages: [], cursor, expiredToken: true, errorCode: code }
        if (code) return { messages: [], cursor, errorCode: code }
        if (Number.isSafeInteger(result.longpolling_timeout_ms)) {
          longPollMs = Math.max(5000, Math.min(60_000, result.longpolling_timeout_ms + 5000))
        }
        return {
          messages: Array.isArray(result.msgs) ? result.msgs.flatMap(normalizeInbound) : [],
          cursor: typeof result.get_updates_buf === 'string' && result.get_updates_buf.length <= maxCursorChars ?
            result.get_updates_buf || cursor : cursor,
        }
      }
    },
    async sendText({ botToken, toUserId, contextToken, text, signal } = {}) {
      if (!validAtom(contextToken)) return { ok: false, expiredToken: true, errorCode: -14 }
      if (!validAtom(botToken) || !validAtom(toUserId, 256) || typeof text !== 'string' || !text.trim() || text.length > 4000) {
        return { ok: false, errorMessage: 'The WeChat reply is incomplete or too long.' }
      }
      try {
        const result = await request(baseUrl, 'sendmessage', { botToken, signal, body: {
          msg: { from_user_id: '', to_user_id: toUserId, client_id: 'mattie-' + randomUUID(),
            message_type: 2, message_state: 2, context_token: contextToken,
            item_list: [{ type: 1, text_item: { text } }] },
          base_info: metadata,
        } })
        const code = errorCode(result)
        if (code === -14 || code === -2) return { ok: false, expiredToken: true, errorCode: code }
        return code ? { ok: false, errorCode: code, errorMessage: 'WeChat declined the reply.' } : { ok: true }
      } catch (error) {
        if (error.name === 'AbortError') throw error
        return { ok: false, errorCode: error.status, errorMessage: 'Could not deliver the WeChat reply.' }
      }
    },
  }
}
