import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createIlinkClient, defaultIlinkBaseUrl, validateIlinkBaseUrl } from './ilinkClient.mjs'
import { openClawbotStore, readClawbotDoctorStatus } from './clawbotStore.mjs'
import { createSecretVault } from '../secrets.mjs'

const botToken = 'clawbot-test-bot-token-79bca'
const botId = 'clawbot-test-bot-id-a0ab'
const contextToken = 'clawbot-test-context-token-b937'
const owner = 'clawbot-test-owner@im.wechat'
const answer = (body, status = 200) => new Response(JSON.stringify(body), { status })

test('self QR pairing follows the official POST and status contract with an iLink handoff', async () => {
  const requests = []
  const replies = [
    { qrcode: 'qr-fixture', qrcode_img_content: 'https://weixin.qq.com/scan/example' },
    { status: 'wait' },
    { status: 'scaned_but_redirect', redirect_host: 'ilinkai-2.weixin.qq.com' },
    { status: 'confirmed', bot_token: botToken, ilink_bot_id: botId, ilink_user_id: owner },
  ]
  const client = createIlinkClient({ now: () => 1000, fetchImpl: async (url, req) => {
    requests.push({ url: new URL(url), req })
    return answer(replies.shift())
  } })
  const qr = await client.startQrLogin()
  assert.equal(qr.qrUrl, 'https://weixin.qq.com/scan/example')
  assert.equal(qr.qrToken, 'qr-fixture')
  assert.ok(qr.expiresAt > 1000)
  assert.deepEqual(await client.pollQrStatus(qr.qrToken), { status: 'waiting' })
  assert.deepEqual(await client.pollQrStatus(qr.qrToken), { status: 'scanned' })
  const confirmed = await client.pollQrStatus(qr.qrToken)
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.botToken, botToken)
  assert.equal(confirmed.botId, botId)
  assert.equal(confirmed.boundUserId, owner)
  assert.equal(confirmed.baseUrl, 'https://ilinkai-2.weixin.qq.com')
  assert.equal(requests[0].url.origin, defaultIlinkBaseUrl)
  assert.equal(requests[0].url.pathname, '/ilink/bot/get_bot_qrcode')
  assert.equal(requests[0].url.searchParams.get('bot_type'), '3')
  assert.equal(requests[0].req.method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].req.body), { local_token_list: [] })
  assert.equal(requests[3].url.origin, confirmed.baseUrl)
  assert.equal(requests[3].url.pathname, '/ilink/bot/get_qrcode_status')
  assert.equal(requests[3].url.searchParams.get('qrcode'), qr.qrToken)
  for (const { req } of requests) {
    assert.equal(new Headers(req.headers).get('iLink-App-Id'), 'bot')
    assert.equal(new Headers(req.headers).has('Authorization'), false)
    assert.equal(req.redirect, 'error')
  }
})

test('iLink accepts direct inbound messages and uses the authorizing context to reply', async () => {
  let calls = 0
  const client = createIlinkClient({ fetchImpl: async (raw, req) => {
    const url = new URL(raw)
    const headers = new Headers(req.headers)
    const body = JSON.parse(req.body)
    ++calls
    assert.equal(headers.get('AuthorizationType'), 'ilink_bot_token')
    assert.equal(headers.get('Authorization'), 'Bearer ' + botToken)
    assert.equal(body.base_info.bot_agent, 'Mattie/0.3')
    assert.equal(url.origin, defaultIlinkBaseUrl)
    if (calls === 1) {
      assert.equal(url.pathname, '/ilink/bot/getupdates')
      assert.equal(body.get_updates_buf, 'previous-cursor')
      const fixture = {
        message_type: 1, from_user_id: owner, context_token: contextToken,
        item_list: [{ type: 1, text_item: { text: 'Status' } }],
      }
      const messages = [
        { ...fixture, message_id: '$U64$' },
        { ...fixture, message_id: 'second', item_list: [{ type: 2 }] },
        { ...fixture, message_id: 'bot', message_type: 2 },
        { ...fixture, message_id: 'group', group_id: 'group-chat' },
      ]
      return new Response(JSON.stringify({ ret: 0, get_updates_buf: 'next-cursor', msgs: messages })
        .replace('"$U64$"', '9223372036854775813'))
    }
    assert.equal(url.pathname, '/ilink/bot/sendmessage')
    assert.equal(body.msg.to_user_id, owner)
    assert.equal(body.msg.context_token, contextToken)
    assert.equal(body.msg.message_type, 2)
    assert.equal(body.msg.message_state, 2)
    assert.deepEqual(body.msg.item_list, [{ type: 1, text_item: { text: 'Hello' } }])
    return calls === 2 ? answer({ ret: 0 }) : answer({ ret: -2, errmsg: contextToken + botToken })
  } })
  const batch = await client.getUpdates({ botToken, cursor: 'previous-cursor' })
  assert.equal(batch.cursor, 'next-cursor')
  assert.deepEqual(batch.messages, [
    { id: '9223372036854775813', fromUserId: owner, contextToken, text: 'Status' },
    { id: 'second', fromUserId: owner, contextToken, text: '' },
  ])
  const input = { botToken, contextToken, toUserId: owner, text: 'Hello' }
  assert.deepEqual(await client.sendText(input), { ok: true })
  const expired = await client.sendText(input)
  assert.equal(expired.expiredToken, true)
  assert.equal(expired.errorCode, -2)
  assert.ok(!JSON.stringify(expired).includes(contextToken))
  assert.ok(!JSON.stringify(expired).includes(botToken))
})

