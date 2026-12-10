import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createClawbotService } from './clawbotService.mjs'

const ownerId = 'authorized-owner@im.wechat'
const botToken = 'fixture-bearer-only-in-the-vault'
const botId = 'fixture-bot-identifier'
const context = 'fixture-secret-context-value'
const ttl = 14.5 * 60 * 60_000

async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await wait(20)
  }
  assert.fail('The WeChat fixture did not reach its expected state.')
}

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'mattie-clawbot-'))
  const outbound = [], timeline = [], statuses = [], expiry = [], polls = []
  const received = []
  let deliveryResult = { ok:true }, wake
  let clock = 1_800_000_000_000, messageId = 0, loginPolls = 0
  const client = {
    async startQrLogin() {
      return { qrToken:'private-qr-session-value', qrUrl:'https://weixin.qq.com/mattie-fixture', expiresAt:clock + 180_000 }
    },
    async pollQrStatus() {
      return ++loginPolls === 1 ? { status:'waiting' } :
        { status:'confirmed', botToken, botId, boundUserId:options.unbound ? null : ownerId }
    },
    async getUpdates({ signal }) {
      polls.push(signal)
      if (received.length) return received.shift()
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason)
        const abort = () => { wake = null; reject(signal.reason) }
        signal.addEventListener('abort', abort, { once:true })
        wake = () => {
          wake = null
          signal.removeEventListener('abort', abort)
          resolve(received.shift())
        }
      })
    },
    async sendText(message) {
      outbound.push(message)
      const result = deliveryResult
      deliveryResult = { ok:true }
      return result
    },
  }
  const service = await createClawbotService({ dataDir, client, now:() => clock,
    recordTurn:entry => timeline.push(entry), onStatus:frame => statuses.push(frame), onExpiry:notice => expiry.push(notice),
    ...options.overrides,
  })
  t.after(async () => {
    await service.close()
    await rm(dataDir, { recursive:true, force:true })
  })
  function receive(text, sender = ownerId, id = String(++messageId), contextToken = context) {
    received.push({ cursor:'private-cursor-' + messageId, messages:[{ id, fromUserId:sender, text, contextToken }] })
    wake?.()
  }
  function pollResult(result) { received.push(result); wake?.() }
  async function pair() {
    await service.start()
    assert.equal(polls.length, 0)
    const qr = await service.startLogin()
    assert.equal(qr.status, 'waiting')
    assert.equal(qr.qrUrl, 'https://weixin.qq.com/mattie-fixture')
    assert.ok(!Object.hasOwn(qr, 'qrToken'))
    await eventually(() => service.loginStatus().status === 'confirmed')
    assert.equal(service.status().status, 'connected')
    await eventually(() => polls.length)
  }
  return { service, outbound, timeline, statuses, expiry, polls, dataDir, receive, pair, pollResult,
    advance:milliseconds => { clock += milliseconds },
    rejectNext:result => { deliveryResult = result },
  }
}

test('a QR confirmation without an owner does not activate the channel', { timeout:10_000 }, async t => {
  const { service, receive, polls, outbound } = await fixture(t, { unbound:true })
  await service.startLogin()
  receive('status', 'foreign-sender@im.wechat')
  await eventually(() => service.loginStatus().status === 'expired' && service.status().status === 'error')
  assert.equal(service.status().boundUserHint, null)
  assert.equal(polls.length, 0)
  assert.equal(outbound.length, 0)
})

test('QR credentials stay in the vault and only the verified owner may use the channel', { timeout:10_000 }, async t => {
  const { service, pair, receive, outbound, timeline, statuses, polls, dataDir } = await fixture(t)
  await pair()
  assert.ok(service.status().boundUserHint)
  receive('hello', ownerId, 'durable-message-1')
  await eventually(() => outbound.length === 1)
  await eventually(() => service.status().lastOutboundAt != null)
  await eventually(() => timeline.length === 2)
  receive('a duplicate iLink event', ownerId, 'durable-message-1', 'duplicate-token-ignored')
  receive('delete project files', 'foreign-sender@im.wechat', 'unauthorized-event', 'foreign-context-value')
  await eventually(async () => (await readFile(path.join(dataDir, 'wechat-clawbot.json'), 'utf8')).includes('sender_rejected'))
  assert.equal(outbound.length, 1)
  assert.deepEqual(timeline.map(({ direction }) => direction), ['inbound','outbound'])
  assert.equal(outbound[0].toUserId, ownerId)
  assert.equal(service.status().tokenFreshness, 'active')
  const state = await readFile(path.join(dataDir, 'wechat-clawbot.json'), 'utf8')
  const vault = JSON.parse(await readFile(path.join(dataDir, 'secrets.local.json'), 'utf8'))
  assert.equal(vault.wechatBotToken, botToken)
  assert.equal(vault.wechatBotId, botId)
  for (const secret of [botToken,botId,context,'foreign-context-value','private-cursor','foreign-sender']) {
    assert.ok(!state.includes(secret))
    assert.ok(!JSON.stringify(statuses).includes(secret))
  }
  await service.disconnect()
  assert.equal(service.status().status, 'disconnected')
  assert.equal(polls.at(-1).aborted, true)
  const cleared = JSON.parse(await readFile(path.join(dataDir, 'secrets.local.json'), 'utf8'))
  assert.ok(!Object.hasOwn(cleared, 'wechatBotToken'))
})

