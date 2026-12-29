import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { WebSocket } from 'ws'
import { createProjection } from './veyraProjection.mjs'
import { exact, index, posture, taskId, veyraOrigin, DECIDE, positive, decisionId, safeLine, REMOTE, camera, count, remoteId } from './veyraSchema.mjs'

const ref = () => randomBytes(16).toString('hex')
const providers = new Map([
  ['claude', 'claude'], ['claude code', 'claude'], ['codex', 'codex'], ['zcode', 'zcode'],
  ['dsh', 'dsh'], ['deepseek harness', 'dsh'], ['antigravity', 'antigravity'], ['local', 'local'],
  ['mock', 'mock'], ['t3', 't3'],
])

function validPosition(item) {
  if (item === null) return true
  if (item?.kind === 'session') return exact(item, ['kind', 'source', 'sessionRef']) && item.source === 'bridge' &&
    typeof item.sessionRef === 'string' && /^[0-9a-f]{32}$/.test(item.sessionRef)
  if (item?.kind === 'restricted') return exact(item, ['kind', 'source', 'reason']) &&
    ['t3', 'bridge'].includes(item.source) && item.reason === 'source_unauthorized'
  return item?.kind === 'veyra_ref' && exact(item, ['kind', 'origin', 'taskId']) &&
    veyraOrigin(item.origin) && taskId(item.taskId)
}

const denied = (reasonCode='policy_denied') => ({status:'forbidden',reasonCode})
const expired = (reasonCode='expired_or_missing') => ({status:'stale',reasonCode})
const noService = () => ({status:'unavailable',reasonCode:'busy_or_unavailable'})

// Only trusted, server-owned pending metadata can grant a remote action.
export function classifyGate(lease, wait, context) {
  const { assigned, managed, closing, now, decide } = context
  const details = lease.state.pendingApproval
  if (wait?.causalStepId || details?.causalStepId) return 'causal_rollback'
  if (lease.managed || managed) return 'fleet_managed'
  if (wait?.deskOnly || details?.deskOnly) return 'desk_only'
  if (wait?.localOnly) return 'local_only'
  if (lease.index === null) return 'queued'
  if (!decide || closing || !index(lease.index) || assigned[lease.index] !== lease ||
      lease.state.status !== 'NEEDS_APPROVAL' || !wait || wait.id !== details?.id ||
      !(now < details.expiresAt) || wait.auditReady() !== true ||
      wait.allowRemote !== true || wait.allowProjectionRemote !== true || !wait.callbackOpen() ||
      !wait.actions?.length || ['high_risk','scope_conflict'].includes(details.decisionCard.intentStatus)) {
    return 'policy_denied'
  }
  return null
}

export function validGuidance(value) {
  return safeLine(value,300) &&
    !/(?:\b(?:sk-|gh[pousr]_|github_pat_|ibk_|AKIA|AIza|xox[baprs]-)[a-z\d_-]{6,}|\bbearer\s+\S+|-----BEGIN [^-]*PRIVATE KEY-----|(?:api[_ -]?key|password|token|secret)\s*[:=]\s*\S)/i.test(value)
}

