import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { startBridge } from './mattie-bridge.mjs'

const owner = 'fixture-owner@im.wechat'
const token = 'fixture-bot-credential-only-in-vault'
const botId = 'fixture-bot-identity-only-in-vault'
const context = 'fixture-context-credential-only-in-vault'
const codePattern = /\bAPPROVE ([A-HJ-NP-Z2-9]{4})\b/

async function until(condition, description) {
  const limit = Date.now() + 5000
  do {
    const result = await condition()
    if (result) return result
    await delay(15)
  } while (Date.now() < limit)
  assert.fail('Timed out waiting for '+description)
}

async function fixture(t, { causalWorkspace = false, projectionCapabilities } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mattie-wechat-bridge-'))
  const dataDir = path.join(directory, 'state')
  const workspace = causalWorkspace ? path.join(directory, 'causal-workspace') : undefined
  const inbound = []
  const outbound = []
  const toasts = []
  let nextId = 0
  let qrPolls = 0
  let cursorRevision = 0
  let now = Date.now()
  const client = {
    async startQrLogin() {
      return { qrUrl:'https://ilinkai.weixin.qq.com/fixture-pairing', qrToken:'fixture-qr-secret', expiresAt:now+180_000 }
    },
    async pollQrStatus() {
      return ++qrPolls < 2 ? { status:'waiting' } : { status:'confirmed', botToken:token, botId, boundUserId:owner }
    },
    async getUpdates({ signal }) {
      while (!inbound.length) await delay(15, undefined, { signal })
      return { messages:inbound.splice(0), cursor:'fixture-opaque-sync-buffer-'+(++cursorRevision) }
    },
    async sendText({ botToken, toUserId, contextToken, text }) {
      assert.equal(botToken === token && toUserId === owner && contextToken === context, true, 'Only the bound conversation is used.')
      outbound.push(text)
      return { ok:true }
    },
  }
  const bridge = await startBridge({port:0,dataDir,projectionCapabilities,origins:'https://showcase.example',onJarvisToast:toast=>toasts.push(toast),
    ...(workspace && { governanceWorkspaces:{ fixture:workspace } }),
    wechatOptions:{client,now:()=>now}})
  const origin = 'http://127.0.0.1:'+bridge.port
  const request = (url, method='GET', body, headers={}) => fetch(origin+url,{
    method,headers:body!==undefined ? {...headers,'Content-Type':'application/json'} : headers,
    body:body!==undefined ? JSON.stringify(body) : undefined,
  })
  const call = async (url, method, body) => {
    const response = await request(url,method,body)
    assert.equal(response.status,200,method+' '+url)
    return response.json()
  }
  const socket = new WebSocket(origin.replace('http:', 'ws:')+'/ws',{origin:'http://localhost:5173'})
  const frames = []
  socket.on('message',raw=>frames.push(JSON.parse(raw)))
  t.after(async () => {
    await bridge.close()
    await rm(directory,{recursive:true,force:true})
  })
  await once(socket,'open')
  socket.send(JSON.stringify({type:'workbench.subscribe',wechatStatus:true,countsOnly:true}))
  await until(()=>frames.some(frame=>frame.type==='wechat_status'),'initial WeChat status')
  await call('/api/settings','PATCH',{plannerMode:'heuristic',voice:{quietHours:{enabled:false}}})
  await call('/api/wechat/settings','PATCH',{enabled:true,pushApprovals:true,pushWeeklyReview:true})
  const qr = await call('/api/wechat/login/start','POST')
  assert.equal(qr.qrUrl, 'https://ilinkai.weixin.qq.com/fixture-pairing')
  assert.ok(qr.qrSessionId)
  assert.equal(JSON.stringify(qr).includes('fixture-qr-secret'),false)
  await until(async ()=> (await call('/api/wechat/login/status')).status==='confirmed','QR confirmation')
  function say(text, fromUserId=owner) {
    inbound.push({text,fromUserId,contextToken:context,id:'message-'+(++nextId)})
  }
  say('status')
  await until(()=>outbound.length>0,'first authorized reply')
  return { directory, dataDir, workspace, request, call, socket, frames, outbound, toasts, say, advance(ms) { now += ms } }
}

function fixturePdf(text) {
  const stream = 'BT /F1 12 Tf 20 200 Td ('+text+') Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+Buffer.byteLength(stream)+' >>\nstream\n'+stream+'\nendstream',
  ]
  let result = '%PDF-1.4\n'
  const offsets = objects.map((body,i)=>{
    const offset = Buffer.byteLength(result)
    result += (i+1)+' 0 obj\n'+body+'\nendobj\n'
    return String(offset).padStart(10,'0')+' 00000 n \n'
  })
  const xref = Buffer.byteLength(result)
  return result+'xref\n0 6\n0000000000 65535 f \n'+offsets.join('')+
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n'
}