test('local TTL and provider expiry buffer only missed summaries and recover through owner text', { timeout:10_000 }, async t => {
  const { service, pair, receive, outbound, expiry, advance, rejectNext } = await fixture(t)
  await pair()
  await service.patchSettings({ pushBriefing:true, pushWeeklyReview:true, pushDdl:true })
  receive('hello')
  await eventually(() => outbound.length === 1 && service.status().lastOutboundAt != null)
  advance(ttl)
  assert.equal(await service.notify('briefing', 'Morning briefing'), false)
  assert.equal(await service.notify('daily_plan', 'Two confirmed study blocks'), false)
  assert.equal(outbound.length, 1)
  assert.equal(expiry.length, 1)
  assert.equal(service.status().status, 'token_expired')
  assert.equal(service.status().missedNotifications.length, 2)
  receive('renew', ownerId, 'renewal-1', 'fresh-after-local-expiry')
  await eventually(() => outbound.length === 2 && service.status().missedNotifications.length === 0)
  assert.match(outbound[1].text, /While away: 2 missed alert/)
  assert.equal(outbound[1].contextToken, 'fresh-after-local-expiry')
  assert.equal(service.status().status, 'connected')
  rejectNext({ ok:false, expiredToken:true, errorCode:-14 })
  assert.equal(await service.notify('weekly_review', 'Weekly report saved. 2 proposals pending.'), false)
  assert.equal(expiry.length, 2)
  assert.equal(service.status().status, 'token_expired')
  assert.equal(service.status().missedNotifications[0].category, 'weekly_review')
  receive('back', ownerId, 'renewal-2', 'fresh-after-provider-expiry')
  await eventually(() => outbound.length === 4 && service.status().missedNotifications.length === 0)
  assert.equal(service.status().tokenFreshness, 'active')
})

test('quick commands and local citations use injected Jarvis services; Tier 1 cannot execute directly', { timeout:10_000 }, async t => {
  let focusOptions
  const approvals = []
  const { service, pair, receive, outbound, timeline } = await fixture(t, { overrides:{
    getFocusStore:() => ({ start:options => { focusOptions = options } }),
    getStatusSummary:() => 'Today: confirmed Deep work at 09:30.',
    replyLead:({ text }) => {
      assert.match(text, /索引/)
      return 'For range scans, use the B-tree notes [Week04.pdf · p.2].'
    },
    requestApproval:entry => { approvals.push(entry); return { approvalId:'delete-review' } },
  } })
  await pair()
  for (const text of ['today', 'start focus 25', '聚簇索引是什么？', 'delete project files']) {
    const next = outbound.length + 1
    receive(text)
    await eventually(() => outbound.length === next)
  }
  assert.equal(focusOptions.durationSec, 1500)
  assert.equal(approvals[0].action, 'file_delete')
  assert.match(outbound[2].text, /\[Week04\.pdf · p\.2\]/)
  assert.match(outbound[3].text, /Orange Key review/)

  await service.patchSettings({ pushApprovals:true })
  let decision = null
  assert.equal(await service.offerApproval({ approvalId:'delete-review', title:'Delete files review',
    summary:'delete project files', isPending:() => decision === null, resolve:value => { decision = value; return true } }), true)
  const code = outbound.at(-1).text.match(/APPROVE ([A-Z0-9]{4})/)[1]
  receive('ABORT ' + code)
  await eventually(() => outbound.length === 6)
  assert.equal(decision, 'abort')
  assert.match(outbound.at(-1).text, new RegExp('Aborted '+code))
  assert.ok(timeline.every(entry => !entry.text.includes(code)))
})