// One reference per unchanged evaluation and authenticated connection. Never infer
// policy from an unknown string. Keep only a bounded history of revoked references.
function createGateIndex(inspect, finish, sensitive) {
  const issued = new Map(), byLease = new Map(), revoked = new Map()
  function invalidate(lease, reason = 'expired_or_missing') {
    const record = byLease.get(lease)
    if (!record) return
    issued.delete(record.ref)
    byLease.delete(lease)
    revoked.set(record.ref,reason)
    if (revoked.size > 256) revoked.delete(revoked.keys().next().value)
  }
  function describe(lease) {
    const { wait, blockedReason } = inspect(lease)
    const details = lease.state.pendingApproval
    if (!wait || !details || details.id !== wait.id) {
      invalidate(lease)
      return undefined
    }
    let record = byLease.get(lease)
    if (record && (record.wait !== wait || record.revision !== wait.evalRevision ||
        record.expiry !== details.expiresAt || record.actions !== wait.actions || blockedReason)) {
      invalidate(lease, record.revision !== wait.evalRevision ? 'stale_revision' : 'expired_or_missing')
      record = undefined
    }
    if (!blockedReason && !record) {
      record = { lease, wait, id:wait.id, ref:ref(), revision:wait.evalRevision, actions:wait.actions, expiry:details.expiresAt }
      byLease.set(lease,record)
      issued.set(record.ref,record)
    }
    const card = details.decisionCard
    // decisionEvaluator supplies fixed titles. Never serialize the command, evidence or rationale.
    return { approvalRef:record?.ref ?? null, remoteAllowed:Boolean(record), blockedReason,
      allowedActions: record?.actions ?? [], intentStatus: card.intentStatus, headline: card.headline,
      expiresAt: new Date(details.expiresAt).toISOString() }
  }
  async function apply(command, current) {
    if (command.guidance !== undefined && (!validGuidance(command.guidance) || sensitive(command.guidance))) {
      return {status:'rejected',reasonCode:'invalid_guidance'}
    }
    const record = issued.get(command.approvalRef)
    if (!record) return revoked.has(command.approvalRef) ? expired(revoked.get(command.approvalRef)) : denied()
    const {lease, wait, id, revision, expiry, actions} = record
    const latest = inspect(lease)
    if (!current() || latest.wait !== wait || wait.id !== id || Date.now() >= expiry) {
      invalidate(lease)
      return expired()
    }
    if (revision !== wait.evalRevision || expiry !== lease.state.pendingApproval?.expiresAt || actions !== wait.actions) {
      invalidate(lease,'stale_revision')
      return expired('stale_revision')
    }
    if (latest.blockedReason) {
      invalidate(lease)
      return denied(latest.blockedReason === 'policy_denied' ? 'policy_denied' :
        latest.blockedReason === 'queued' ? 'queued_session_gate' : latest.blockedReason + '_gate')
    }
    const action = command.guidance === undefined ? command.action : 'abort_with_guidance'
    if (!actions.includes(action)) return denied()
    invalidate(lease)
    const notice = command.action === 'approve' ? 'Approved from Veyra.' : 'Declined from Veyra.'
    const claim = finish(lease,id,command.action,notice,'veyra-mobile',command.guidance,'veyra-mobile')
    if (!claim) return expired()
    const receipt = await claim
    return receipt?.error ? noService() : {status:'applied',reasonCode:'ok'}
  }
  return { describe, apply, invalidate }
}

export function isDeskDecision(frame) {
  return exact(frame,['type','requestId','origin','epoch','taskId','revision','decisionId','action']) &&
    frame.type === 'desk.veyra.decide' && typeof frame.requestId === 'string' && /^[\w-]{1,80}$/.test(frame.requestId) &&
    veyraOrigin(frame.origin) && positive(frame.epoch) && taskId(frame.taskId) && positive(frame.revision) &&
    decisionId(frame.decisionId) && ['approve','reject'].includes(frame.action)
}