function actualGate(fixture, slotIndex) {
  return fixture.call('/api/approval/request','POST',{
    slotIndex,provider:'Fixture agent',name:'Fixture approval',command:'git commit --dry-run',
    summary:'Review the fixture Git operation.',timeoutMs:15_000,
  })
}
function newCode(fixture, index) {
  return until(()=>fixture.outbound.slice(index).map(text=>text.match(codePattern)?.[1]).find(Boolean),'a remote approval code')
}

test('paired WeChat reads cited PDF context, controls Focus, mirrors owner turns, and isolates credentials', {timeout:20_000}, async t=>{
  const f = await fixture(t)
  const denied = {Origin:'https://showcase.example'}
  assert.equal((await f.request('/api/wechat/status','GET',undefined,denied)).status,403)
  const folder = path.join(f.directory,'course')
  await mkdir(folder)
  await writeFile(path.join(folder,'Week04.pdf'),fixturePdf('Clustered indexes help B-tree range queries by keeping neighboring rows on the same pages.'))
  const indexed = await f.call('/api/knowledge/folders','PUT',{folders:[{id:'course',label:'Course',path:folder,enabled:true}]})
  assert.equal(indexed.fileCount,1)
  const search = await f.call('/api/knowledge/search?q=clustered%20indexes')
  assert.equal(search.results[0]?.citation,'Week04.pdf · p.1')
  const count = f.outbound.length
  f.say('unknown-owner probe','someone-else@im.wechat')
  f.say('How do clustered indexes support B-tree range queries?')
  const answer = await until(()=>f.outbound[count],'an owner reply')
  assert.match(answer,/\[Week04\.pdf · p\.1\]/)
  f.say('start focus 25')
  await until(async ()=> (await f.call('/api/focus/state')).phase==='focus','the live Focus timer')
  const turnList = await until(async ()=>{
    const raw = await readFile(path.join(f.dataDir,'comms.json'),'utf8')
    return raw.includes('[Week04.pdf · p.1]') ? JSON.parse(raw).messages : null
  },'the shared transcript')
  assert.ok(turnList.some(message=>message.roomId==='dm-lead' && message.channel==='wechat' && message.role==='user'))
  assert.ok(turnList.some(message=>message.roomId==='dm-lead' && message.channel==='wechat' && message.role==='agent'))
  assert.ok(!turnList.some(message=>message.content.includes('unknown-owner probe')))
  const redacted = [
    await f.call('/api/wechat/status'),await f.call('/api/wechat/login/status'),await f.call('/api/secrets'),
    f.frames,turnList,await readFile(path.join(f.dataDir,'wechat-clawbot.json'),'utf8'),
    await readFile(path.join(f.dataDir,'workbench.json'),'utf8'),
  ]
  assert.equal([token,botId,context].some(secret=>JSON.stringify(redacted).includes(secret)),false)
  const vault = JSON.parse(await readFile(path.join(f.dataDir,'secrets.local.json'),'utf8'))
  assert.equal(vault.wechatBotToken===token && vault.wechatBotId===botId && vault.wechatContextToken===context,true)
  await f.call('/api/wechat/disconnect','POST')
  const cleared = await readFile(path.join(f.dataDir,'secrets.local.json'),'utf8')
  assert.equal([token,botId,context].some(secret=>cleared.includes(secret)),false)
})

test('WeChat resolves exact live gates, rejects replay, and honors desktop preemption', {timeout:20_000}, async t=>{
  const f = await fixture(t)
  let start = f.outbound.length
  const accepted = actualGate(f,0)
  const code = await newCode(f,start)
  f.say('APPROVE '+code)
  const result = await accepted
  assert.equal(result.decision,'approve')
  assert.equal(result.reason,'wechat')
  await until(()=>f.frames.some(frame=>frame.type==='slot' && frame.slot.slotIndex===0 && frame.slot.status==='TOOL_EXEC'),'desk approval synchronizing')
  await until(()=>f.outbound.some(text=>text.startsWith('Approved '+code)),'approval acknowledgement')
  start = f.outbound.length
  f.say('APPROVE '+code)
  const replay = await until(()=>f.outbound[start],'replay response')
  assert.equal(replay.startsWith('Approved'),false)

  start = f.outbound.length
  const preempted = actualGate(f,1)
  const lateCode = await newCode(f,start)
  const gate = await until(()=>f.frames.findLast(frame=>frame.type==='slot' && frame.slot.slotIndex===1 && frame.slot.pendingApproval),'desktop gate')
  f.socket.send(JSON.stringify({type:'abort',approvalId:gate.slot.pendingApproval.id}))
  assert.equal((await preempted).decision,'abort')
  start = f.outbound.length
  f.say('APPROVE '+lateCode)
  assert.equal((await until(()=>f.outbound[start],'desktop preemption response')).startsWith('Approved'),false)

  start = f.outbound.length
  f.say('delete project files')
  const deleteCode = await newCode(f,start)
  await until(()=>f.frames.some(frame=>frame.type==='slot' && frame.slot.pendingApproval?.command==='Delete files'),'a pending delete review')
  f.say('ABORT '+deleteCode)
  await until(()=>f.outbound.some(text=>text.startsWith('Aborted '+deleteCode)),'remote abort acknowledgement')
  const raw = await readFile(path.join(f.dataDir,'comms.json'),'utf8')
  assert.ok(![code,lateCode,deleteCode].some(value=>raw.includes(value)),'Approval codes stay out of the transcript.')
})