test('iLink rejects unsafe pairing transitions and aborts a pending long poll', async () => {
  assert.throws(() => validateIlinkBaseUrl('http://example.com'), /HTTPS/)
  assert.throws(() => validateIlinkBaseUrl('https://user:pass@example.com'), /credentials/)
  assert.throws(() => validateIlinkBaseUrl('https://ilinkai.weixin.qq.com/#private-fragment'))
  const redirect = createIlinkClient({ fetchImpl: async () =>
    answer({ status: 'confirmed', bot_token: botToken, ilink_bot_id: botId, baseurl: 'https://other.example' }) })
  await assert.rejects(redirect.pollQrStatus('qr-fixture'), /untrusted host/)
  let captured
  const client = createIlinkClient({ fetchImpl: async (_url, req) => {
    captured = req.signal
    return new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }))
  } })
  const controller = new AbortController()
  const poll = assert.rejects(client.getUpdates({ botToken, signal: controller.signal }), { name: 'AbortError' })
  controller.abort()
  await poll
  assert.equal(captured.aborted, true)
})

test('a transient poll failure backs off and a provider PIN challenge never submits a guessed PIN', async () => {
  let calls = 0
  const client = createIlinkClient({ fetchImpl: async (raw, req) => {
    const url = new URL(raw)
    if (url.pathname.endsWith('/getupdates')) {
      if (++calls === 1) return answer({ errmsg: contextToken }, 503)
      return answer({ ret: -14, errmsg: botToken })
    }
    assert.equal(req.method, 'GET')
    assert.equal(url.searchParams.has('verify_code'), false)
    return answer({ status: 'need_verifycode' })
  } })
  await assert.rejects(client.pollQrStatus('fixture'), error =>
    error.status === 409 && /phone PIN/.test(error.message) && !error.message.includes(botToken))
  const outcome = await client.getUpdates({ botToken })
  assert.equal(calls, 2)
  assert.deepEqual(outcome, { messages: [], cursor: '', expiredToken: true, errorCode: -14 })
})

test('ClawBot account material stays in the vault and doctor reads expiry without creating state', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'mattie-clawbot-store-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const statePath = path.join(dataDir, 'wechat-clawbot.json')
  const vaultPath = path.join(dataDir, 'secrets.local.json')
  const now = 1_000_000
  assert.equal(await readClawbotDoctorStatus(dataDir, now), 'Disconnected')
  await assert.rejects(readFile(statePath), { code: 'ENOENT' })
  await assert.rejects(readFile(vaultPath), { code: 'ENOENT' })
  const oldVault = await createSecretVault(dataDir)
  const store = await openClawbotStore({ dataDir })
  t.after(() => store.close())
  await assert.rejects(openClawbotStore({ dataDir }), /owns this WeChat store/)
  await store.writeCredentials({ botToken, botId, contextToken })
  await store.update(draft => {
    draft.enabled = true
    draft.status = 'connected'
    draft.boundUserId = owner
    draft.contextTokenUpdatedAt = now
    draft.cursor = 'private-cursor-fixture'
    draft.contextToken = contextToken
    draft.missedNotifications = Array.from({ length: 12 }, (_, n) =>
      ({ id: String(n), summary: 'Summary ' + botToken, category: 'briefing', createdAt: now + n }))
  })
  assert.equal(store.snapshot().missedNotifications.length, 10)
  assert.equal(store.snapshot().missedNotifications[0].id, '2')
  const persisted = await readFile(statePath, 'utf8')
  for (const secret of [botToken, botId, contextToken, 'private-cursor-fixture']) assert.ok(!persisted.includes(secret))
  const vault = JSON.parse(await readFile(vaultPath, 'utf8'))
  assert.equal(vault.wechatBotToken, botToken)
  assert.equal(vault.wechatBotId, botId)
  assert.equal(vault.wechatContextToken, contextToken)
  assert.equal(oldVault.redactText(contextToken), '[redacted]')
  assert.equal(await readClawbotDoctorStatus(dataDir, now + 1), 'Connected')
  assert.equal(await readClawbotDoctorStatus(dataDir, now + 14.5 * 60 * 60_000), 'Token expired')
  await assert.rejects(oldVault.getSecret('wechatBotToken'), /Unknown vault field/)
  assert.ok(!Object.keys(await oldVault.getRedactedSecretStatus()).some(key => key.startsWith('wechat')))
  await store.close()
  const next = await openClawbotStore({ dataDir })
  t.after(() => next.close())
  assert.equal(next.snapshot().cursor, 'private-cursor-fixture')
  assert.deepEqual(await next.readCredentials(), { botToken, botId, contextToken })
  await next.clearCredentials()
  assert.deepEqual(await next.readCredentials(), {})
  assert.ok(!(await readFile(vaultPath, 'utf8')).includes(botToken))
})
