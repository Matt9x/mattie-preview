import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { serialPlanningWork } from '../planning/persistence.mjs'
import { classifyAction, classifyVoiceIntent, TIER_1_ORANGE_KEY_GATE } from '../policy.mjs'
import { normalizeClawbotOwnerId, openClawbotStore } from './clawbotStore.mjs'
import { createIlinkClient, validateIlinkBaseUrl } from './ilinkClient.mjs'
import { createRemoteApprovals, formatRemoteApproval } from './remoteApproval.mjs'

const categories = {
  briefing:'pushBriefing', daily_plan:'pushBriefing', ddl:'pushDdl',
  weekly_review:'pushWeeklyReview', approval:'pushApprovals',
}
const preferenceKeys = new Set(['enabled', 'baseUrl', ...Object.values(categories)])
const maxMobileText = 1800
const maxRememberedMessages = 128
const expiryNotice = {
  kind:'wechat_token_expired', title:'WeChat ClawBot session expired',
  text:'Send any message in WeChat to renew.', urgent:false,
}
const noReply = 'Mattie could not finish that request. Try again or open Mattie Lead on your desk.'

function failure(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

function plainText(value, maxLength = maxMobileText) {
  return String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, maxLength)
}

function mobileAnswer(value) {
  return plainText(value, 8000).replace(/^#{1,6}\s+/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\n{3,}/g, '\n\n').slice(0, maxMobileText)
}

function maskUser(userId) {
  if (!userId) return null
  const [name] = userId.split('@')
  return name.length > 7 ? name.slice(0, 2) + '…' + name.slice(-3) : '••••'
}

function pause(ms, signal) {
  return delay(ms, undefined, { signal, ref:false })
}

export async function createClawbotService({
  dataDir, vault, now = Date.now, client, transport = 'ilink', fetchImpl,
  onStatus = () => {}, onExpiry = () => {}, getStatusSummary = () => 'Mattie is ready.',
  getFocusStore, replyLead = () => 'Mattie Lead is ready.', recordTurn = () => {},
  requestApproval, isQuiet = () => false, sanitize = text => text,
} = {}) {
  const store = await openClawbotStore({ dataDir, now, vault })
  const writes = serialPlanningWork()
  const outbound = serialPlanningWork()
  const remote = createRemoteApprovals({ now })
  const tasks = new Set()
  let auth = await store.readCredentials()
  let running = false
  let closed = false
  let closing
  let controller = new AbortController()
  let poller = null
  let qr = null
  let expiryTimer
  let contextRevision = 0
  const retiredSecrets = new Set()

  const endpoint = state => client ?? createIlinkClient({
    baseUrl:state.boundBaseUrl || state.baseUrl, transport, fetchImpl, now,
  })
  const paired = (state = store.snapshot()) => Boolean(auth.botToken && auth.botId && state.boundUserId)
  const stale = state => !auth.contextToken || !Number.isFinite(state.contextTokenUpdatedAt) ||
    now() - state.contextTokenUpdatedAt >= state.tokenTtlMs
  function requireOpen() {
    if (closed) throw failure('The bridge is closing.', 503)
  }

  function scrub(value) {
    let text = plainText(value, 8000)
    const literals = new Set([...retiredSecrets, ...Object.values(auth), qr?.token].filter(Boolean))
    for (const secret of [...literals].sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, '[redacted]')
    return remote.redactCodes(plainText(sanitize(text), 8000))
  }

  function rememberSecret(value) {
    if (!value) return
    retiredSecrets.add(value)
    if (retiredSecrets.size > 16) retiredSecrets.delete(retiredSecrets.values().next().value)
  }

  async function credentials(patch) {
    for (const key of Object.keys(patch)) if (auth[key] !== patch[key]) rememberSecret(auth[key])
    await store.writeCredentials(patch)
    auth = await store.readCredentials()
  }

  function launch(work) {
    const task = Promise.resolve().then(work)
    tasks.add(task)
    task.finally(() => tasks.delete(task)).catch(() => {})
    return task
  }

  function status() {
    const state = store.snapshot()
    const tokenFreshness = !state.enabled || !paired(state) ? 'missing' :
      state.status === 'token_expired' ? 'expired' :
        stale(state) ? (state.contextTokenUpdatedAt ? 'expired' : 'missing') : 'active'
    const expiresInMs = tokenFreshness === 'active'
      ? Math.min(state.tokenTtlMs, Math.max(0, state.tokenTtlMs - (now() - state.contextTokenUpdatedAt))) : 0
    return {
      status:state.enabled ? state.status : 'disconnected', enabled:state.enabled,
      baseUrl:state.baseUrl, boundUserHint:maskUser(state.boundUserId),
      tokenFreshness, expiresInMs, lastInboundAt:state.lastInboundAt, lastOutboundAt:state.lastOutboundAt,
      missedNotifications:state.missedNotifications, activeRemoteApprovalCount:remote.activeCount(),
      pushBriefing:state.pushBriefing, pushDdl:state.pushDdl, pushWeeklyReview:state.pushWeeklyReview,
      pushApprovals:state.pushApprovals,
    }
  }

  function publish() {
    if (closed) return
    try { Promise.resolve(onStatus({ type:'wechat_status', ...status() })).catch(() => {}) }
    catch { /* Observation does not change delivery. */ }
  }

  function scheduleExpiry() {
    clearTimeout(expiryTimer)
    const state = store.snapshot()
    if (closed || !running || state.status !== 'connected' || !state.enabled || !paired(state) ||
        !Number.isFinite(state.contextTokenUpdatedAt)) return
    const signal = controller.signal
    const remaining = state.contextTokenUpdatedAt + state.tokenTtlMs - now()
    expiryTimer = setTimeout(() => {
      void launch(() => writes.run(async () => {
        const current = store.snapshot()
        if (signal.aborted || current.status !== 'connected') return
        if (stale(current)) await expire()
        else scheduleExpiry()
      }))
    }, Math.max(1, remaining))
    expiryTimer.unref()
  }

  async function expire(missed) {
    const wasExpired = store.snapshot().status === 'token_expired'
    if (wasExpired && !missed) return
    if (!wasExpired) {
      if (auth.contextToken) await credentials({ contextToken:null })
      contextRevision++
    }
    await store.update(state => {
      state.status = 'token_expired'
      if (missed) {
        state.missedNotifications.push(missed)
        state.missedNotifications = state.missedNotifications.slice(-10)
      }
    })
    publish()
    if (!wasExpired && !closed) {
      try { Promise.resolve(onExpiry({ ...expiryNotice })).catch(() => {}) }
      catch { /* The status frame still exposes the renewal notice. */ }
    }
  }

  function resetTransport() {
    requireOpen()
    controller.abort()
    controller = new AbortController()
    poller = null
    if (qr?.token) rememberSecret(qr.token)
    qr = null
    clearTimeout(expiryTimer)
    remote.clear()
  }

  async function clearBinding({ enabled, baseUrl } = {}) {
    resetTransport()
    for (const value of Object.values(auth)) rememberSecret(value)
    await store.clearCredentials()
    auth = await store.readCredentials()
    contextRevision++
    await store.update(state => {
      Object.assign(state, {
        status:'disconnected', boundUserId:null, boundBaseUrl:null, cursor:'', contextTokenUpdatedAt:null,
        lastInboundAt:null, lastOutboundAt:null, missedNotifications:[], seenMessageIds:[],
        ...(enabled === undefined ? {} : { enabled }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
      })
    })
    publish()
  }

  function publicQr() {
    return qr ? { status:qr.status, qrSessionId:qr.id, expiresAt:qr.expiresAt,
      ...(['waiting','scanned'].includes(qr.status) && (qr.url || qr.image)
        ? { qrUrl:qr.url, qrImageDataUrl:qr.image } : {}),
      ...(qr.message ? { message:qr.message } : {}),
    } : { status:'expired' }
  }

  function startPolling() {
    const state = store.snapshot()
    if (!running || closed || !state.enabled || !paired(state) || poller) return
    const signal = controller.signal
    const link = endpoint(state)
    const task = launch(async () => {
      let retry = 500
      while (!signal.aborted) {
        try {
          const response = await link.getUpdates({ botToken:auth.botToken, cursor:store.snapshot().cursor, signal })
          signal.throwIfAborted()
          if (response.authFailed || response.expiredToken) {
            await writes.run(async () => {
              if (!signal.aborted && store.snapshot().status !== 'error') {
                clearTimeout(expiryTimer)
                remote.clear()
                await store.update(current => { current.status = 'error' })
                publish()
              }
            })
            if (response.authFailed) break
            // Tencent applies an account-session cooldown to getUpdates -14.
            await pause(60 * 60_000, signal)
            continue
          }
          if (response.errorCode) throw failure('iLink could not check for updates.')
          for (const message of response.messages ?? []) {
            signal.throwIfAborted()
            await inbound(message, signal)
          }
          if (store.snapshot().status === 'error') {
            await writes.run(async () => {
              const current = store.snapshot()
              if (signal.aborted || current.status !== 'error') return
              if (current.boundUserId && Number.isFinite(current.contextTokenUpdatedAt) && stale(current)) await expire()
              else {
                await store.update(state => { state.status = 'connected' })
                publish()
                scheduleExpiry()
              }
            })
          }
          if (typeof response.cursor === 'string' && response.cursor !== store.snapshot().cursor) {
            await writes.run(async () => {
              if (!signal.aborted) await store.update(current => { current.cursor = response.cursor })
            })
          }
          retry = 500
          if (!response.messages?.length) await pause(100, signal)
        } catch {
          if (signal.aborted) break
          await pause(retry, signal).catch(() => {})
          retry = Math.min(30_000, retry * 2)
        }
      }
    })
    poller = task
    task.finally(() => { if (poller === task) poller = null }).catch(() => {})
  }

  async function pollQr(session, link, signal) {
    try {
      while (!signal.aborted && now() < session.expiresAt) {
        const outcome = await link.pollQrStatus(session.token, { signal })
        signal.throwIfAborted()
        if (qr !== session) return
        if (outcome.status === 'confirmed') {
          if (!outcome.botToken || !outcome.botId) throw failure('iLink did not confirm a bot identity.')
          const boundUserId = normalizeClawbotOwnerId(outcome.boundUserId)
          if (!boundUserId) throw failure('iLink did not confirm a WeChat owner.')
          const boundBaseUrl = outcome.baseUrl ? validateIlinkBaseUrl(outcome.baseUrl) : null
          if (boundBaseUrl && [outcome.botToken, outcome.botId, session.token].some(secret =>
            secret && boundBaseUrl.includes(secret))) throw failure('iLink returned an invalid authenticated endpoint.')
          await writes.run(async () => {
            if (signal.aborted || qr !== session) return
            await credentials({ botToken:outcome.botToken, botId:outcome.botId, contextToken:null })
            await store.update(state => {
              Object.assign(state, {
                enabled:true, status:'connected', boundUserId,
                boundBaseUrl:boundBaseUrl ?? state.baseUrl, cursor:'', contextTokenUpdatedAt:null,
              })
            })
            rememberSecret(session.token)
            session.token = undefined
            session.status = 'confirmed'
            publish()
            startPolling()
          })
          return
        }
        if (outcome.status === 'expired') break
        session.status = outcome.status === 'scanned' ? 'scanned' : session.status
        await pause(250, signal)
      }
      await writes.run(async () => {
        if (signal.aborted || qr !== session) return
        rememberSecret(session.token)
        session.token = undefined
        session.status = 'expired'
        await store.update(state => { state.status = 'disconnected' })
        publish()
      })
    } catch (error) {
      if (!signal.aborted) await writes.run(async () => {
        if (signal.aborted || qr !== session) return
        rememberSecret(session.token)
        session.token = undefined
        session.status = 'expired'
        session.message = error?.status === 409
          ? 'WeChat needs additional confirmation for this pairing. Check the WeChat app.'
          : 'WeChat could not confirm this QR code. Start a new pairing.'
        await store.update(state => { state.status = 'error' })
        publish()
      })
    }
  }

  async function send({ text, missed, gate, prepare, category, ownerSignal = controller.signal }) {
    return outbound.run(async () => {
      const destination = await writes.run(async () => {
        const state = store.snapshot()
        if (closed || ownerSignal !== controller.signal || !state.enabled || !paired(state) || state.status === 'error' ||
            category && !state[categories[category]] || gate && (!state.pushApprovals || !gate.isPending())) return null
        if (stale(state) || !state.boundUserId) {
          await expire(missed)
          return null
        }
        const replyText = prepare ? prepare(state.boundUserId) : text
        if (!replyText) return null
        return { state, revision:contextRevision, signal:controller.signal, botToken:auth.botToken,
          contextToken:auth.contextToken, replyText }
      })
      if (!destination || destination.signal.aborted ||
          gate && (!gate.isPending() || prepare && !remote.isActive(gate.approvalId))) return false
      const { state, revision, signal, botToken, contextToken, replyText } = destination
      let result
      try {
        result = await endpoint(state).sendText({ botToken, toUserId:state.boundUserId,
          contextToken, text:plainText(replyText), signal })
      } catch { return false }
      return writes.run(async () => {
        if (closed || signal.aborted) return false
        if (result?.expiredToken && revision === contextRevision && store.snapshot().status !== 'error') await expire(missed)
        if (!result?.ok) return false
        await store.update(current => { current.lastOutboundAt = now() })
        publish()
        return true
      })
    })
  }

  function missedReport(category, summary) {
    return { id:randomUUID(), category, summary:plainText(scrub(summary), 320), createdAt:now() }
  }

  async function acceptInbound(message, signal) {
    return writes.run(async () => {
      if (closed || signal.aborted) return null
      const state = store.snapshot()
      const { fromUserId, contextToken } = message
      if (!state.enabled || !paired(state) || !normalizeClawbotOwnerId(fromUserId) ||
          typeof contextToken !== 'string' || !contextToken) return null
      if (fromUserId !== state.boundUserId) {
        await store.update(current => {
          current.audit.push({ event:'sender_rejected', createdAt:now() })
          current.audit = current.audit.slice(-32)
        })
        return null
      }
      const digest = message.id ? createHash('sha256').update(fromUserId + '\0' + String(message.id)).digest('hex') : null
      if (digest && state.seenMessageIds.includes(digest)) return null
      if (auth.contextToken !== contextToken) await credentials({ contextToken })
      contextRevision++
      await store.update(current => {
        current.status = 'connected'
        current.contextTokenUpdatedAt = now()
        current.lastInboundAt = now()
        if (digest) current.seenMessageIds = [...current.seenMessageIds, digest].slice(-maxRememberedMessages)
      })
      publish()
      scheduleExpiry()
      return fromUserId
    })
  }

  async function inboundReply(text, signal) {
    const action = classifyVoiceIntent(text)
    if (classifyAction(action) === TIER_1_ORANGE_KEY_GATE) {
      if (typeof requestApproval !== 'function') return 'This action needs Orange Key review in Mattie.'
      await requestApproval({ text, action })
      return 'Opened an Orange Key review. Check the separate Tier 1 request on WeChat or your desk.'
    }
    const command = text.toLowerCase()
    if (['status', 'today', 'ddl', '状态', '今天', '截止'].includes(command)) return getStatusSummary(command)
    const startFocus = /^start\s+focus(?:\s+(\d{1,2}))?$/i.exec(text)
    if (startFocus || /^(pause|stop|resume)\s+focus$/i.test(text)) {
      const focus = await getFocusStore?.()
      signal.throwIfAborted()
      if (!focus) return 'Focus is unavailable. Check the Mattie desk.'
      if (startFocus) {
        const minutes = Number(startFocus[1] ?? 25)
        if (minutes < 15 || minutes > 60) return 'Choose 15 to 60 minutes. Example: start focus 25.'
        await focus.start({ durationSec:minutes * 60 })
        return 'Focus started · ' + minutes + ' min.'
      }
      const verb = command.split(/\s+/)[0]
      await focus[verb]()
      return { pause:'Focus paused.', resume:'Focus resumed.', stop:'Focus stopped.' }[verb]
    }
    if (!text) return 'Mattie received your message. Use plain text for commands and questions.'
    const reply = await replyLead({ text, signal })
    return typeof reply === 'string' ? reply : reply?.replyText ?? noReply
  }

  async function inbound(message, signal) {
    const owner = await acceptInbound(message, signal)
    if (!owner || signal.aborted) return
    const text = plainText(message.text, 1600)
    const decision = remote.handle(text, owner)
    if (decision.matched && decision.reply === null) return
    if (decision.matched) publish()
    const safeText = scrub(text)
    const echo = decision.matched ? 'Remote Orange Key confirmation' : safeText || 'WeChat message'
    let reply
    try {
      await recordTurn({ direction:'inbound', text:echo })
      signal.throwIfAborted()
      reply = decision.matched ? decision.reply : mobileAnswer(scrub(await inboundReply(safeText, signal)))
    } catch {
      if (signal.aborted) return
      reply = decision.matched ? decision.reply : noReply
    }
    signal.throwIfAborted()
    const queued = store.snapshot().missedNotifications
    const digest = queued.length ? '\n\nWhile away: ' + queued.length + ' missed alert(s), including ' +
      plainText(queued.at(-1).summary.replace(/\s+/g, ' '), 115) + '. See System → Intake & Brain.' : ''
    const outgoing = plainText(reply || noReply, maxMobileText - digest.length) + digest
    if (signal.aborted || !await send({ text:outgoing, ownerSignal:signal }) || signal.aborted) return
    try {
      await recordTurn({ direction:'outbound', text:scrub(outgoing) })
    } catch { /* The owner already received the reply. */ }
    if (!queued.length) return
    const delivered = new Set(queued.map(item => item.id))
    await writes.run(async () => {
      if (signal.aborted) return
      await store.update(state => { state.missedNotifications = state.missedNotifications.filter(item => !delivered.has(item.id)) })
      publish()
    })
  }

  const service = {
    status,
    async start() {
      requireOpen()
      if (running) return
      running = true
      await writes.run(async () => {
        requireOpen()
        const state = store.snapshot()
        // Discard interrupted pairings and legacy tokens without a confirmed owner.
        if (state.status === 'qr_pending' || !paired(state) && state.status !== 'disconnected') await clearBinding()
        publish()
        scheduleExpiry()
        startPolling()
      })
    },
    async startLogin() {
      requireOpen()
      await service.start()
      const session = await writes.run(async () => {
        requireOpen()
        if (paired()) throw failure('Disconnect the existing WeChat owner before pairing again.', 409)
        resetTransport()
        qr = { id:randomUUID(), status:'waiting', expiresAt:now() + 180_000 }
        await store.update(state => { state.enabled = true; state.status = 'qr_pending' })
        publish()
        return { session:qr, signal:controller.signal, link:endpoint(store.snapshot()) }
      })
      try {
        requireOpen()
        const response = await launch(() => {
          session.signal.throwIfAborted()
          return session.link.startQrLogin({ signal:session.signal })
        })
        if (session.signal.aborted || qr !== session.session) throw failure('This QR session was superseded.', 409)
        Object.assign(qr, { token:response.qrToken, url:response.qrUrl, image:response.qrImageDataUrl, expiresAt:response.expiresAt })
        launch(() => pollQr(session.session, session.link, session.signal))
        return publicQr()
      } catch (error) {
        requireOpen()
        if (session.signal.aborted) throw failure('This QR session was superseded.', 409)
        await writes.run(async () => {
          if (closed || session.signal.aborted || qr !== session.session) return
          qr.status = 'expired'
          await store.update(state => { state.status = 'error' })
          publish()
        })
        throw failure(error?.status === 409 ? 'This WeChat pairing needs attention. Check the app and try again.' :
          'Could not start WeChat QR pairing. Check the iLink connection and retry.', error?.status === 409 ? 409 : 502)
      }
    },
    loginStatus:publicQr,
    async disconnect() {
      requireOpen()
      await writes.run(() => clearBinding({ enabled:false }))
      return status()
    },
    async patchSettings(patch) {
      requireOpen()
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw failure('Provide a WeChat settings object.')
      const updates = {}
      for (const [key, value] of Object.entries(patch)) {
        if (!preferenceKeys.has(key) || key !== 'baseUrl' && typeof value !== 'boolean') throw failure('Invalid WeChat setting.')
        if (key === 'baseUrl') {
          const url = validateIlinkBaseUrl(value)
          if (scrub(url) !== url) throw failure('The iLink endpoint must not contain credential values.')
          updates.baseUrl = url
        } else updates[key] = value
      }
      await service.start()
      await writes.run(async () => {
        requireOpen()
        const current = store.snapshot()
        if (updates.baseUrl && updates.baseUrl !== current.baseUrl) await clearBinding({ baseUrl:updates.baseUrl })
        requireOpen()
        if (updates.enabled === false) resetTransport()
        if (updates.pushApprovals === false) remote.clear()
        await store.update(state => {
          Object.assign(state, updates)
          if (updates.enabled === false || !paired(state) && updates.enabled === true && !qr) state.status = 'disconnected'
          else if (updates.enabled === true && paired(state) && state.status === 'disconnected') state.status = stale(state) ? 'token_expired' : 'connected'
        })
        publish()
        scheduleExpiry()
        startPolling()
      })
      return status()
    },
    async sendTest() {
      const ok = await send({ text:'Mattie · WeChat ClawBot test received.' })
      return { ...status(), ok }
    },
    async notify(category, summary, { urgent = false } = {}) {
      if (!Object.hasOwn(categories, category)) return false
      const state = store.snapshot()
      const ownerSignal = controller.signal
      if (closed || !state.enabled || !state[categories[category]]) return false
      if (!urgent || category !== 'approval') {
        try { if (await isQuiet()) return false } catch { return false }
      }
      const text = mobileAnswer(scrub(summary))
      if (!text) return false
      return send({ text, category, ownerSignal, missed:missedReport(category, text) })
    },
    async offerApproval(gate) {
      if (!gate.isPending() || closed) return false
      const title = scrub(gate.title || 'Orange Key request')
      const summary = scrub(gate.summary)
      const header = '[Mattie · Tier 1 Approval]\n'
      const details = gate.decisionCard ? formatRemoteApproval(gate.decisionCard, undefined, scrub) : [title, summary].filter(Boolean).join('\n')
      const approvalText = code => header + (gate.decisionCard ? formatRemoteApproval(gate.decisionCard, code, scrub) :
        details + '\nReply "APPROVE ' + code + '" or "ABORT ' + code + '" within 5 min (or press the 3D Orange Key on desk).')
      if (approvalText('AAAA').length > maxMobileText) {
        const message = 'Open the Orange Key request on your Mattie desk to review its exact details.'
        return send({ gate, text:header + message, missed:missedReport('approval', message) })
      }
      let issuedCode
      const sent = await send({ gate, missed:missedReport('approval', details.replaceAll('\n', ' · ')),
        prepare(boundUserId) {
          const issued = remote.issue({ ...gate, boundUserId })
          if (!issued) return null
          issuedCode = issued.code
          publish()
          return approvalText(issued.code)
        },
      })
      if (!sent && issuedCode) service.invalidateApproval(gate.approvalId, issuedCode)
      return sent
    },
    invalidateApproval(approvalId, expectedCode) {
      remote.invalidate(approvalId, expectedCode)
      publish()
    },
    close() {
      if (closing) return closing
      closed = true
      controller.abort()
      clearTimeout(expiryTimer)
      remote.clear()
      closing = Promise.allSettled([...tasks, writes.settle(), outbound.settle()]).then(() => store.close())
      return closing
    },
  }
  return service
}