// The bridge owns the authorization and target viewport. Only the designated
// renderer can grant an offer or acknowledge an applied viewport change.
export function createDeskRemote({ clock = () => performance.now(), context, notify, changed }) {
  let current, timer

  function validOwner(s) {
    const ctx = context()
    return ctx.enabled && ctx.main && ctx.visible && s.socket === ctx.main &&
      s.mainGen === ctx.mainGen && s.connection === ctx.connection
  }

  function remaining(s, now) {
    // performance.now() has fractional milliseconds. At issue time the difference
    // (now + ttl) - now can exceed ttl by one ULP, which ceil would turn into 46/601.
    const limit = s.state === 'pending' ? 45 : 600
    return Math.min(limit, Math.ceil(Math.max(0, s.until - now) / 1000))
  }

  function announce(s, now) {
    notify(s.socket,{ type:'desk.remote.state', state:s.state, sessionId:s.id, endedSessionId:null,
      verificationCode:s.id.slice(-4).toUpperCase(), deviceLabel:s.label, remainingSeconds:remaining(s,now),
      restoreCameraFocus:false })
  }

  function release() {
    const s = current
    if (!s) return false
    current = undefined
    clearTimeout(timer)
    const restore = s.state === 'active'
    if (restore && context().main === s.socket) {
      const { layout } = context()
      if (layout) {
        layout.cameraFocus = s.baseline
        layout.activeSlotIndex = s.slot
      }
    }
    notify(s.socket,{type:'desk.remote.state', state:'idle', sessionId:null, endedSessionId:s.id,
      verificationCode:null, deviceLabel:null, remainingSeconds:0, restoreCameraFocus:restore})
    return true
  }

  function cutoff(s) {
    return s.state === 'pending' ? s.until :
      Math.min(s.until, s.lastInput + 12000, s.waiting[0]?.deadline ?? Infinity)
  }

  function check(now, publishing = false) {
    if (current && (!validOwner(current) || now >= cutoff(current))) {
      release()
      if (!publishing) changed()
    }
    return current
  }

  function arm(s, now) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (s !== current) return
      const at = clock()
      if (check(at)) arm(s, at)
    }, Math.max(1,Math.ceil(cutoff(s) - now)))
    timer.unref?.()
  }

  function view(now = clock(), publishing = false) {
    const s = check(now,publishing)
    const { layout, visible } = context()
    return {
      state:s?.state ?? (!layout ? 'desk_offline' : !visible ? 'stage_hidden' : 'idle'),
      sessionId:s?.id ?? null, ownerDeviceId:s?.owner ?? null, seq:s?.seq ?? 0,
      remainingSeconds:s ? remaining(s, now) : 0, cameraFocus:s?.camera ?? layout?.cameraFocus ?? null,
      activeSlotIndex:s?.slot ?? layout?.activeSlotIndex ?? null, cursor:s?.cursor ?? null,
    }
  }

  function receipt(now, stale = false) {
    const {state,ownerDeviceId,...fields} = view(now)
    return {status:stale ? 'stale' : 'applied', reasonCode:stale ? 'stale_sequence' : 'ok',remoteState:state,...fields}
  }

  function request(command, now) {
    const ctx = context()
    if (!ctx.layout || !ctx.main || !ctx.visible) {
      const state = !ctx.main || !ctx.layout ? 'desk_offline' : 'stage_hidden'
      return {status:'unavailable', reasonCode:state, remoteState:state}
    }
    if (current) return {status:'stale', reasonCode:'remote_busy',remoteState:current.state}
    current = {
      state:'pending', id:randomBytes(8).toString('hex'), owner:command.ownerDeviceId, label:command.deviceLabel,
      socket:ctx.main, mainGen:ctx.mainGen, connection:ctx.connection, until:now+45000,
      seq:0, applied:0, waiting:[], slot:ctx.layout.activeSlotIndex, camera:ctx.layout.cameraFocus,
    }
    arm(current, now)
    announce(current, now)
    changed()
    return receipt(now)
  }

  function decide(socket, frame) {
    const now = clock()
    const s = check(now)
    if (!s || socket !== s.socket || !exact(frame,['type','sessionId','allow']) ||
        frame.type !== 'desk.remote.decide' || frame.sessionId !== s.id || typeof frame.allow !== 'boolean') return false
    if (!frame.allow) {
      release()
      changed()
      return true
    }
    if (s.state !== 'pending') return false
    const {layout} = context()
    s.baseline = s.camera = layout.cameraFocus
    s.slot = layout.activeSlotIndex
    s.appliedSlot = s.slot
    s.appliedCamera = s.camera
    s.cursor = {x:500,y:500}
    s.state = 'active'
    s.until = now + 600000
    s.lastInput = now
    arm(s,now)
    announce(s, now)
    changed()
    return true
  }

  function command(c) {
    const now = clock()
    const s = check(now)
    if (c.op === 'request') return request(c,now)
    if (!s || s.owner !== c.ownerDeviceId || s.id !== c.sessionId) return expired()
    if (c.op === 'end') {
      release()
      changed()
      return receipt(now)
    }
    if (s.state !== 'active') return expired()
    if (c.seq !== s.seq + 1) return receipt(now,true)

    // Keep the input counter distinct from pending renderer acknowledgements:
    // a ping consumes an input sequence number but sends no renderer frame.
    s.seq = c.seq
    s.lastInput = now
    if (c.key !== 'ping') {
      const input = {type:'desk.remote.input', sessionId:s.id, seq:c.seq, key:c.key}
      switch (c.key) {
        case 'previous': input.activeSlotIndex = s.slot = (s.slot+3)%4; break
        case 'next': input.activeSlotIndex = s.slot = (s.slot+1)%4; break
        case 'select_slot': input.activeSlotIndex = s.slot = c.slotIndex; break
        case 'focus': input.cameraFocus = s.camera = c.target; break
        case 'move': input.cursor = s.cursor = {x:c.x,y:c.y}; break
        case 'tap':
          input.cursor = s.cursor = {x:c.x,y:c.y}
          if (s.camera === 'overview') {
            input.activeSlotIndex = s.slot = Math.min(3,Math.floor(c.x/250))
            input.cameraFocus = s.camera = 'terminal'
          } else input.cameraFocus = s.camera = 'overview'
          break
      }
      if (s.waiting.length >= 128) {
        release()
        changed()
        return noService()
      }
      s.waiting.push({seq:s.seq, camera:s.camera, slot:s.slot, deadline:now+4000})
      notify(s.socket, input)
      if (c.key !== 'move') changed()
    }
    arm(s,now)
    return receipt(now)
  }

  function display(frame) {
    const s = check(clock())
    if (!frame.stageVisible) {
      release()
      return true
    }
    if (s?.state !== 'active') return frame.appliedRemoteSessionId === undefined
    if (frame.appliedRemoteSessionId !== s.id || frame.appliedRemoteSeq < s.applied) return false
    // Repeated watermarks may carry new inventory/posture, never a different viewport.
    if (frame.appliedRemoteSeq === s.applied) {
      return frame.activeSlotIndex === s.appliedSlot && frame.cameraFocus === s.appliedCamera
    }
    const expected = s.waiting[0]
    if (!expected || expected.seq !== frame.appliedRemoteSeq || expected.slot !== frame.activeSlotIndex ||
        expected.camera !== frame.cameraFocus) return false
    s.applied = expected.seq
    s.appliedSlot = expected.slot
    s.appliedCamera = expected.camera
    s.waiting.shift()
    arm(s,clock())
    return true
  }

  return { command, decide, display, view, release }
}