test('Away protects the desk and offers an eligible pending approval to the paired WeChat owner', {timeout:20_000}, async t=>{
  const f = await fixture(t)
  await f.call('/api/attention/contract','PUT',{posture:'away'})
  const firstMessage = f.outbound.length
  const waiting = actualGate(f,0)
  const code = await newCode(f,firstMessage)
  f.say('ABORT '+code)
  const result = await waiting
  assert.equal(result.decision,'abort')
  assert.equal(result.reason,'wechat')
  const { events } = await f.call('/api/attention/ledger')
  assert.deepEqual(events.filter(event=>event.approvalId===result.approvalId).map(event=>[event.type,event.whileAway]), [
    ['approval_requested',true], ['shield_deferred',true], ['decision_aborted',true],
  ])
})

test('a universal intake approval reaches the paired WeChat owner after it is recorded', {timeout:20_000}, async t=>{
  const f = await fixture(t)
  await f.call('/api/attention/contract','PUT',{posture:'away'})
  const ingest = await f.call('/api/ingest-token')
  const firstMessage = f.outbound.length
  const response = await f.request('/api/intake/event','POST',{
    source:'custom', sessionId:'fixture-universal', project:'Test project', provider:'Fixture agent',
    type:'approval_requested', command:'Review changes', summary:'Review the fixture JavaScript change.',
  },{ Authorization:'Bearer '+ingest.token })
  assert.equal(response.status,202)
  const receipt = await response.json()
  const code = await newCode(f,firstMessage)
  f.say('ABORT '+code)
  const resolved = await until(async ()=>{
    const { events } = await f.call('/api/attention/ledger')
    return events.find(event=>event.type==='decision_aborted' && event.approvalId===receipt.approvalId)
  },'the persisted WeChat decision')
  assert.equal(resolved.actor,'wechat')
  assert.equal(resolved.whileAway,true)
})