test('Quiet Hours leave direct and urgent approval replies available and turning off approvals revokes codes', { timeout:10_000 }, async t => {
  const { service, pair, receive, outbound } = await fixture(t, { overrides:{ isQuiet:() => true } })
  await pair()
  receive('hello')
  await eventually(() => outbound.length === 1)
  assert.equal(await service.notify('ddl', 'Deadline alert', { urgent:true }), false)
  assert.equal(service.status().missedNotifications.length, 0)
  let approved = false
  assert.equal(await service.offerApproval({ approvalId:'quiet-approval', title:'Approval',
    summary:'Review a pending run', isPending:() => true, resolve:() => { approved = true; return true } }), true)
  const code = outbound.at(-1).text.match(/APPROVE ([A-Z0-9]{4})/)[1]
  assert.equal(service.status().activeRemoteApprovalCount, 1)
  await service.patchSettings({ pushApprovals:false })
  assert.equal(service.status().activeRemoteApprovalCount, 0)
  receive('APPROVE ' + code)
  await eventually(() => outbound.length === 3)
  assert.equal(approved, false)
  assert.match(outbound.at(-1).text, /no longer active/)
})

test('shutdown rejects a queued QR start without opening a new transport', { timeout:10_000 }, async t => {
  let starts = 0
  const { service } = await fixture(t, { overrides:{
    client:{ async startQrLogin() { starts++; return { qrToken:'should-not-open' } } },
  } })
  await service.start()
  const pairing = service.startLogin()
  const closing = service.close()
  const [result] = await Promise.allSettled([pairing, closing])
  assert.equal(starts, 0)
  assert.equal(result.status, 'rejected')
  assert.equal(result.reason.status, 503)
  assert.equal(service.status().status, 'disconnected')
})

test('an inbound Focus command waiting for the store does not start a session after shutdown', { timeout:10_000 }, async t => {
  let startCount = 0
  const requested = Promise.withResolvers()
  const focusStore = Promise.withResolvers()
  const { service, pair, receive } = await fixture(t, { overrides:{
    getFocusStore:() => { requested.resolve(); return focusStore.promise },
  } })
  await pair()
  receive('start focus 25')
  await requested.promise
  const closing = service.close()
  focusStore.resolve({ start:() => { startCount++ } })
  await closing
  assert.equal(startCount, 0)
})

test('a remote approval includes the whole action or asks for desk review without a code', { timeout:10_000 }, async t => {
  const { service, pair, receive, outbound } = await fixture(t)
  await pair()
  receive('hello')
  await eventually(() => outbound.length === 1)
  const offer = (id, summary) => service.offerApproval({ approvalId:id, title:'Approval action',
    summary, isPending:() => true, resolve:() => true })

  const normal = 'Email recipient alice@example.invalid\n' + 'Body detail '.repeat(95) + 'Exact last line'
  assert.equal(await offer('normal', normal), true)
  assert.ok(outbound[1].text.includes(normal))
  assert.match(outbound[1].text, /APPROVE [A-Z0-9]{4}/)
  assert.equal(service.status().activeRemoteApprovalCount, 1)

  assert.equal(await offer('large', normal + ' Important target '.repeat(100)), true)
  assert.doesNotMatch(outbound[2].text, /APPROVE [A-Z0-9]{4}/)
  assert.match(outbound[2].text, /desk.*exact details/i)
  assert.equal(service.status().activeRemoteApprovalCount, 1)
})

test('account polling failures suspend outbound delivery and keep context renewal separate', { timeout:10_000 }, async t => {
  const { service, pair, receive, outbound, expiry, pollResult } = await fixture(t)
  await pair()
  receive('hello')
  await eventually(() => outbound.length === 1)
  pollResult({ messages:[], cursor:'private-auth-error', authFailed:true, errorCode:401 })
  await eventually(() => service.status().status === 'error')
  assert.equal(await service.notify('ddl', 'Due soon'), false)
  assert.equal((await service.sendTest()).ok, false)
  assert.equal(service.status().status, 'error')
  assert.equal(expiry.length, 0)
  assert.equal(outbound.length, 1)
  await service.patchSettings({ enabled:true })
  pollResult({ messages:[], cursor:'private-healthy-restart' })
  await eventually(() => service.status().status === 'connected')
  assert.equal((await service.sendTest()).ok, true)
  assert.equal(outbound.length, 2)
})

test('only delivered outbound replies appear in the shared conversation', { timeout:10_000 }, async t => {
  const { pair, receive, outbound, timeline, rejectNext } = await fixture(t)
  await pair()
  rejectNext({ ok:false, errorCode:503 })
  receive('first')
  await eventually(() => outbound.length === 1)
  receive('second')
  await eventually(() => outbound.length === 2 && timeline.at(-1)?.direction === 'outbound')
  assert.deepEqual(timeline.map(({ direction }) => direction), ['inbound','inbound','outbound'])
})