// Only in-process facts cross this boundary. Never serialize a lease, message, run or contract verbatim.
export function createVeyraDesk({ key, allLeases, paused, configuredPosture, send, desktopInput, onAuthorized,
  capabilities, inspect, finish, sensitive, updatePosture, remoteClock }) {
  let caps = [], gates, mainWindowGen = 0, connectionGen = 0
  const requests = new Set()
  const leaseRefs = new WeakMap()
  const turns = new WeakMap()
  const tickets = new Map()
  let runs = new Map()
  let fleetState = 'uninitialized'
  let main, layout, snapshot, input

  const remote = createDeskRemote({
    clock:remoteClock,
    context:() => ({ main, layout, mainGen:mainWindowGen, connection:connectionGen, enabled:caps.includes(REMOTE),
      visible:main?.readyState === WebSocket.OPEN && layout?.stageVisible === true }),
    notify:(socket, frame) => send(socket, JSON.stringify(frame)),
    changed:() => peer.flush(),
  })

  function sessionRef(lease) {
    if (!leaseRefs.has(lease)) leaseRefs.set(lease, ref())
    return leaseRefs.get(lease)
  }

  function session(lease) {
    const { id, provider, status } = lease.state
    const turn = turns.get(lease)
    const run = turn && runs.get(turn.runId)
    const decision = gates && status === 'NEEDS_APPROVAL' && gates.describe(lease)
    return {
      sessionRef: sessionRef(lease), providerKind: providers.get(provider?.toLowerCase()) ?? 'other',
      status, bridgeIndex: lease.index, paused: paused.has(id), needsDecision: status === 'NEEDS_APPROVAL',
      ...(run && { runRef: run.runRef, turn: turn.number }),
      ...(decision && { decision }),
    }
  }

  function collect() {
    const sessions = allLeases().map(session)
    const desk = { deskOnline: Boolean(layout), stageVisible: layout?.stageVisible ?? false,
      configuredPosture: configuredPosture(), effectivePosture: layout?.effectivePosture ?? null,
      activeSlotIndex: layout?.activeSlotIndex ?? null, slots: [null, null, null, null] }
    if (layout) {
      desk.slots = layout.slots.map(item => {
        if (item?.kind === 'session' && !sessions.some(s => s.sessionRef === item.sessionRef)) return null
        if (item?.kind === 'veyra_ref' && (item.origin !== snapshot?.origin ||
            !snapshot.tasks.some(t => t.taskId === item.taskId))) return null
        return item
      })
    }
    const view = caps.includes(REMOTE) ? remote.view(undefined,true) : undefined
    if (view) desk.activeSlotIndex = view.activeSlotIndex
    return { availability: !layout ? 'desk_offline' : desk.stageVisible ? 'online' : 'stage_hidden',
      desk, sessions, fleet: { state: fleetState, runs: [...runs.values()] }, ...(view && {remote:view}) }
  }

  function deliver() {
    if (main) send(main, JSON.stringify({ type:'desk.veyra', capabilities:caps, snapshot:snapshot ?? null }))
  }
  const peer = createProjection({
    key, capabilities, collect, sensitive,
    onSession(negotiated) {
      remote.release()
      connectionGen++
      caps = negotiated
      gates = caps.includes(DECIDE) ? createGateIndex(inspect,finish,sensitive) : undefined
    },
    async onCommand(command, current) {
      if (command.kind === 'mattie_remote') return remote.command(command)
      try {
        if (command.kind === 'mattie_posture') {
          const contract = await updatePosture(command.posture,current)
          if (!current() || !contract) return noService()
          if (layout) layout.effectivePosture = contract.posture
          return {status:'applied',reasonCode:'ok',
            configuredPosture:contract.previousPostureBeforeFocus ?? contract.posture,
            effectivePosture:layout ? contract.posture : null}
        }
        return gates ? await gates.apply(command,current) : denied('capability_disabled')
      } finally {
        if (current()) peer.flush()
      }
    },
    onSnapshot(value) {
      snapshot = value
      deliver()
      peer.changed()
    },
  })

  async function decide(socket, frame) {
    if (!main || main !== socket || !isDeskDecision(frame)) return false
    const owner = mainWindowGen, generation = connectionGen
    const {requestId} = frame
    const reply = outcome => {
      if (main === socket && mainWindowGen === owner) {
        send(socket, JSON.stringify({type:'desk.veyra.decide.receipt',requestId,...outcome}))
      }
      return true
    }
    if (!gates) return reply(denied('capability_disabled'))
    const task = snapshot?.tasks.find(t => t.taskId === frame.taskId)
    if (!task || snapshot.origin !== frame.origin || snapshot.epoch !== frame.epoch ||
        task.revision !== frame.revision || task.decision?.decisionId !== frame.decisionId) return reply(expired('stale_revision'))
    if (task.readOnly || task.taskStatus !== 'awaiting' || Date.now() >= Date.parse(task.decision.expiresAt)) return reply(expired())
    if (!task.decision.allowedActions.includes(frame.action)) return reply(denied())
    if (requests.has(requestId)) return reply({status:'rejected',reasonCode:'command_conflict'})
    requests.add(requestId)
    try {
      const outcome = await peer.decide(frame)
      return reply(connectionGen === generation ? outcome : {status:'unconfirmed'})
    } finally {
      if (mainWindowGen === owner) requests.delete(requestId)
    }
  }

  // A web socket alone cannot appoint itself. Only the native main window can
  // return its one-use socket challenge over the managed child's stdin pipe.
  function authorize(line) {
    const socket = tickets.get(line)
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    tickets.delete(line)
    remote.release()
    if (main && main !== socket) send(main, JSON.stringify({ type: 'desk.detached' }))
    mainWindowGen++
    requests.clear()
    main = socket
    layout = undefined
    onAuthorized(socket)
    send(socket, JSON.stringify({ type: 'desk.designated' }))
    deliver()
    peer.changed()
  }

  return {
    ...peer,
    start() {
      if (!desktopInput) return
      input = createInterface({ input: desktopInput, terminal: false })
      input.on('line', authorize)
    },
    offer(socket) {
      if (!input) return
      const ticket = ref()
      tickets.set(ticket, socket)
      socket.once('close', () => {
        tickets.delete(ticket)
        if (main !== socket) return
        remote.release()
        mainWindowGen++
        requests.clear()
        main = layout = undefined
        peer.changed()
      })
      return ticket
    },
    isMain: socket => Boolean(main) && socket === main,
    sessionRef, decide, decideRemote: remote.decide,
    invalidate(lease, reason) { gates?.invalidate(lease,reason) },
    display(socket, frame) {
      const fields = ['type','stageVisible','effectivePosture','activeSlotIndex','cameraFocus','slots']
      if (frame.appliedRemoteSessionId !== undefined) {
        if (!remoteId(frame.appliedRemoteSessionId) || !count(frame.appliedRemoteSeq)) return false
        fields.push('appliedRemoteSessionId','appliedRemoteSeq')
      }
      if (!main || main !== socket || !exact(frame,fields) || !camera(frame.cameraFocus) ||
          frame.type !== 'desk.display' || typeof frame.stageVisible !== 'boolean' || !posture(frame.effectivePosture) ||
          !index(frame.activeSlotIndex) || !Array.isArray(frame.slots) || frame.slots.length !== 4 ||
          !frame.slots.every(validPosition) || !remote.display(frame)) return false
      // Sequence-only display confirmations must never cause a projection snapshot.
      const visibleChange = !layout || layout.stageVisible !== frame.stageVisible ||
        layout.effectivePosture !== frame.effectivePosture || JSON.stringify(layout.slots) !== JSON.stringify(frame.slots) ||
        (frame.appliedRemoteSessionId === undefined &&
          (layout.cameraFocus !== frame.cameraFocus || layout.activeSlotIndex !== frame.activeSlotIndex))
      layout = frame
      if (visibleChange) peer.changed()
      return true
    },
    bind(lease, runId, number) {
      turns.set(lease, { runId, number })
    },
    observe(summary) {
      const next = new Map()
      for (const run of summary?.activeRoomRuns ?? []) {
        if (!run.fleetId || next.size >= 16) continue
        const saved = runs.get(run.id)
        next.set(run.id, {
          fleetRef: saved?.fleetRef ?? ref(), runRef: saved?.runRef ?? ref(), phase: run.phase,
          turn: run.turn, maxTurns: run.maxTurns, pendingCount: run.pendingCount,
        })
      }
      runs = next
      fleetState = !summary ? 'unavailable' : runs.size ? 'active' : 'idle'
      // A small checkout can finish comparing within one normal publish interval.
      peer.flush()
    },
    close() {
      remote.release()
      main = layout = snapshot = undefined
      tickets.clear()
      input?.close()
      peer.close()
    },
  }
}
