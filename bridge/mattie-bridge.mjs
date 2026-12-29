import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { RequestError, SlotManager, terminal } from './slotManager.mjs'
import { projectionPath, takeProjectionKey, takeCapabilities, readProjectionJSON } from './veyraProjection.mjs'
import { DECIDE } from './veyraSchema.mjs'
import { createVeyraDesk, classifyGate } from './veyraDesk.mjs'
import { createWeatherService } from '../daemon/environment/weatherService.mjs'
import { createVoiceService, maxVoiceAudioBytes, supportsVoiceAudio } from '../daemon/voice/voiceService.mjs'
import { createKnowledgeIndex } from '../daemon/knowledge/knowledgeIndex.mjs'
import { dailyPath, routeDaily } from './dailyRoutes.mjs'
import { routeWechat, wechatDeskSummary, wechatPath, wechatReport } from './wechatRoutes.mjs'
import { classifyAction, classifyVoiceIntent, TIER_1_ORANGE_KEY_GATE } from '../daemon/policy.mjs'
import { evaluateDecisionCard } from '../daemon/attention/decisionEvaluator.mjs'
import { isAttentionPosture, maxFocusNoteLength, shieldsAttention, shouldBreakThroughShield } from '../daemon/attention/attentionPolicy.mjs'
import { openAttentionContractStore } from '../daemon/attention/attentionContractStore.mjs'
import { openIntentStore } from '../daemon/attention/intentStore.mjs'
import { attentionEventTypes, attentionLedgerCapacity, openAttentionLedger } from '../daemon/attention/attentionLedger.mjs'
import { openCausalStore } from '../daemon/governance/causalStore.mjs'
import { authorizeCausalRollback, captureCausalRollbackCommits, executeCausalRollback, isCausalRelativePath, planCausalRollback } from '../daemon/governance/causalRollback.mjs'
import { openDogfoodStore } from '../daemon/telemetry/dogfoodStore.mjs'
import { dogfoodPath, routeDogfood } from '../daemon/telemetry/dogfoodRoutes.mjs'
import { createSecretVault, defaultDataDir } from '../daemon/secrets.mjs'
import { writerLock } from '../daemon/store.mjs'
import { serialPlanningWork } from '../daemon/planning/persistence.mjs'
import { connectDetectPath, connectPingPath, intakeEventPath, intakeLifecycle, intakeSessionId,
  readIntakeEvent } from '../daemon/connect/intakeProtocol.mjs'

const host = '127.0.0.1'
const maxBodyBytes = 64 * 1024
const maxMemoryBytes = 128 * 1024
const maxWorkflowBytes = 8 * 1024 * 1024
const maxApprovalMs = 10 * 60_000
const attentionScopePath = '/api/attention/scope'
const attentionContractsPath = '/api/attention/contracts'
const attentionContractPath = '/api/attention/contract'
const attentionLedgerPath = '/api/attention/ledger'
const attentionPath = path => typeof path === 'string' && /^\/api\/attention(?:\/|\?|$)/.test(path)
const causalPath = path => typeof path === 'string' && /^\/api\/governance(?:\/|\?|$)/.test(path)
const telemetryPath = path => typeof path === 'string' && dogfoodPath(path.split('?')[0])
const decisionActions = new Set(['edit', 'schema_change', 'email_send', 'external_send', 'file_delete', 'git_push'])
const wechatActionLabels = {
  email_send: 'Send an email', file_delete: 'Delete files', file_overwrite: 'Overwrite files',
  git_commit: 'Commit code', git_push: 'Push code',
}
const statuses = new Set(['IDLE', 'THINKING', 'CODING', 'TOOL_EXEC', 'COMPLETED'])
const defaultOrigins = [
  'tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost',
  'http://localhost:5173', 'http://127.0.0.1:5173',
  'http://localhost:4173', 'http://127.0.0.1:4173',
]

function requireValue(condition, message, status = 400) {
  if (!condition) throw new RequestError(status, message)
}
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function stringField(value, key, limit, required = false) {
  if (value[key] === undefined && !required) return undefined
  requireValue(typeof value[key] === 'string' && value[key].trim().length > 0 && value[key].length <= limit,
    `Expected ${key} to contain 1–${limit} characters.`)
  return value[key]
}
function readDiff(value) {
  if (value === undefined || value === null) return undefined
  requireValue(object(value), 'Expected diff to contain a path and unified diff lines.')
  const path = stringField(value, 'path', 512, true)
  requireValue(Array.isArray(value.lines) && value.lines.length <= 128 &&
    value.lines.every(line => typeof line === 'string' && line.length <= 2048), 'Invalid diff lines.')
  return { path, lines: value.lines }
}
function readPaths(body, key, count, limit) {
  const values = body[key]
  if (values === undefined) return undefined
  requireValue(Array.isArray(values) && values.length <= count && values.every(value =>
    typeof value === 'string' && value.trim() && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value)),
  'Invalid ' + key + '.')
  return values.map(value => value.trim())
}
function readIntentScope(value, requireSummary = false) {
  requireValue(object(value), 'Expected intentScope to be an object.')
  const scope = {}
  const summary = stringField(value, 'summary', 300, requireSummary)
  if (summary !== undefined) scope.summary = summary.trim()
  for (const name of ['allowedPaths', 'forbiddenPaths']) {
    if (value[name] !== undefined) scope[name] = readPaths(value, name, 64, 300)
  }
  for (const name of ['allowSchemaChange', 'allowExternalSend', 'allowGitPush']) {
    if (value[name] !== undefined) {
      requireValue(typeof value[name] === 'boolean', 'Invalid ' + name + '.')
      scope[name] = value[name]
    }
  }
  return scope
}

function readAttentionContractPatch(body) {
  requireValue(object(body), 'Expected an attention contract settings object.')
  const patch = {}
  if (body.posture !== undefined) {
    requireValue(isAttentionPosture(body.posture), 'Invalid attention posture.')
    patch.posture = body.posture
  }
  if (body.focusNote !== undefined) {
    requireValue(typeof body.focusNote === 'string' && body.focusNote.length <= maxFocusNoteLength,
      'Keep your current focus to one line (' + maxFocusNoteLength + ' characters).')
    patch.focusNote = body.focusNote
  }
  for (const field of ['autoDeepWorkOnFocus', 'cameraGlideOnIntervention']) {
    if (body[field] === undefined) continue
    requireValue(typeof body[field] === 'boolean', 'Invalid ' + field + '.')
    patch[field] = body[field]
  }
  return patch
}

function readLedgerEvent(body) {
  requireValue(object(body) && attentionEventTypes.includes(body.type), 'Invalid attention event.')
  requireValue(body.actor !== 'veyra-mobile', 'Reserved decision actor.', 403)
  const event = { type: body.type, timestamp: body.timestamp ?? Date.now() }
  requireValue(Number.isSafeInteger(event.timestamp) && event.timestamp >= 0, 'Invalid event timestamp.')
  for (const field of ['id','source','sessionKey','approvalId','summary','projectId','projectLabel','provider','guidance','actor','status','intentStatus']) {
    if (body[field] !== undefined) event[field] = stringField(body, field, field === 'guidance' ? 500 : 512)
  }
  if (event.source !== undefined) requireValue(['bridge','t3','mock'].includes(event.source), 'Invalid event source.')
  for (const field of ['dispatchedToThread','whileAway']) {
    if (body[field] === undefined) continue
    requireValue(typeof body[field] === 'boolean', 'Invalid ' + field + '.')
    event[field] = body[field]
  }
  if (body.contractVersion !== undefined) {
    requireValue(Number.isSafeInteger(body.contractVersion) && body.contractVersion >= 1, 'Invalid contract version.')
    event.contractVersion = body.contractVersion
  }
  return event
}