for (const deciding of [false, true]) test(deciding
  ? 'local projection.decide disables WeChat rollback even before a peer connects'
  : 'a paired WeChat owner can approve a targeted causal rollback exactly once', {timeout:30_000}, async t => {
  const f = await fixture(t, { causalWorkspace:true,
    projectionCapabilities:deciding ? ['projection.decide','projection.read'] : ['projection.read'] })
  const cwd = f.workspace
  await mkdir(cwd)
  const git = (...args) => execFileSync('git', args, { cwd, encoding:'utf8', windowsHide:true }).trim()
  git('init', '-q')
  git('config', 'user.name', 'Mattie fixture')
  git('config', 'user.email', 'mattie-fixture@example.invalid')
  git('config', 'core.autocrlf', 'false')
  const target = path.join(cwd, 'schema.txt')
  const other = path.join(cwd, 'other.txt')
  await writeFile(target, 'baseline\n')
  await writeFile(other, 'other baseline\n')
  git('add', '--', 'schema.txt', 'other.txt')
  git('commit', '-qm', 'fixture baseline')
  const baseCommit = git('rev-parse', 'HEAD')
  await writeFile(target, 'agent edit\n')
  git('commit', '-qam', 'fixture delivery')
  await writeFile(other, 'unrelated user edit\n')

  const ingest = await f.call('/api/ingest-token')
  const source = { source:'custom', sessionId:'paired-rollback-producer', project:'Rollback fixture', provider:'Local' }
  const sendEvent = details => f.request('/api/intake/event', 'POST', { ...source, ...details }, { Authorization:'Bearer '+ingest.token })
  const progress = await sendEvent({ type:'progress', summary:'Preparing fixture edit', intentScope:{ summary:'Edit fixture files', allowedPaths:['**'] } })
  assert.equal(progress.status, 200)
  const { slotId } = await progress.json()
  const completed = await sendEvent({ type:'completed', summary:'Delivered fixture edit', stepId:'paired-rollback-step',
    workspaceKey:'fixture', touchedPaths:['schema.txt'], baseCommit })
  assert.equal(completed.status, 200)
  await f.call('/api/attention/contracts/'+encodeURIComponent('bridge:'+slotId), 'PUT', { forbiddenPaths:['schema.txt'] })
  const firstMessage = f.outbound.length
  const pending = await f.request('/api/governance/steps/paired-rollback-step/rollback-request', 'POST', {})
  assert.equal(pending.status, 202)
  const { approvalId } = await pending.json()
  if (deciding) {
    f.say('status')
    await until(()=>f.outbound.length>firstMessage,'paired owner response')
    assert.ok(!f.outbound.slice(firstMessage).some(text => codePattern.test(text)))
    assert.equal(await readFile(target,'utf8'), 'agent edit\n')
    assert.ok(!(await f.call('/api/attention/ledger')).events.some(event =>
      event.approvalId === approvalId && event.type === 'decision_approved'))
    return
  }
  const code = await newCode(f, firstMessage)
  assert.match(f.outbound.find(message => message.includes(code)), /Roll back invalidated step\?\nImpact: schema\.txt/)
  assert.equal(await readFile(target,'utf8'), 'agent edit\n')

  f.say('APPROVE '+code)
  await until(async () => (await f.call('/api/governance/causal')).steps.some(step =>
    step.stepId === 'paired-rollback-step' && step.status === 'rolled_back'), 'paired rollback to persist')
  assert.equal(await readFile(target,'utf8'), 'baseline\n')
  assert.equal(await readFile(other,'utf8'), 'unrelated user edit\n')
  const { events } = await f.call('/api/attention/ledger')
  assert.equal(events.find(event => event.type === 'decision_approved' && event.approvalId === approvalId)?.actor, 'wechat')
  assert.equal(events.filter(event => event.type === 'causal_rolled_back' && event.stepId === 'paired-rollback-step').length, 1)
  await until(() => f.outbound.some(message => message.startsWith('Approved '+code)), 'approval acknowledgement')
  const replayStart = f.outbound.length
  f.say('APPROVE '+code)
  const replay = await until(() => f.outbound[replayStart], 'late replay response')
  assert.equal(replay.startsWith('Approved'), false)
})

test('a pending Away approval is offered again when WeChat approval push is re-enabled', {timeout:20_000}, async t=>{
  const f = await fixture(t)
  await f.call('/api/attention/contract','PUT',{posture:'away'})
  const firstMessage = f.outbound.length
  const waiting = actualGate(f,0)
  waiting.catch(() => {})
  const oldCode = await newCode(f,firstMessage)
  const disabled = await f.call('/api/wechat/settings','PATCH',{pushApprovals:false})
  assert.equal(disabled.status,'connected')
  assert.equal(disabled.activeRemoteApprovalCount,0)

  const nextMessage = f.outbound.length
  await f.call('/api/wechat/settings','PATCH',{pushApprovals:true})
  const code = await newCode(f,nextMessage)
  assert.notEqual(code,oldCode)
  f.say('ABORT '+code)
  const result = await waiting
  assert.equal(result.decision,'abort')
  assert.equal(result.reason,'wechat')
})

test('weekly review buffers during TTL expiry and one owner message clears the desktop notice and backlog', {timeout:20_000}, async t=>{
  const f = await fixture(t)
  const sentCount = f.outbound.length
  f.advance(15 * 60 * 60_000)
  await f.call('/api/planning/weekly-review/run','POST')
  const expired = await until(()=>f.frames.findLast(frame=>frame.type==='wechat_status' &&
    frame.status==='token_expired' && frame.missedNotifications.length===1),'the first missed review')
  assert.equal(expired.missedNotifications[0].category,'weekly_review')
  await f.call('/api/planning/weekly-review/run','POST')
  await until(()=>f.frames.some(frame=>frame.type==='wechat_status' && frame.status==='token_expired' &&
    frame.missedNotifications.length===2),'the second missed review')
  assert.equal(f.toasts.filter(item=>item.kind==='wechat_token_expired').length,1)
  assert.equal(f.outbound.length,sentCount)

  f.say('today')
  await until(()=>f.outbound.slice(sentCount).some(text=>text.includes('2 missed alert(s)')),'the renewal reply and digest')
  await until(()=>f.frames.slice(f.frames.indexOf(expired)+1).some(frame=>frame.type==='wechat_status' &&
    frame.status==='connected' && frame.missedNotifications.length===0),'the cleared status over WS')
})