function queryInteger(query, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!query.has(name)) return undefined
  const value = query.get(name)
  const parsed = Number(value)
  requireValue(/^\d+$/.test(value) && Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum,
    'Invalid ledger ' + name + '.')
  return parsed
}
function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}
const contentType=req=>req.headers['content-type']?.split(';')[0].trim().toLowerCase()
async function readBytes(req,limit) {
  requireValue(!(Number(req.headers['content-length']) > limit), 'Request exceeds the body limit.', 413)
  let length = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    requireValue(length <= limit, 'Request exceeds the body limit.', 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
async function readBody(req,limit=maxBodyBytes) {
  requireValue(contentType(req) === 'application/json', 'Use Content-Type: application/json.', 415)
  const bytes=await readBytes(req,limit)
  let body
  try { body = JSON.parse(bytes.toString('utf8')) }
  catch { throw new RequestError(400, 'Invalid JSON.') }
  requireValue(object(body), 'Expected a JSON object.')
  return body
}
function allowedOrigins(extra) {
  const origins = new Set(defaultOrigins)
  for (const entry of extra.split(',').map(s => s.trim()).filter(Boolean)) {
    const url = new URL(entry)
    if (!['http:', 'https:'].includes(url.protocol) || entry !== url.origin || entry.includes('*')) {
      throw new Error('MATTIE_BRIDGE_ORIGINS accepts exact HTTP(S) origins without paths or wildcards.')
    }
    origins.add(entry)
  }
  return origins
}
const patrolReportSources = new Set(['daily-briefing', 'web_patrol', 'email_digest', 'github_sync', 'file_archive'])

function emptySlot(slotIndex, id = 'slot-' + slotIndex) {
  return { slotIndex, id, name: 'Slot ' + (slotIndex + 1), provider: 'Local',
    status: 'IDLE', taskLabel: 'Standby', progress: 0, lastLog: 'Ready for a task.' }
}

export async function startBridge({
  port = Number(process.env.MATTIE_BRIDGE_PORT ?? 4190), origins = process.env.MATTIE_BRIDGE_ORIGINS ?? '',
  idleReleaseMs = Number(process.env.MATTIE_IDLE_RELEASE_MS ?? 90_000),
  dataDir = defaultDataDir(), runner, initializeWorkbench = false, commsOptions = {}, autopilotOptions = {}, ddlCheckIntervalMs, onJarvisToast,
  voiceOptions = {}, environmentOptions = {}, planningOptions = {}, wechatOptions = {}, connectOptions = {}, governanceWorkspaces,
  desktopInput, projectionCapabilities, remoteClock,
} = {}) {
  const capabilities = takeCapabilities(projectionCapabilities)
  const decisions = capabilities.includes(DECIDE)
  const projectionKey = takeProjectionKey()
  requireValue(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid bridge port.')
  requireValue(Number.isInteger(idleReleaseMs) && idleReleaseMs >= 1 && idleReleaseMs <= 2_147_483_647,
    'MATTIE_IDLE_RELEASE_MS must be a positive timer interval in milliseconds.')
  const trusted = allowedOrigins(origins)
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const attentionDir = await realpath(dataDir)
  const attentionLock = await writerLock(attentionDir, 'attention')
  const [intentStore, ledger, attentionVault, attentionStore] = await Promise.all([
    openIntentStore(attentionDir), openAttentionLedger(attentionDir), createSecretVault(dataDir), openAttentionContractStore(attentionDir),
  ]).catch(error => { attentionLock.close(); throw error })
  const causalStore = await openCausalStore(attentionDir, { getContract: key => intentStore.get(key),
    appendEvent: event => appendIntakeLedger(event) })
    .catch(error => { attentionLock.close(); throw error })
  const leases = new SlotManager(idleReleaseMs)
  const intakeWork = serialPlanningWork()
  const intentChanges = serialPlanningWork()
  const slots = Array.from({ length: 4 }, (_, i) => emptySlot(i))
  const logs = []
  const paused = new Set()
  const pending = new Map()
  const settling = new Map()
  const rollbackRequests = new Map()
  const causalRollbacks = new Set()
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: maxWorkflowBytes })
  const intake = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: maxBodyBytes })
  const subscribers = new Map()
  const commsSubscribers = new Map()
  const commsLeases = new Map()
  const focusSubscribers = new Set()
  const attentionSubscribers = new Set()
  const wechatSubscribers = new Set()
  const knowledge = createKnowledgeIndex({ dataDir })
  let bench, opening, broadcastTimer
  const attentionRedact = value => bench ? bench.redactValue(value) : attentionVault.redactValue(value)
  let openingComms, openingWechat, relay, previousFocus, connectPingTimer, openingProof
  const dogfood = () => openingProof ??= openDogfoodStore(attentionDir)
  const useProof = (event, value) => {
    if (closing) return
    void dogfood().then(store => store.record(event, value)).catch(() => {})
  }
  const proofMetrics = { shield_deferred: 'shielded', decision_adjusted: 'adjusted', decision_approved: 'approved',
    decision_aborted: 'aborted', contract_amended: 'contract_amended', causal_invalidated: 'causal_invalidated',
    context_drifted: 'causal_invalidated', causal_rescoped: 'causal_rescoped', causal_rolled_back: 'causal_rolled_back' }
  const syntheticProducers = new Set(['mattie-connect', 'connect', 'mock'])
  let relayCanOfferApprovals = false
  const explicitlyAway = contract => contract.posture === 'away' || contract.previousPostureBeforeFocus === 'away'
  const weather=createWeatherService(environmentOptions)
  const voice=createVoiceService({...voiceOptions,now:voiceOptions.now??autopilotOptions.now??Date.now,
    getSettings:async()=>(await workbench()).phase7Settings(),
    getSecret:async key=>(await workbench()).getSecret(key),
    getProfile:async()=>(await workbench()).readProfile(),
    command:async input=>(await comms()).voiceCommand(input),
    emitCue:frame=>broadcastWorkbench(frame),
    sanitize:value=>bench?bench.redactValue(value):value,
  })
  function comms(){
    if(!openingComms)openingComms=import('../daemon/comms/chatOrchestrator.mjs').then(({openComms})=>openComms({
      runner,...commsOptions,dataDir,emit:broadcastComms,withSlot,
      getSettings:async()=>(await workbench()).commsSettings(),
      promoteTodo:async origin=>(await workbench()).promoteCommsTodo(origin),
      buildMemoryContext:async options=>(await workbench()).buildMemoryContext(options),
      searchKnowledge:knowledge.searchKnowledge,
      getVoiceContext:async()=>{
        const wb=await workbench()
        const active=slots.filter(slot=>!terminal(slot.status)).map(({name,status})=>({name,status}))
        return {...wb.voiceContext(),slots:wb.redactValue(active)}
      },
      askVoiceApproval:requestVoiceGate,
      redactValue:attentionRedact,
      getSecret:key=>bench?bench.getSecret(key):attentionVault.getSecret(key),
      instaboxRunner:{runAgent:async options=>(await workbench()).instaboxRunner.runAgent(options)},
    })).then(instance=>{
      if (!closing && projection) projection.observe(instance.summary())
      return instance
    }).catch(error=>{
      if (!closing) projection?.observe(null)
      openingComms=undefined
      throw error
    })
    return openingComms
  }
  function broadcastComms(type,payload){
    if(closing)return
    if(type==='comms_summary')projection?.observe(payload)
    if(!commsSubscribers.size)return
    const frame=JSON.stringify({type,...payload})
    for(const [socket,countsOnly] of commsSubscribers){
      if(!countsOnly || type==='comms_summary')send(socket,frame)
    }
  }
  async function subscribeComms(socket,countsOnly){
    const instance=await comms()
    if(closing || socket.readyState!==WebSocket.OPEN)return
    commsSubscribers.set(socket,countsOnly)
    const [, {totalUnread,activeRoomRuns}]=await instance.route('GET','/api/comms/state',{})
    send(socket,JSON.stringify({type:'comms_summary',totalUnread,activeRoomRuns}))
  }
  function broadcastWorkbench(frame) {
    if(closing)return
    const payload=JSON.stringify(frame)
    for(const socket of subscribers.keys())send(socket,payload)
  }
  function broadcastWechat(frame) {
    if (closing || !wechatSubscribers.size) return
    const payload = JSON.stringify(frame)
    for (const socket of wechatSubscribers) send(socket, payload)
  }
  function wechat() {
    requireValue(!closing, 'Bridge is closing.', 503)
    if (!openingWechat) openingWechat = import('../daemon/wechat/clawbotService.mjs').then(({createClawbotService}) =>
      createClawbotService({
        ...wechatOptions, dataDir,
        onStatus: frame => {
          broadcastWechat({ ...frame, type: 'wechat_status' })
          const wasAvailable = relayCanOfferApprovals
          relayCanOfferApprovals = !closing && frame.enabled && frame.status === 'connected' &&
            frame.tokenFreshness === 'active' && frame.pushApprovals
          if (relayCanOfferApprovals && !wasAvailable) for (const gate of pending.values()) gate.considerNotice(true)
        },
        onExpiry: payload => {
          if (shieldsAttention(undefined, attentionStore.get())) return
          broadcastWechat({ type: 'jarvis_alert', payload })
          if (!closing && onJarvisToast) void Promise.resolve().then(() => onJarvisToast(payload)).catch(() => {})
        },
        getStatusSummary: async command => {
          const wb = await workbench()
          return wechatDeskSummary(command, await wb.dayPlanner.getToday(), {
            ...wb.voiceContext(), slots: wb.redactValue(slots.filter(slot => !terminal(slot.status))),
          })
        },
        getFocusStore: async () => (await workbench()).focusStore,
        replyLead: async input => (await comms()).answerWechat(input),
        recordTurn: async input => (await comms()).recordWechatTurn(input),
        isQuiet: async () => (await workbench()).quietHoursAt(),
        requestApproval: requestWechatGate,
        sanitize: value => bench ? bench.redactValue(value) : value,
      })).then(async service => {
      relay = service
      if (!closing) await service.start()
      return service
    }).catch(() => {
      const failed = relay
      relay = undefined
      relayCanOfferApprovals = false
      openingWechat = undefined
      if (failed) void failed.close().catch(() => {})
      throw new RequestError(503, 'WeChat ClawBot could not start. Check the local data and Vault.')
    })
    return openingWechat
  }
  function notifyWechat(category, text) {
    if (!openingWechat || closing) return
    void openingWechat.then(service => closing ? undefined : service.notify(category, text)).catch(() => {})
  }
  function broadcastAttentionContract({ contract, changed }) {
    if (!changed || closing) return
    projection?.changed()
    sendAttention({ type: 'attention_contract', contract })
    for (const gate of pending.values()) gate.considerNotice()
  }

  async function broadcastFocus(state) {
    if (closing) return
    const before = previousFocus
    previousFocus = state
    const frame = JSON.stringify({ type: 'focus_state', state })
    for (const socket of focusSubscribers) send(socket, frame)
    if (before?.phase === state.phase) return
    try { broadcastAttentionContract(await attentionStore.applyFocus(before, state)) }
    catch { console.warn('Mattie could not save the Focus posture.') }
  }
  async function emitVoiceCue(category,text,urgent=false) {
    if(closing||!subscribers.size)return
    const contract = attentionStore.get()
    if (contract.posture === 'away' || (!urgent && shieldsAttention(undefined, contract))) return
    await voice.cue(category,text,urgent).catch(()=>{})
  }
  function notify() {
    if (closing || broadcastTimer || !subscribers.size) return
    broadcastTimer=setTimeout(()=>{
      broadcastTimer=undefined
      const frames=new Map()
      for(const [socket,countsOnly] of subscribers){
        if(!frames.has(countsOnly)) frames.set(countsOnly,JSON.stringify(bench.summary(countsOnly)))
        send(socket,frames.get(countsOnly))
      }
    },40)
  }
  function workbench(){
    if(!opening)opening=import('../daemon/workbench.mjs').then(({openWorkbench})=>openWorkbench({
      dataDir,runner,reportSlot:async body=>event(body),askGate:internalGate,onChange:notify,
      autopilotOptions:{...autopilotOptions,...(ddlCheckIntervalMs===undefined?{}:{ddlCheckIntervalMs})},
      planningOptions, searchKnowledge:knowledge.searchKnowledge,
      onFocusChange:broadcastFocus, onCompletedRounds: elapsedMs => {
        if (attentionStore.get().posture === 'deep_work') useProof('deep_work_ms', elapsedMs)
        else useProof('activity')
      },
      getCommsHighlights:async range=>(await comms()).getHighlights(range),
      postLeadReport:async entry=>(await comms()).postLeadReport(entry),
      onReport: entry => {
        if (patrolReportSources.has(entry.source)) {
          const summary = entry.body.slice(0, 512) || entry.title
          const id = 'patrol:' + entry.reportId
          const contract = attentionStore.get()
          if (shieldsAttention(undefined, contract)) recordLedger({
            type: 'shield_deferred', id, projectId: id, projectLabel: entry.title, provider: 'Mattie',
            timestamp: Date.now(), status: 'completed', summary, whileAway: explicitlyAway(contract),
          })
          broadcastWorkbench({ type: 'attention_patrol', id: entry.reportId, projectLabel: entry.title, summary })
        }
        const report = wechatReport(entry)
        if (report) notifyWechat(report.category, report.text)
      },
      onWeeklyReview: text => notifyWechat('weekly_review', text),
      emitVoiceCue,
      emitAlert:async payload=>{
        if(closing)return
        const contract = attentionStore.get()
        if (contract.posture === 'away' || (!payload.urgent && shieldsAttention(undefined, contract))) return
        broadcastWorkbench({type:'jarvis_alert',payload})
        if(onJarvisToast) void Promise.resolve().then(()=>onJarvisToast(payload)).catch(()=>{})
        if (payload.kind === 'time_block_nudge') {
          const { voice: config } = (await workbench()).phase7Settings()
          if (config.enabled && config.ttsMode !== 'off') {
            broadcastWorkbench({ type: 'jarvis_voice_cue', category: 'nudge', text: payload.text, urgent: false })
          }
        } else {
          await emitVoiceCue('ddl',payload.title+' is due within '+(payload.urgent?'three':'twenty-four')+' hours.',payload.urgent)
        }
      },
    })).then(async instance => {
      bench = instance
      await instance.focusStore.tick()
      if (!previousFocus) await broadcastFocus(instance.focusStore.getState())
      return instance
    }).catch(e=>{opening=undefined;throw e})
    return opening
  }
  let closing = false
  let expiryTimer
  let lastMetadata = JSON.stringify({ type: 'leases', ...leases.metadata() })

  function send(socket, frame) {
    if (socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > 512 * 1024) { socket.terminate(); return }
    socket.send(frame, error => { if (error) socket.terminate() })
  }
  const sessionKey = lease => 'bridge:' + lease.state.id
  const allLeases = () => [...leases.assigned.filter(Boolean), ...leases.queued.values()]
  const projection = projectionKey && createVeyraDesk({
    key: projectionKey, allLeases, paused, configuredPosture: () => {
      const contract = attentionStore.get()
      return contract.previousPostureBeforeFocus ?? contract.posture
    },
    send, desktopInput, onAuthorized: sendLogicalSessions, capabilities, finish, remoteClock,
    sensitive: value => attentionRedact(value) !== value || attentionVault.containsSecret(value),
    inspect(lease) {
      const wait = pending.get(lease)
      return { wait, blockedReason: classifyGate(lease,wait,{ decide: decisions, now: Date.now(), closing,
        assigned: leases.assigned, managed: commsLeases.has(lease.identity) }) }
    },
    async updatePosture(posture, current) {
      const result = await attentionStore.update({posture}, current)
      if (!result) return
      broadcastAttentionContract(result)
      return result.contract
    },
  })
  function sendAttention(frame, socket) {
    if (closing || (socket === undefined && !attentionSubscribers.size)) return
    const payload = JSON.stringify(frame)
    for (const recipient of socket ? [socket] : attentionSubscribers) send(recipient, payload)
  }
  function sendLogicalSessions(socket) {
    if (closing || (!socket && !attentionSubscribers.size)) return
    const inventory = allLeases()
    const logicalSessions = inventory.map(lease => ({
      ...emptySlot(lease.index ?? 0, lease.state.id), ...lease.state,
      slotIndex:lease.index ?? 0, assigned:lease.index !== null, paused:paused.has(lease.state.id),
    }))
    const ordinary = JSON.stringify({ type:'attention_sessions', logicalSessions })
    for (const client of socket ? [socket] : attentionSubscribers) {
      if (!projection?.isMain(client)) send(client, ordinary)
      else sendAttention({ type:'attention_sessions', logicalSessions: logicalSessions.map((value, i) =>
        ({ ...value, projectionRef: projection.sessionRef(inventory[i]) })) }, client)
    }
  }
  async function appendLedger(input) {
    const { event, added } = await ledger.append(attentionRedact(input))
    if (added) {
      sendAttention({ type:'attention_ledger', event })
      if (event.source !== 'mock' && !syntheticProducers.has(event.actor)) {
        if (event.type === 'approval_requested') useProof('decision_evaluated', event.intentStatus)
        else if (Object.hasOwn(proofMetrics, event.type) && event.status !== 'timeout') useProof(proofMetrics[event.type])
        else if (event.type.startsWith('task_')) useProof('activity')
      }
    }
    return event
  }
  function causalFrame() { return { type: 'causal_state', ...causalStore.snapshot() } }
  async function recordCausal(result) {
    const flushed = await causalStore.flushEvents()
    if (result.changed || flushed) sendAttention(causalFrame())
  }
  function ledgerEvent(lease, type, extra = {}) {
    return { type, timestamp:Date.now(), source:'bridge', sessionKey:sessionKey(lease),
      provider:lease.state.provider, projectLabel:lease.state.taskLabel ?? lease.state.name ?? lease.state.id,
      ...(explicitlyAway(attentionStore.get()) && { whileAway:true }), ...extra }
  }
  function recordLedger(input) {
    void appendLedger(input).catch(() => console.warn('Mattie could not record a local attention event.'))
  }
  function publish(slot, message, released = false) {
    if (released || slots[slot.slotIndex].id !== slot.id) {
      paused.delete(slots[slot.slotIndex].id)
      for (let i = logs.length - 1; i >= 0; i--) {
        if (logs[i].slotIndex === slot.slotIndex) logs.splice(i, 1)
      }
    }
    slots[slot.slotIndex] = slot
    let entry
    if (message) {
      slot.lastLog = message
      entry = { id: randomUUID(), slotIndex: slot.slotIndex, time: Date.now(), message }
      logs.push(entry)
      if (logs.length > 120) logs.shift()
    }
    const frame = JSON.stringify({ type: 'slot', slot, paused: paused.has(slot.id), entry })
    for (const socket of wss.clients) send(socket, frame)
  }

  function snapshot() {
    return JSON.stringify({ type: 'snapshot', slots, logs, pausedSlotIds: [...paused], ...leases.metadata() })
  }

  function show(lease) {
    const index = lease.index
    const approval = lease.state.pendingApproval
    if (approval?.decisionCard && approval.decisionCard.slotIndex !== index) {
      approval.decisionCard = { ...approval.decisionCard, slotIndex:index }
    }
    publish({ ...emptySlot(index), ...lease.state, slotIndex: index }, lease.message)
    lease.message = undefined
  }

  function sync() {
    if (closing) return
    clearTimeout(expiryTimer)
    let resetAnonymousSlot = false
    for (const index of leases.expire(Date.now())) {
      const empty = emptySlot(index)
      // An index-only legacy hook shares its display ID with the empty slot.
      // Replay the cleared history to clients that normally detect new owners by ID.
      if (slots[index].id === empty.id) resetAnonymousSlot = true
      publish(empty, undefined, true)
    }
    for (const lease of leases.promote()) {
      show(lease)
      commsLeases.get(lease.identity)?.assigned?.()
    }
    if (resetAnonymousSlot) {
      const frame = snapshot()
      for (const socket of wss.clients) send(socket, frame)
    }
    const metadata = JSON.stringify({ type: 'leases', ...leases.metadata() })
    if (metadata !== lastMetadata) {
      lastMetadata = metadata
      for (const socket of wss.clients) send(socket, metadata)
    }
    projection?.changed()
    sendLogicalSessions()
    const deadline = leases.nextExpiry()
    if (Number.isFinite(deadline)) {
      expiryTimer = setTimeout(sync, Math.max(1, deadline - Date.now()))
      expiryTimer.unref()
    }
  }

  function update(lease, patch, message, recordCompletion = true, producer) {
    const completed = recordCompletion && patch.status === 'COMPLETED' && lease.state.status !== 'COMPLETED'
    const running = ['THINKING', 'CODING', 'TOOL_EXEC'].includes(patch.status) && (
      patch.status !== lease.state.status || (patch.progress !== undefined && patch.progress !== lease.state.progress) ||
      (message !== undefined && message !== lease.state.lastLog) ||
      (patch.taskLabel !== undefined && patch.taskLabel !== lease.state.taskLabel)
    )
    if (terminal(lease.state.status) && !terminal(patch.status) && patch.progress === undefined) patch.progress = 0
    Object.assign(lease.state, patch)
    lease.state.intentScope ??= intentStore.get(sessionKey(lease))
    if (message) {
      lease.state.lastLog = message
      lease.message = message
    }
    leases.touch(lease)
    if (terminal(lease.state.status)) paused.delete(lease.state.id)
    if (lease.index !== null) show(lease)
    else if (terminal(lease.state.status)) leases.queued.delete(lease.key)
    const actor = producer ? { actor:producer } : {}
    if (completed) {
      const summary = lease.state.taskLabel ?? message ?? 'Task completed.'
      recordLedger(ledgerEvent(lease, 'task_completed', { ...actor, summary }))
      if (shieldsAttention(undefined, attentionStore.get())) {
        recordLedger(ledgerEvent(lease, 'shield_deferred', { ...actor, summary, status:'completed' }))
      }
    } else if (running && shieldsAttention(undefined, attentionStore.get())) {
      const summary = (message ?? lease.state.taskLabel ?? 'Work is in progress.').slice(0, 512)
      recordLedger(ledgerEvent(lease, 'shield_deferred', { ...actor, summary, status: 'running' }))
    }
    sync()
  }

  function finish(lease, approvalId, decision, message, reason, guidance, actor) {
    const wait = pending.get(lease)
    if (!wait || wait.id !== approvalId) return false
    if (decision === 'approve' && wait.allowProjectionRemote &&
        (!wait.auditReady() || Date.now() >= lease.state.pendingApproval.expiresAt)) return false
    pending.delete(lease)
    projection?.invalidate(lease)
    relay?.invalidateApproval(approvalId)
    clearTimeout(wait.timer)
    wait.detach?.()
    const details = lease.state.pendingApproval
    const card = details.decisionCard
    const type = decision === 'approve' ? 'decision_approved' : guidance ? 'decision_adjusted' : 'decision_aborted'
    const complete = (recordedDecision, notice, why, recordedGuidance) => {
      delete lease.state.pendingApproval
      delete lease.state.diff
      const next = recordedDecision === 'approve' ? { status: wait.deskOnly ? 'COMPLETED' : 'TOOL_EXEC' } : { status: 'IDLE', progress: 0 }
      paused.delete(lease.state.id)
      update(lease, next, notice, !wait.deskOnly)
      wait.settle({ decision:recordedDecision, approvalId, reason:why,
        ...(recordedGuidance ? { guidance:recordedGuidance } : {}) })
    }
    const finished = appendLedger(ledgerEvent(lease, type, {
      approvalId, summary:card.headline, projectLabel:card.projectLabel, status:decision,
      intentStatus:card.intentStatus, contractVersion:card.contractVersion, actor:actor ?? reason ?? 'desk',
      ...(guidance ? { guidance, dispatchedToThread:false } : {}),
    })).then(() => {
      complete(decision, message, reason, guidance)
      return { approvalId, source:'bridge', status:guidance ? 'returned_to_requester' : decision,
        ...(guidance ? { guidance, dispatchedToThread:false } : {}) }
    }, () => {
      complete('abort', 'Approval aborted because the attention ledger is unavailable.', 'attention-ledger-unavailable')
      return { error:'The attention ledger could not save this decision.' }
    }).finally(() => settling.delete(lease))
    settling.set(lease, finished)
    return finished
  }
  function readSession(body) {
    return { slotIndex: body.slotIndex, id: stringField(body, 'id', 128),
      sessionId: stringField(body, 'sessionId', 128), provider: stringField(body, 'provider', 128) }
  }
  function readDetails(body) {
    const patch = {}
    const name = stringField(body, 'name', 128)
    if (name !== undefined) patch.name = name
    if (body.diff !== undefined) patch.diff = readDiff(body.diff)
    return patch
  }
  function event(body) {
    const session = readSession(body)
    const patch = readDetails(body)
    requireValue(statuses.has(body.status), 'Provide a valid status. Use the approval endpoint for NEEDS_APPROVAL.')
    patch.status = body.status
    const task = stringField(body, 'taskLabel', 512)
    if (task) patch.taskLabel = task
    if (body.progress !== undefined) {
      requireValue(Number.isFinite(body.progress) && body.progress >= 0 && body.progress <= 1, 'progress must be 0–1.')
      patch.progress = body.progress
    }
    const message = stringField(body, 'log', 4096)
    if (patch.status !== 'CODING') patch.diff = undefined
    const managed = commsLease(session)
    if(managed){
      const {lease}=managed
      if(!managed.signal.aborted && lease.state.status!=='NEEDS_APPROVAL' && !terminal(patch.status)){
        update(lease,patch,message)
      }
      return [200,{ok:true,slotIndex:lease.index}]
    }
    const lease = leases.claim(session, patch.status)
    if (!lease) {
      return [200, { ok: true, queued: false, slotIndex: null }]
    }
    update(lease, patch, message)
    useProof('activity')
    if (lease.index !== null) return [200, { ok: true, slotIndex: lease.index }]
    else {
      const queued = leases.queued.has(lease.key)
      return [queued ? 202 : 200, { ok: true, queued, slotIndex: null }]
    }
  }
  function amendContract(key, patch, options) {
    return intentChanges.run(async () => {
      const previous = intentStore.get(key)
      if (previous) await recordCausal(await causalStore.amendContract(previous))
      else requireValue(patch.summary, 'Expected a summary for a new intent contract.')
      const { contract, changed } = await intentStore.amend(key, patch, options)
      if (!changed) return { contract, reevaluated:[] }
      const reevaluated = []
      for (const lease of allLeases()) {
        if (sessionKey(lease) !== key) continue
        lease.state.intentScope = contract
        const wait = pending.get(lease)
        if (wait) {
          projection?.invalidate(lease,'stale_revision')
          wait.evalRevision++
          const details = lease.state.pendingApproval
          details.decisionCard = wait.evaluate(contract, contract.version > 1 ? details.decisionCard.contractVersion : undefined)
          reevaluated.push(details.decisionCard)
          wait.reevaluated(details)
          wait.considerNotice(true)
        }
        update(lease, {})
      }
      sendAttention({ type:'attention_contract', contract })
      const causal = await causalStore.amendContract(contract)
      try {
        await appendLedger({ type:'contract_amended', timestamp:contract.updatedAt, sessionKey:key,
          ...(key.startsWith('bridge:') ? { source:'bridge' } : key.startsWith('t3:') ? { source:'t3' } : {}),
          summary:contract.summary, contractVersion:contract.version })
      } finally {
        await recordCausal(causal)
      }
      return { contract, reevaluated }
    })
  }

  async function updateIntentScope(method, body) {
    requireValue(method === 'PUT', 'Unknown Attention endpoint.', 404)
    requireValue(object(body), 'Expected a slot and intent scope.')
    const slotId = stringField(body, 'slotId', 128, true)
    const slot = slots.find(slot => slot.id === slotId)
    const lease = slot && leases.assigned[slot.slotIndex]
    requireValue(lease && lease.state.id === slotId, 'This session is no longer active.', 409)
    const intentScope = readIntentScope(attentionRedact(body.intentScope), true)
    const { contract } = await amendContract(sessionKey(lease), intentScope)
    return { intentScope:contract }
  }

  async function routeAttention(method, url, body) {
    const { pathname, searchParams } = new URL(url, 'http://' + host)
    if (pathname === attentionContractPath && method === 'GET') {
      await attentionStore.settle()
      return { contract: attentionStore.get() }
    }
    if (pathname === attentionContractPath && method === 'PUT') {
      const patch = attentionRedact(readAttentionContractPatch(body))
      const result = await attentionStore.update(patch)
      broadcastAttentionContract(result)
      return { contract: result.contract }
    }
    if (pathname === attentionScopePath) return updateIntentScope(method, body)
    if (pathname === attentionContractsPath && method === 'GET') return { contracts:intentStore.list() }
    if (pathname.startsWith(attentionContractsPath + '/') && method === 'PUT') {
      const key = decodeURIComponent(pathname.slice(attentionContractsPath.length + 1))
      requireValue(key.trim() && key.length <= 300 && !/[\x00-\x1f\x7f]/.test(key), 'Invalid contract session key.')
      return amendContract(key, readIntentScope(attentionRedact(body)))
    }
    if (pathname === attentionLedgerPath && method === 'GET') {
      await ledger.settle()
      return ledger.query({ since:queryInteger(searchParams, 'since', 0),
        cursor:queryInteger(searchParams, 'cursor', 0), limit:queryInteger(searchParams, 'limit', 1, attentionLedgerCapacity) })
    }
    if (pathname === attentionLedgerPath && method === 'POST') return { event:await appendLedger(readLedgerEvent(body)) }
    throw new RequestError(404, 'Unknown Attention endpoint.')
  }

  function approval(body, settle, onDisconnect, {onPending,localOnly=false,deskOnly=false,allowRemote=true,persistApproval,
    causalStepId, decisionOverride, allowProjectionRemote=false, callbackOpen, actions=[]}={}) {
    const session = readSession(body)
    const patch = readDetails(body)
    const command = stringField(body, 'command', 2048, true)
    const summary = stringField(body, 'summary', 2048, true)
    const paths = readPaths(body, 'paths', 32, 240)
    const action = body.action
    requireValue(action === undefined || decisionActions.has(action), 'Invalid decision action.')
    const rationale = stringField(body, 'rationale', 500)
    const schemaTableCount = body.schemaTableCount
    requireValue(schemaTableCount === undefined || Number.isInteger(schemaTableCount) && schemaTableCount > 0 && schemaTableCount <= 500,
      'Invalid schema table count.')
    const project = stringField(body, 'projectLabel', 128)
    const timeoutMs = body.timeoutMs === undefined ? 120_000 : body.timeoutMs
    requireValue(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= maxApprovalMs,
      'timeoutMs must be between 1 and 600000.')
    const managed = commsLease(session)
    if(managed)requireValue(!managed.signal.aborted && managed.lease.index!==null,'This Comms turn is inactive.',409)
    const lease = managed?.lease ?? leases.claim(session)
    const notifyNative = managed && !onPending ? managed : null
    requireValue(!pending.has(lease),'This session is waiting for approval.',409)
    const id = randomUUID()
    const projectLabel = project ?? patch.name ?? lease.state.name ?? session.provider
    const timestamp = Date.now()
    const expiresAt = timestamp + timeoutMs
    const evaluate = (scope, reevaluatedFromVersion) => ({
      ...evaluateDecisionCard({ id, command, summary, paths, action, rationale, schemaTableCount, diff:patch.diff },
        scope, { slotIndex:lease.index ?? 0, provider:session.provider ?? lease.state.provider, source:'bridge', projectLabel,
          timestamp, expiresAt, reevaluatedFromVersion }),
      ...decisionOverride,
    })
    const intentScope = intentStore.get(sessionKey(lease))
    const details = { id, command, summary, requestedAt:timestamp, expiresAt, ...(paths ? { paths } : {}),
      ...(action ? { action } : {}), ...(rationale ? { rationale } : {}), ...(schemaTableCount ? { schemaTableCount } : {}),
      ...(patch.diff ? { diff:patch.diff } : {}), decisionCard:evaluate(intentScope), ...(deskOnly ? { deskOnly:true } : {}),
      ...(causalStepId ? { causalStepId, gate:TIER_1_ORANGE_KEY_GATE } : {}) }
    let offerVersion = 0
    let noticeTimer
    let remoteOffered = false
    let voiceCued = false
    let deferred = false
    const persist = persistApproval ?? (allowProjectionRemote ? appendIntakeLedger : null)
    let auditReady = !persist
    const offerRemote = () => {
      if (!allowRemote || !openingWechat) return
      remoteOffered = true
      const version = ++offerVersion
      relay?.invalidateApproval(id)
      const isPending = () => !closing && pending.get(lease)?.id === id && version === offerVersion
      void openingWechat.then(async service => {
        if (!isPending()) return
        const offered = await service.offerApproval({
          approvalId:id, decisionCard:details.decisionCard,
          expiresAt:(wechatOptions.now ?? Date.now)() + Math.max(0, expiresAt - Date.now()), isPending,
          resolve:decision => isPending() && ['approve','abort'].includes(decision) &&
            Boolean(finish(lease, id, decision, decision === 'approve' ? 'Approved from WeChat.' : 'Aborted from WeChat.', 'wechat')),
        })
        if (!offered && isPending()) remoteOffered = false
      }).catch(() => { if (isPending()) remoteOffered = false })
    }
    const considerNotice = (refreshRemote = false) => {
      clearTimeout(noticeTimer)
      if (refreshRemote && remoteOffered) {
        offerVersion++
        relay?.invalidateApproval(id)
        remoteOffered = false
      }
      const now = Date.now()
      if (!auditReady || closing || now >= expiresAt || pending.get(lease)?.id !== id) return
      const card = details.decisionCard
      const contract = attentionStore.get()
      if (!shouldBreakThroughShield(card, undefined, now, contract)) {
        if (!deferred && !remoteOffered && !voiceCued) {
          deferred = true
          recordLedger(ledgerEvent(lease, 'shield_deferred', { id:'bridge:shield_deferred:' + id, approvalId:id,
            projectLabel:card.projectLabel, summary:card.headline, status:'needs_decision',
            intentStatus:card.intentStatus, contractVersion:card.contractVersion }))
        }
        if (contract.posture === 'away') {
          if (!remoteOffered) offerRemote()
          return
        }
        const breakthroughAt = Math.min(expiresAt - 60_000, timestamp + 300_000)
        noticeTimer = setTimeout(considerNotice, Math.max(1, breakthroughAt - now))
        noticeTimer.unref()
        return
      }
      if (!deskOnly && !voiceCued && subscribers.size) {
        voiceCued = true
        void emitVoiceCue('approval','A desk request needs Orange Key approval.',true)
      }
      if (!remoteOffered) offerRemote()
    }
    const timer = setTimeout(() => finish(lease, id, 'timeout', 'Approval timed out.'), timeoutMs)
    const cancel = () => finish(lease, id, 'abort', 'Approval request withdrawn.')
    const detach=onDisconnect(cancel)
    const abort=()=>cancel()
    notifyNative?.signal.addEventListener('abort',abort,{once:true})
    const reevaluated = card => {
      onPending?.(card)
      notifyNative?.watcher?.({ ...card, status:'pending' })
    }
    pending.set(lease, { id, timer, localOnly, deskOnly, causalStepId, auditReady:() => auditReady,
      evalRevision:0, allowRemote, allowProjectionRemote, callbackOpen, actions:Object.freeze(actions),
      evaluate, considerNotice, reevaluated, detach:()=>{
      clearTimeout(noticeTimer)
      detach?.()
      notifyNative?.signal.removeEventListener('abort',abort)
    }, settle:value=>{
      settle(value)
      notifyNative?.watcher?.({...details,...(value.guidance ? { guidance:value.guidance } : {}),
        status:value.decision==='approve'?'approved':value.decision==='abort'?'aborted':'timeout'})
    } })
    const audit = ledgerEvent(lease, 'approval_requested', { approvalId:id, summary:details.decisionCard.headline,
      timestamp, projectLabel:details.decisionCard.projectLabel, intentStatus:details.decisionCard.intentStatus,
      contractVersion:details.decisionCard.contractVersion })
    if (persist) {
      void persist(audit).then(() => {
        if (pending.get(lease)?.id !== id) return
        auditReady = true
        projection?.flush()
        considerNotice()
      }, () => finish(lease, id, 'abort', 'Approval could not be recorded.', 'attention-ledger-unavailable'))
    } else recordLedger(audit)
    update(lease, { ...patch, status: 'NEEDS_APPROVAL', pendingApproval: details, ...(intentScope ? { intentScope } : {}) }, summary)
    reevaluated(details)
    considerNotice()
    return details
  }

  function appendIntakeLedger(audit) {
    return appendLedger(audit).catch(() => { throw new RequestError(503, 'The attention ledger could not save this event.') })
  }

  function universalEvent(input) {
    const event = readIntakeEvent(attentionRedact(readIntakeEvent(input)))
    requireValue(event.source !== 'veyra-mobile','Reserved decision actor.',403)
    return intakeWork.run(async () => {
      requireValue(!closing, 'Bridge is closing.', 503)
      const identity = intakeSessionId(event)
      const session = { sessionId: identity, provider: event.provider }
      if (event.type === 'context_updated') {
        const result = await causalStore.recordContext({ ...event, updatedBySession: 'bridge:' + identity })
        await recordCausal(result)
        if (result.changed && !syntheticProducers.has(event.source)) useProof('activity')
        return [200, { ok: true, context: result.context }]
      }
      const lifecycle = intakeLifecycle[event.type]
      let lease = leases.claim(session, lifecycle?.status)
      while (lease && event.intentScope && !intentStore.get(sessionKey(lease))) {
        await amendContract(sessionKey(lease), event.intentScope, { initializeOnly: true })
        requireValue(!closing, 'Bridge is closing.', 503)
        // A legacy hook can fill an idle slot while the intent contract is being saved.
        lease = leases.claim(session, lifecycle?.status)
      }
      const key = lease ? sessionKey(lease) : 'bridge:' + identity
      const labels = { summary: event.summary, projectLabel: event.project, provider: event.provider,
        status: event.type, actor: event.source }
      let saved
      let decision
      if (lifecycle) {
        if (event.type === 'completed') {
          const workspaceKey = event.workspaceKey ?? 'default'
          const root = event.baseCommit && await causalWorkspace(workspaceKey)
          const { baseCommit, completedHead } = await captureCausalRollbackCommits(event.baseCommit, { cwd:root })
          const result = await causalStore.recordCompleted({ ...event, workspaceKey, sessionKey: key,
            baseCommit, completedHead,
            touchedPaths: event.touchedPaths ?? event.paths?.filter(isCausalRelativePath) ?? [],
            preconditionPaths: event.preconditionPaths ?? [], ...(root && { workspaceBinding: workspaceFingerprint(root) }),
          })
          await recordCausal(result)
          requireValue(!closing, 'Bridge is closing.', 503)
          lease = leases.claim(session, lifecycle.status)
        }
        const audit = lease ? ledgerEvent(lease, lifecycle.audit, labels) : {
          type: lifecycle.audit, source: 'bridge', sessionKey: key, timestamp: Date.now(),
          ...(explicitlyAway(attentionStore.get()) && { whileAway:true }), ...labels,
        }
        if (lease) {
          const completed = lifecycle.status === 'COMPLETED' && lease.state.status !== 'COMPLETED'
          const message = event.type === 'failed' ? 'Failed · ' + event.summary : event.summary
          update(lease, { name: event.project, taskLabel: event.project, status: lifecycle.status,
            ...(terminal(lifecycle.status) && { progress: lifecycle.status === 'COMPLETED' ? 1 : 0, diff: undefined }),
          }, message, false, event.source)
          if (completed && shieldsAttention(undefined, attentionStore.get())) {
            recordLedger(ledgerEvent(lease, 'shield_deferred', { actor:event.source, summary: event.summary, status: 'completed' }))
          }
        }
        saved = appendIntakeLedger(audit)
      } else {
        decision = approval({ ...session, name: event.project, projectLabel: event.project, summary: event.summary,
          command: event.command, paths: event.paths }, () => {}, () => {}, {
          persistApproval: audit => saved = appendIntakeLedger({ ...audit, actor: event.source, status: event.type }),
        })
      }
      const recorded = await saved
      const queued = lease?.index === null && leases.queued.get(lease.key) === lease
      const status = decision || queued ? 202 : 200
      return [status, { ok:true, eventId:recorded.id, sessionId:event.sessionId, slotId:lease?.state.id ?? null,
        slotIndex:lease?.index ?? null, queued:Boolean(queued),
        ...(decision && { approvalId:decision.id, decisionCard:decision.decisionCard }),
      }]
    })
  }

  async function causalWorkspace(workspaceKey) {
    let registered = governanceWorkspaces
    if (!registered && process.env.MATTIE_GOVERNANCE_WORKSPACES) {
      try { registered = JSON.parse(process.env.MATTIE_GOVERNANCE_WORKSPACES) }
      catch { return }
    }
    const root = registered && Object.hasOwn(registered, workspaceKey) ? registered[workspaceKey] :
      workspaceKey === 'default' ? (await workbench()).governanceWorkspaceRoot?.() : undefined
    if (typeof root !== 'string' || !isAbsolute(root)) return
    try { return await realpath(root) } catch { return }
  }

  function workspaceFingerprint(root) {
    return createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex')
  }

  async function requestCausalRollback(stepId) {
    requireValue(!rollbackRequests.has(stepId), 'A rollback for this step is already waiting for approval.', 409)
    const step = causalStore.getStep(stepId)
    requireValue(step, 'This execution step is no longer recorded.', 404)
    requireValue(step.status === 'context_stale' || step.status === 'intent_invalidated', 'Only a stale or invalidated step can be rolled back.', 409)
    const conflicts = {
      dirty_worktree_conflict:'A target path has manual or staged changes.',
      target_changed_since_completion:'A target path has a different Git object or mode from step completion.',
      missing_completion_head:'The Bridge has no trusted completion commit for this step.',
    }
    const marker = {}
    rollbackRequests.set(stepId, marker)
    const release = () => { if (rollbackRequests.get(stepId) === marker) rollbackRequests.delete(stepId) }
    try {
      const root = await causalWorkspace(step.workspaceKey)
      if (!root || step.workspaceBinding !== workspaceFingerprint(root)) {
        release()
        return [409, { error:'Rollback needs the trusted Git workspace recorded at completion.', blockReason:'unregistered_workspace' }]
      }
      const plan = await planCausalRollback(step, { cwd:root })
      if (!plan.canExecute) {
        release()
        return [409, { error:conflicts[plan.blockReason] ?? 'The recorded paths are not safe to restore in this workspace.',
          blockReason:plan.blockReason, filesToRestore:plan.filesToRestore }]
      }
      requireValue(!closing, 'Bridge is closing.', 503)
      const proposalId = 'causal-rollback-' + randomUUID()
      const impact = plan.filesToRestore.join(', ')
      const reason = step.causalReason ?? 'The completed step no longer matches its recorded intent or context.'
      let recorded
      const settle = decision => {
        if (decision.decision !== 'approve' || closing) { release(); return }
        const work = (async () => {
          try {
            const approvedRoot = await causalWorkspace(step.workspaceKey)
            requireValue(approvedRoot && workspaceFingerprint(approvedRoot) === step.workspaceBinding,
              'The configured workspace changed after approval.', 409)
            const approvalToken = authorizeCausalRollback(step, plan, decision)
            await recordCausal(await causalStore.rollback(step, current => executeCausalRollback(current, { cwd:approvedRoot, approvalToken })))
            const control = allLeases().find(lease => lease.identity === proposalId)
            if (control) update(control, {}, 'Targeted causal rollback completed.', false)
          } catch (error) {
            const control = allLeases().find(lease => lease.identity === proposalId)
            if (control) update(control, { status:'IDLE' }, conflicts[error.code] ??
              'Rollback could not complete. Review the causal trail and the current files.', false)
          } finally { release() }
        })()
        causalRollbacks.add(work)
        void work.then(() => causalRollbacks.delete(work), () => causalRollbacks.delete(work))
      }
      const details = approval({ sessionId:proposalId, provider:'Mattie', name:'Causal rollback', projectLabel:'Causal rollback',
        summary:'Review a targeted restore of the recorded files.', command:'Restore recorded files to ' + plan.baseCommit.slice(0, 12),
      }, settle, () => {}, {
        localOnly:true, deskOnly:true, allowRemote:!decisions && impact.length <= 150, causalStepId:stepId,
        persistApproval: audit => recorded = appendIntakeLedger(audit),
        decisionOverride:{ headline:'Roll back invalidated step?', rationale:reason, intentReason:reason,
          impact, evidence:'Recorded base · ' + plan.baseCommit.slice(0, 12), intentStatus:'high_risk',
          recommendedAction:'approve', recommendation:'Use the Orange Key only after checking these exact paths.' },
      })
      await recorded
      const slot = allLeases().find(lease => lease.identity === proposalId)
      requireValue(slot && pending.get(slot)?.id === details.id, 'The rollback approval is no longer active.', 409)
      return [202, { stepId, approvalId:details.id, slotId:slot.state.id, decisionCard:details.decisionCard }]
    } catch (error) {
      release()
      throw error
    }
  }

  async function routeCausal(method, url, body) {
    const { pathname } = new URL(url, 'http://' + host)
    if (method === 'GET' && pathname === '/api/governance/causal') {
      await causalStore.settle()
      return [200, causalStore.snapshot()]
    }
    const match = /^\/api\/governance\/steps\/([^/]+)\/(rescope|rollback-request)$/.exec(pathname)
    requireValue(method === 'POST' && match, 'Unknown Causal Governance endpoint.', 404)
    const stepId = decodeURIComponent(match[1])
    const action = match[2]
    requireValue(/^[a-z\d][\w.:-]{0,127}$/i.test(stepId), 'Invalid execution step identifier.')
    requireValue(body === undefined || object(body), 'Expected a governance settings object.')
    if (action === 'rollback-request') {
      requireValue(!body || !Object.keys(body).length, 'Rollback does not take workspace parameters.')
      return requestCausalRollback(stepId)
    }
    requireValue(body && Object.keys(body).every(key => key === 'note'), 'Expected a re-scope note.')
    const note = stringField(attentionRedact(body), 'note', 500, true)
    requireValue(note.trim(), 'Enter a re-scope note.')
    await recordCausal(await causalStore.rescope(stepId, note))
    return [200, causalStore.snapshot()]
  }

  async function routeConnect(method, path, body) {
    if (method === 'GET' && path === connectDetectPath) {
      const { detectEnvironment } = await import('../daemon/connect/detector.mjs')
      return [200, await detectEnvironment({ ...connectOptions, bridgeHealth:true })]
    }
    if (method !== 'POST' || path !== connectPingPath) throw new RequestError(404, 'Unknown Connect endpoint.')
    requireValue(body === undefined || object(body) && !Object.keys(body).length, 'Connect test does not take parameters.')
    const [status, receipt] = await universalEvent({ source:'mattie-connect', sessionId:'setup-test',
      project:'Connect verification', provider:'Mattie', type:'progress', summary:'Connection test received.' })
    if (!closing) {
      clearTimeout(connectPingTimer)
      connectPingTimer = setTimeout(() => {
        const lease = allLeases().find(item => item.state.id === receipt.slotId)
        if (lease && lease.state.status === 'CODING' && lease.state.lastLog === 'Connection test received.') {
          update(lease, { status:'COMPLETED', progress:1 }, 'Connection test complete.', true, 'mattie-connect')
        }
      }, 1600)
      connectPingTimer.unref()
    }
    return [status, receipt]
  }
  function requestWechatGate({ text, action }) {
    requireValue(!closing, 'Bridge is closing.', 503)
    const expected = classifyVoiceIntent(text)
    requireValue(action === expected && classifyAction(expected) === TIER_1_ORANGE_KEY_GATE &&
      Object.hasOwn(wechatActionLabels, expected), 'This request needs review in Mattie.', 400)
    const id = 'wechat-'+randomUUID()
    const details = approval({
      id, sessionId:id, provider:'Mattie Lead', name:'Mattie Lead · WeChat',
      summary:(bench ? bench.redactValue(text) : text).slice(0,1400), command:wechatActionLabels[expected],
      ...(decisionActions.has(expected) ? { action:expected } : {}), timeoutMs:300_000,
    }, () => {}, () => {}, {localOnly:true,deskOnly:true})
    // The review gate records intent. An executable operation needs the existing
    // typed workflow (target, arguments and independent policy checks).
    return { approvalId:details.id }
  }
  function requestVoiceGate({command,summary}) {
    requireValue(!closing, 'Bridge is closing.', 503)
    const id='voice-'+randomUUID()
    let settle, cancel
    const decision=new Promise(resolve=>settle=resolve)
    const card=approval({id,sessionId:id,provider:'Mattie Lead',name:'Mattie Lead',command,summary},
      value=>settle(value.decision),callback=>{cancel=callback},{localOnly:true,deskOnly:true})
    return {card,decision,cancel}
  }
  function internalGate(body,signal,onPending){
    if(signal?.aborted || closing)return Promise.resolve({ decision:'abort' })
    return new Promise((resolve,reject)=>{
      try { approval(body,resolve,cancel=>{
        signal?.addEventListener('abort',cancel,{once:true})
        return ()=>signal?.removeEventListener('abort',cancel)
      },{onPending,localOnly:true}) }catch(e){reject(e)}
    })
  }
  function commsLease(session){
    const id=session.sessionId
    if(!id?.startsWith('mattie-comms:'))return null
    const managed=commsLeases.get(id)
    requireValue(managed && !managed.signal.aborted,'Comms turn is no longer active.',409)
    return managed
  }
  async function withSlot({room,agent,runId,turn,signal},work){
    signal.throwIfAborted()
    const labels={claude:'Claude Code',codex:'Codex',zcode:'ZCode',dsh:'DeepSeek Harness',antigravity:'Antigravity',lead:'Mattie Lead'}
    const name=labels[agent] ?? agent
    const session={id:'comms-'+runId+'-'+turn,sessionId:'mattie-comms:'+randomUUID(),provider:name,name}
    const controller=new AbortController()
    const execution=AbortSignal.any([signal,controller.signal])
    const lease=leases.claim(session,'THINKING')
    projection?.bind(lease,runId,turn)
    const managed={lease,controller,signal:execution}
    lease.managed=true
    commsLeases.set(session.sessionId,managed)
    let completed=false
    try{
      update(lease,{status:'THINKING',taskLabel:room.name,progress:0},'Waiting for a desk slot.')
      if(lease.index===null)await new Promise((resolve,reject)=>{
        const abort=()=>reject(execution.reason)
        managed.assigned=()=>{
          execution.removeEventListener('abort',abort)
          resolve()
        }
        execution.addEventListener('abort',abort,{once:true})
        if(execution.aborted)abort()
      })
      execution.throwIfAborted()
      const result=await work({
        signal:execution,
        env:{...process.env,MATTIE_COMMS_SESSION_ID:session.sessionId,MATTIE_BRIDGE_URL:'http://'+host+':'+server.address().port},
        watchApprovals(watcher){
          managed.watcher=watcher
          return ()=>{ if(managed.watcher===watcher)managed.watcher=undefined }
        },
        report(status,log){
          if(execution.aborted || lease.state.status==='NEEDS_APPROVAL')return
          // The managed lease remains busy until the turn itself settles.
          if(!terminal(status))update(lease,{status},log)
        },
        askApproval:(details,onPending)=>internalGate({...session,...details},execution,onPending),
      })
      completed=!execution.aborted
      return result
    }finally{
      const wait=pending.get(lease)
      if(wait)await finish(lease,wait.id,'abort','Comms turn ended.')
      else await settling.get(lease)
      commsLeases.delete(session.sessionId)
      lease.managed=false
      update(lease,{status:completed?'COMPLETED':'IDLE',progress:completed?1:0,diff:undefined},
        completed?'Comms turn finished.':execution.aborted?'Comms turn stopped.':'Comms turn ended.')
    }
  }
  async function command(socket, body, isLocal){
    requireValue(object(body), 'Expected a command object.')
    if (body.type === 'ping') { send(socket, '{"type":"pong"}'); return }
    requireValue(['approve', 'abort', 'pause'].includes(body.type), 'Unknown control.')
    const approvalId = stringField(body, 'approvalId', 128)
    const slotId = stringField(body, 'slotId', 128)
    const rawGuidance = body.type === 'abort' ? stringField(body, 'guidance', 500) : undefined
    requireValue(body.actor !== 'veyra-mobile','Reserved decision actor.',403)
    const actor = isLocal && stringField(body, 'actor', 128) || 'desk'
    const guidance = rawGuidance && attentionRedact(rawGuidance).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim()
    if (rawGuidance) requireValue(isLocal && approvalId && slotId && guidance,
      'Adjustment needs local desk control and the current approval.', 403)
    const lease = allLeases().find(lease => approvalId ? pending.get(lease)?.id === approvalId : lease.state.id === slotId)
    requireValue(lease && (!slotId || lease.state.id === slotId), 'Command target is no longer active.')
    const slot = lease.state
    const managed=commsLeases.get(lease?.identity)
    const wait=pending.get(lease)
    if(managed || wait?.localOnly || lease.index === null)requireValue(isLocal,'Local desk control only.',403)
    if(wait?.deskOnly)requireValue(slotId===slot.id,'Use the Orange Key on the desk to resolve this request.',403)
    if (wait?.causalStepId && body.type === 'approve') {
      requireValue(isLocal && actor === 'desk-key' && approvalId === wait.id, 'Use the Orange Key to approve this exact rollback.', 403)
      requireValue(wait.auditReady(), 'The rollback request is still being recorded.', 409)
    }
    if (body.type === 'pause') {
      requireValue(!approvalId && !['IDLE','COMPLETED','NEEDS_APPROVAL'].includes(slot.status), 'No running task to pause.')
      if (paused.has(slot.id)) paused.delete(slot.id)
      else paused.add(slot.id)
      update(lease, {}, paused.has(slot.id) ? 'Pause requested from the desk.' : 'Resume requested from the desk.')
    } else if (slot.pendingApproval || body.type === 'approve') {
      const resolution = approvalId && finish(lease, approvalId, body.type,
        body.type === 'approve' ? 'Approved from the desk.' : guidance ? 'Adjustment sent from the desk.' : 'Aborted from the desk.',
        undefined, guidance, actor)
      requireValue(resolution, 'The current approval ID is required.')
      const receipt = await resolution
      requireValue(!receipt.error, receipt.error, 503)
      return receipt
    } else {
      requireValue(!['IDLE', 'COMPLETED'].includes(slot.status), 'No running task to abort.')
      const recorded = appendLedger(ledgerEvent(lease, 'decision_aborted', { actor, status:'abort', summary:'Aborted from the desk.' }))
      paused.delete(slot.id)
      if(managed)managed.controller.abort()
      else update(lease, { status: 'IDLE', progress: 0, diff: undefined }, 'Aborted from the desk.')
      await recorded
    }
    return { source:'bridge', status:body.type }
  }

  function localHost(req) {
    const port = server.address()?.port
    return ['localhost', host].some(name => req.headers.host === name + ':' + port || (port === 80 && req.headers.host === name))
  }
  const extensionOrigin=origin=>typeof origin==='string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin)
  const trustedRequest=req=>localHost(req)&&(req.headers.origin===undefined||trusted.has(req.headers.origin))
  const workbenchOrigin=origin=>!origin||defaultOrigins.includes(origin)||(trusted.has(origin)&&['localhost',host].includes(new URL(origin).hostname))
  const commsPath=path=>typeof path==='string' && /^\/api\/comms(?:\/|\?|$)/.test(path)
  const commsOrigin=origin=>origin===undefined || (typeof origin==='string' && origin!=='' && workbenchOrigin(origin))
  const connectPath = path => path === connectDetectPath || path === connectPingPath
  const autonomyPath=path=>attentionPath(path)||causalPath(path)||telemetryPath(path)||dailyPath(path)||wechatPath(path)||/^\/api\/(?:secrets|memory|schedules|ops|instabox|voice|environment)(?:\/|\?|$)/.test(path)
  function tokenMatches(value,expected){
    if(typeof value!=='string'||!value)return false
    const a=Buffer.from(value), b=Buffer.from(expected)
    return a.length===b.length && timingSafeEqual(a,b)
  }
  function failure(e){return [e instanceof RequestError?e.status:(e?.status||e?.statusCode||400),{error:e instanceof Error?e.message:'Request failed',
    ...(Array.isArray(e.errors)?{errors:e.errors}:{})}]}
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, async (req, res) => {
    try {
      requireValue(!closing, 'Bridge is closing.', 503)
      requireValue(localHost(req),'Host is not allowed.',403)
      const ext=extensionOrigin(req.headers.origin)
      const path=req.url.split('?')[0]
      if(ext){
        requireValue(['/api/ingest','/health'].includes(path),'Intake access only.',403)
      }else requireValue(trustedRequest(req), 'Origin is not allowed.', 403)
      if(commsPath(path))requireValue(commsOrigin(req.headers.origin),'Local Comms access only.',403)
      if(autonomyPath(path))requireValue(!ext && commsOrigin(req.headers.origin),'Local System access only.',403)
      if(path===intakeEventPath || connectPath(path) || causalPath(path) || telemetryPath(path)){
        requireValue(!ext && req.socket.remoteAddress===host && commsOrigin(req.headers.origin),'Local Intake access only.',403)
      }
      if(req.headers.origin){
        res.setHeader('Access-Control-Allow-Origin',req.headers.origin)
        res.setHeader('Vary','Origin')
      }
      if(req.method==='OPTIONS'){
        res.writeHead(204,{'Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Allow-Methods':ext?'GET, POST':'GET, PATCH, POST, PUT, DELETE'});res.end();return
      }
      if(ext) requireValue(tokenMatches(req.headers.authorization,'Bearer '+(await workbench()).token),'Invalid ingest token.',401)
      if (req.method === 'GET' && req.url === '/health') {
        res.setHeader('X-Mattie-Bridge', '1')
        res.setHeader('X-Mattie-Intake', '1')
        reply(res, 200, { ok: true, connectedClients: wss.clients.size-subscribers.size,
          activeSlots: slots.filter(slot => !terminal(slot.status)).length, ...leases.metadata() })
        return
      }
      if (path === intakeEventPath) {
        requireValue(req.method === 'POST', 'Use POST for universal events.', 405)
        const authorization = req.headers.authorization
        requireValue(authorization?.startsWith('Bearer ') && tokenMatches(authorization, 'Bearer ' + (await workbench()).token),
          'Invalid ingest token.', 401)
        const body = await readBody(req)
        if (!res.destroyed) reply(res, ...await universalEvent(body))
        return
      }
      if (connectPath(path)) {
        const hasBody = req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) > 0
        const body = req.method === 'POST' && hasBody ? await readBody(req) : undefined
        reply(res, ...await routeConnect(req.method, path, body))
        return
      }
      if (causalPath(path) || telemetryPath(path)) {
        const hasBody = req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) > 0
        const body = req.method === 'POST' && hasBody ? await readBody(req) : undefined
        const result = causalPath(path) ? await routeCausal(req.method, req.url, body) : await routeDogfood(req.method, req.url, body, await dogfood())
        reply(res, ...result)
        return
      }
      if(/^\/api\/environment(?:\/|$)/.test(path)){
        if(req.method==='POST' && path==='/api/environment/override') weather.override((await readBody(req)).weather)
        else requireValue(req.method==='GET'&&path==='/api/environment/live','Unknown environment endpoint.',404)
        const {environment}= (await workbench()).phase7Settings()
        reply(res,200,await weather.live(environment));return
      }
      if(/^\/api\/voice(?:\/|$)/.test(path)){
        requireValue(req.method==='POST'&&['/api/voice/transcribe','/api/voice/command','/api/voice/speak'].includes(path),
          'Unknown voice endpoint.',404)
        const controller=new AbortController()
        const {signal}=controller
        res.once('close',()=>controller.abort())
        if(path==='/api/voice/transcribe'){
          const mime=contentType(req)
          if(mime==='application/json'){
            requireValue(voiceOptions.testMode===true,'Send recorded audio.',415)
            const {mockTranscript}=await readBody(req)
            requireValue(typeof mockTranscript==='string','Provide a mock transcript.')
            reply(res,200,await voice.transcribe({mockTranscript,signal}));return
          }
          requireValue(supportsVoiceAudio(mime),'Send WebM or WAV audio.',415)
          reply(res,200,await voice.transcribe({mime,audio:await readBytes(req,maxVoiceAudioBytes),signal}));return
        }
        const body=await readBody(req)
        if(path==='/api/voice/command') {reply(res,200,await voice.command(body));return}
        const {bytes,contentType:type}=await voice.speak({text:body.text,signal})
        if(!res.destroyed){res.writeHead(200,{'Content-Type':type,'Content-Length':bytes.length,'Cache-Control':'no-store'});res.end(bytes)}
        return
      }
      if (attentionPath(path)) {
        reply(res,200,await routeAttention(req.method, req.url, req.method === 'GET' ? {} : await readBody(req)));return
      }
      if(dailyPath(path)){
        const empty=!req.headers['transfer-encoding'] && Number(req.headers['content-length']??0)===0
        const limit=path==='/api/planning/timetable/import-ics'?maxMemoryBytes:maxBodyBytes
        const body=req.method==='GET'||empty?{}:await readBody(req,limit)
        requireValue(!closing,'Bridge is closing.',503)
        reply(res,200,await routeDaily(req.method,req.url,body,{knowledge,workbench}));return
      }
      if (wechatPath(path)) {
        const empty = !req.headers['transfer-encoding'] && Number(req.headers['content-length'] ?? 0) === 0
        const body = req.method === 'GET' || empty ? {} : await readBody(req)
        requireValue(!closing, 'Bridge is closing.', 503)
        reply(res,200,await routeWechat(req.method,req.url,body,wechat));return
      }
      if(commsPath(path)){
        const empty=!req.headers['transfer-encoding'] && Number(req.headers['content-length']??0)===0
        const body=req.method==='GET'||empty?{}:await readBody(req)
        requireValue(!closing,'Bridge is closing.',503)
        const result=await (await comms()).route(req.method,req.url,body)
        reply(res,...(result??[404,{error:'Unknown Comms endpoint.'}]));return
      }
      if(/^\/api\/(ingest(?:-token)?|workbench|workflows|settings|todos|runs|notification-filters|memory|secrets|schedules|ops|instabox)(\/|$)/.test(path)){
        requireValue(ext || workbenchOrigin(req.headers.origin),'Local workbench access only.',403)
        const emptyAction=((/^\/api\/workflows\/.+/.test(path) && (req.method==='DELETE'||/\/(duplicate|reset)$/.test(path))) ||
          /^(?:\/api\/schedules|\/api\/secrets|\/api\/ops|\/api\/instabox)(?:\/|$)/.test(path)) &&
          !req.headers['transfer-encoding'] && Number(req.headers['content-length']??0)===0
        const maximum=/^\/api\/workflows(?:\/|$)/.test(path)?maxWorkflowBytes:
          /^\/api\/memory(?:\/|$)/.test(path)?maxMemoryBytes:maxBodyBytes
        const body=req.method==='GET'||emptyAction?{}:await readBody(req,maximum)
        const result=await (await workbench()).route(req.method,req.url,body)
        reply(res,200,ext?{id:result.item.id,duplicate:result.duplicate}:result);return
      }
      requireValue(req.method === 'POST' && ['/api/event', '/api/approval/request'].includes(req.url), 'Unknown endpoint.', 404)
      const input = await readBody(req)
      requireValue(input?.actor !== 'veyra-mobile','Reserved decision actor.',403)
      const body=attentionRedact(input)
      if (res.destroyed) return
      requireValue(!closing, 'Bridge is closing.', 503)
      if (req.url === '/api/event') reply(res,...event(body))
      else {
        // Only a local, still-open HTTP Hook waiter can receive a projection decision.
        // A normal event, an Intake card or a renderer-supplied policy flag cannot opt in.
        const callback = req.headers['x-mattie-hook-callback']
        const native = ['Claude Code','Codex','Antigravity','ZCode'].includes(body?.provider)
        const dsh = body?.provider === 'DeepSeek Harness'
        const allowProjectionRemote = Boolean(projection && decisions && req.socket.remoteAddress === host &&
          req.headers.origin === undefined && !req.headers['sec-fetch-site'] && (native || dsh) &&
          body.name === body.provider && typeof body.sessionId === 'string' && !body.sessionId.startsWith('mattie-comms:') &&
          body.slotIndex === undefined && (callback === 'decision' || callback === 'adjustment'))
        const actions = native && callback === 'adjustment'
          ? ['approve','abort','abort_with_guidance'] : ['approve','abort']
        approval(body, value=>reply(res,200,value), cancel=>{res.once('close',cancel);return ()=>res.off('close',cancel)},
          {allowRemote:commsOrigin(req.headers.origin), allowProjectionRemote, actions,
            callbackOpen:()=>!res.destroyed && !res.writableEnded})
      }
    } catch (error) {
      req.resume()
      reply(res,...failure(error))
    }
  })
  // Long polls can hold one connection per visible or queued session.
  // Keep headroom for desks and short-lived event/health requests at saturation.
  server.maxConnections = leases.maxQueued + slots.length + 32
  server.on('upgrade', (req, socket, head) => {
    if (projection && req.url === projectionPath && !closing) {
      projection.upgrade(req, socket, head, server.address().port)
      return
    }
    if(localHost(req)&&extensionOrigin(req.headers.origin)&&req.url==='/ws'&&!closing&&intake.clients.size<16){
      intake.handleUpgrade(req,socket,head,client=>intake.emit('connection',client));return
    }
    if (!trustedRequest(req) || req.url !== '/ws' || closing || wss.clients.size >= 16) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, client => wss.emit('connection', client,req.headers.origin))
  })
  intake.on('connection',socket=>{
    let authorized=false
    const deadline=setTimeout(()=>socket.terminate(),15000)
    socket.on('close',()=>clearTimeout(deadline));socket.on('error',()=>socket.terminate())
    socket.on('message',async(raw,binary)=>{
      let id
      try{
        requireValue(!binary,'Text frames only')
        const msg=JSON.parse(raw);id=msg.id
        const wb=await workbench()
        if(!authorized){
          if(msg.type!=='ingest.auth'||!tokenMatches(msg.token,wb.token)){socket.close(1008,'Invalid ingest token');return}
          authorized=true;send(socket,JSON.stringify({type:'ingest.ready'}));return
        }
        requireValue(msg.type==='ingest','Intake access only.',403)
        const r=await wb.route('POST','/api/ingest',msg.body)
        send(socket,JSON.stringify({type:'ingest.result',id,status:200,body:{id:r.item.id,duplicate:r.duplicate}}))
      }catch(e){const [status,body]=failure(e);send(socket,JSON.stringify({type:'ingest.result',id,status,body}))}
    })
  })
  const alive = new WeakSet()
  wss.on('connection', (socket,origin) => {
    socket.on('close',()=>{subscribers.delete(socket);commsSubscribers.delete(socket);focusSubscribers.delete(socket);wechatSubscribers.delete(socket);attentionSubscribers.delete(socket)})
    alive.add(socket)
    socket.on('error', () => socket.terminate())
    socket.on('pong', () => alive.add(socket))
    socket.on('message', async (data, binary) => {
      let request
      try {
        requireValue(!binary, 'Expected a text command.')
        if(data.length>maxBodyBytes)requireValue(workbenchOrigin(origin),'Local workbench access only.',403)
        request=JSON.parse(data.toString())
        if(data.length>maxBodyBytes)requireValue(request?.type==='workbench.request' && (
          ['POST','PUT'].includes(request.method) && /^\/api\/workflows(?:\/|$)/.test(request.path) ||
          request.method==='PUT' && /^\/api\/memory\//.test(request.path) && data.length<=maxMemoryBytes ||
          request.method==='POST' && request.path==='/api/planning/timetable/import-ics' && data.length<=maxMemoryBytes
        ),'Request exceeds the body limit.',413)
        if (request.type === 'desk.remote.decide') {
          requireValue(projection?.isMain(socket),'Designated desktop only.',403)
          requireValue(data.length <= maxBodyBytes, 'Invalid remote decision.',413)
          requireValue(projection.decideRemote(socket,readProjectionJSON(data)), 'Inactive remote offer.',409)
        } else if (request.type === 'desk.veyra.decide') {
          requireValue(projection?.isMain(socket), 'Designated desktop only.',403)
          requireValue(data.length <= maxBodyBytes, 'Invalid decision.',413)
          requireValue(await projection.decide(socket,readProjectionJSON(data)), 'Invalid decision.',400)
        } else if(request.type==='desk.display'){
          requireValue(projection?.display(socket,readProjectionJSON(data)),'Designated desktop only.',403)
        }else if(request.type==='attention.subscribe'){
          requireValue(commsOrigin(origin),'Local Attention access only.',403)
          if(socket.readyState===WebSocket.OPEN)attentionSubscribers.add(socket)
          sendAttention({ type: 'attention_contract', contract: attentionStore.get() }, socket)
          sendLogicalSessions(socket)
          sendAttention(causalFrame(), socket)
        }else if(request.type==='focus.subscribe'){
          requireValue(commsOrigin(origin),'Local Focus access only.',403)
          const wb=await workbench()
          if(socket.readyState===WebSocket.OPEN)focusSubscribers.add(socket)
          send(socket,JSON.stringify({type:'focus_state',state:await wb.focusStore.getState()}))
        }else if(request.type==='comms.subscribe'||request.type==='comms.request'){
          requireValue(commsOrigin(origin),'Local Comms access only.',403)
          if(request.type==='comms.subscribe')await subscribeComms(socket,request.countsOnly===true)
          else{
            requireValue(commsPath(request.path),'Invalid Comms path.')
            requireValue(request.body===undefined||object(request.body),'Expected a JSON object.')
            const [status,body]=await (await comms()).route(request.method,request.path,request.body??{}) ??
              [404,{error:'Unknown Comms endpoint.'}]
            send(socket,JSON.stringify({type:'comms.response',id:request.id,status,body}))
          }
        }else if(request.type==='workbench.subscribe'||request.type==='workbench.request'){
          requireValue(workbenchOrigin(origin),'Local workbench access only.',403)
          if (request.type === 'workbench.subscribe') {
            if (request.wechatStatus === true && commsOrigin(origin) && socket.readyState === WebSocket.OPEN) wechatSubscribers.add(socket)
            else wechatSubscribers.delete(socket)
          }
          if (request.type === 'workbench.request' && attentionPath(request.path)) {
            requireValue(commsOrigin(origin),'Local System access only.',403)
            const body = await routeAttention(request.method, request.path, request.body)
            send(socket,JSON.stringify({type:'workbench.response',id:request.id,status:200,body}))
            return
          }
          if (request.type === 'workbench.request' && connectPath(request.path)) {
            requireValue(commsOrigin(origin), 'Local Connect access only.', 403)
            const [status, body] = await routeConnect(request.method, request.path, request.body)
            send(socket, JSON.stringify({ type:'workbench.response', id:request.id, status, body }))
            return
          }
          if (request.type === 'workbench.request' && (causalPath(request.path) || telemetryPath(request.path))) {
            requireValue(commsOrigin(origin), 'Local governance and telemetry access only.', 403)
            const [status, body] = causalPath(request.path) ? await routeCausal(request.method, request.path, request.body) :
              await routeDogfood(request.method, request.path, request.body, await dogfood())
            send(socket, JSON.stringify({ type:'workbench.response', id:request.id, status, body }))
            return
          }
          const wb=await workbench()
          if(request.type==='workbench.subscribe'){
            if(socket.readyState===WebSocket.OPEN)subscribers.set(socket,request.countsOnly===true)
            send(socket,JSON.stringify(wb.summary(request.countsOnly===true)))
            if(request.commsSummary===true && commsOrigin(origin))void subscribeComms(socket,true).catch(()=>{})
            if (request.wechatStatus === true && wechatSubscribers.has(socket)) void wechat().then(service => service.status()).then(status => {
              if (wechatSubscribers.has(socket)) send(socket, JSON.stringify({ ...status, type:'wechat_status' }))
            }).catch(()=>{})
          }else{
            requireValue(typeof request.path==='string' && request.path.startsWith('/api/'),'Invalid path')
            if(autonomyPath(request.path))requireValue(commsOrigin(origin),'Local System access only.',403)
            const body=wechatPath(request.path)?await routeWechat(request.method,request.path,request.body,wechat):
              dailyPath(request.path)?await routeDaily(request.method,request.path,request.body,{knowledge,workbench}):
              await wb.route(request.method,request.path,request.body)
            send(socket,JSON.stringify({type:'workbench.response',id:request.id,status:200,body}))
          }
        }else {
          const body = await command(socket,request,commsOrigin(origin))
          if (body && typeof request.id==='string') send(socket,JSON.stringify({type:'control.response',id:request.id,status:200,body}))
        }
      } catch (error) {
        if (request?.type === 'desk.veyra.decide') {
          if (projection?.isMain(socket) && typeof request.requestId === 'string' && /^[\w-]{1,80}$/.test(request.requestId)) {
            send(socket, JSON.stringify({type:'desk.veyra.decide.receipt',requestId:request.requestId,status:'rejected'}))
          } else send(socket, JSON.stringify({type:'error',message:'Invalid or unauthorized desktop decision.'}))
        } else if(request?.type==='comms.request'){
          const [status,body]=failure(error);send(socket,JSON.stringify({type:'comms.response',id:request.id,status,body}))
        }else if(request?.type==='workbench.request'){
          const [status,body]=failure(error);send(socket,JSON.stringify({type:'workbench.response',id:request.id,status,body}))
        }else if(typeof request?.id==='string' && ['approve','abort','pause'].includes(request.type)){
          const [status,body]=failure(error);send(socket,JSON.stringify({type:'control.response',id:request.id,status,body}))
        }else send(socket, JSON.stringify({ type: 'error', message: error instanceof RequestError ? error.message : 'Invalid command JSON.' }))
      }
    })
    const initial = JSON.parse(snapshot())
    if (projection && defaultOrigins.includes(origin)) initial.deskChallenge = projection.offer(socket)
    if (commsOrigin(origin)) {
      initial.focusAvailable = true
      initial.attentionAvailable = true
      initial.humanAttentionContract = attentionStore.get()
    }
    send(socket, JSON.stringify(initial))
  })
  await causalStore.reconcile().then(recordCausal).catch(error => { attentionLock.close(); throw error })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.off('error', reject); resolve() })
  }).catch(error => { attentionLock.close(); throw error })
  projection?.start()
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!alive.delete(socket)) socket.terminate()
      else socket.ping()
    }
  }, 30_000)
  let knowledgeTimer, refreshingKnowledge
  function refreshKnowledge() {
    if (closing || refreshingKnowledge) return
    refreshingKnowledge = knowledge.reindexKnowledge().catch(() => {
      console.warn('Mattie could not refresh the local knowledge index.')
    }).finally(() => { refreshingKnowledge = undefined })
  }
  let stopped
  const result = {
    port: server.address().port,
    close() {
      if (stopped) return stopped
      closing = true
      projection?.close()
      clearInterval(heartbeat)
      clearInterval(knowledgeTimer)
      clearTimeout(expiryTimer)
      clearTimeout(broadcastTimer)
      clearTimeout(connectPingTimer)
      for(const socket of intake.clients)socket.terminate()
      intake.close()
      for (const [lease, wait] of pending) finish(lease, wait.id, 'abort', 'Bridge closed.', 'shutdown')
      for (const socket of wss.clients) socket.terminate()
      wss.close()
      // Finish local decision responses first, then close any incomplete HTTP bodies.
      const pausedAutopilot=opening?.then(instance=>instance.closeScheduler(),()=>{})
      const forceClose = setTimeout(() => server.closeAllConnections(), 1000)
      forceClose.unref()
      stopped = new Promise((resolve, reject) => server.close(error => {
        clearTimeout(forceClose)
        if (error) reject(error)
        else resolve()
      }))
      server.closeIdleConnections()
      const closeComms=()=>openingComms?.then(instance=>instance.close(),()=>{})
      const closeWorkbench=()=>opening?.then(w=>w.close())
      const closeWechat=openingWechat?.then(instance=>instance.close(),()=>{})
      const closeServices=Promise.allSettled([pausedAutopilot,closeWechat]).then(closeComms).finally(closeWorkbench)
      stopped=Promise.all([stopped,refreshingKnowledge,closeServices,intakeWork.settle()])
        .then(() => Promise.all([...settling.values(), ...causalRollbacks, intentChanges.settle(), causalStore.settle()]))
        .then(() => Promise.all([ledger.settle(), attentionStore.settle(), openingProof?.then(store => store.close(), () => {})]))
        .finally(() => new Promise(resolve => attentionLock.close(resolve))).then(()=>{})
      return stopped
    },
    async tickDdl(){ return (await workbench()).tickDdl() },
  }
  if(initializeWorkbench || ddlCheckIntervalMs!==undefined || attentionStore.get().previousPostureBeforeFocus !== undefined)try {
    await workbench()
  } catch(e){await result.close();throw e}
  if (initializeWorkbench) {
    void wechat().catch(() => { console.warn('Mattie could not initialize WeChat ClawBot.') })
    refreshKnowledge()
    knowledgeTimer = setInterval(refreshKnowledge, 15 * 60_000)
    knowledgeTimer.unref()
  }
  return result
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const bridge = await startBridge({initializeWorkbench:true,
      desktopInput: process.argv.includes('--desktop-managed') ? process.stdin : undefined})
    console.log('Workbench ready. Copy the local ingest token from System → Intake & Brain.')
    console.log(`Mattie bridge listening on http://${host}:${bridge.port} · ws://${host}:${bridge.port}/ws`)
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => bridge.close().catch(console.error))
    if (process.argv.includes('--desktop-managed')) {
      // The desktop holds this pipe open for exactly as long as it owns the bridge.
      // A clean exit or process death both close the write end on Windows.
      const shutdown = () => bridge.close().catch(() => { process.exitCode = 1 })
      process.stdin.once('end', shutdown)
      process.stdin.once('error', shutdown)
      process.stdin.resume()
    }
  } catch (error) {
    console.error('Cannot start Mattie bridge:', error.message)
    process.exitCode = 1
  }
}
