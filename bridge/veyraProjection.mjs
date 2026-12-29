import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { WebSocket, WebSocketServer } from 'ws'
import { count, exact, isMattieSnapshot, isVeyraSnapshot, newerThan, positive, veyraOrigin,
  posture, taskId, taskStates, READ, DECIDE, POSTURE, REMOTE, allCapabilities, validCapabilities, approvalRef, commandId,
  validRemoteCommand } from './veyraSchema.mjs'

export const projectionPath = '/ws/veyra-projection'
const limit = 65_536
export function takeCapabilities(options, env = process.env) {
  const decisions = env.MATTIE_VEYRA_ALLOW_DECISIONS === '1'
  const postureEnabled = env.MATTIE_VEYRA_ALLOW_POSTURE === '1'
  delete env.MATTIE_VEYRA_ALLOW_DECISIONS
  const remote = env.MATTIE_VEYRA_ALLOW_REMOTE === '1'
  delete env.MATTIE_VEYRA_ALLOW_REMOTE
  delete env.MATTIE_VEYRA_ALLOW_POSTURE
  if (options !== undefined && (!Array.isArray(options) || options.some(item => !allCapabilities.includes(item)))) {
    throw new Error('Invalid projection capability')
  }
  const enabled = options ?? [decisions && DECIDE, postureEnabled && POSTURE, remote && REMOTE]
  return allCapabilities.filter(item => item === READ || enabled.includes(item))
}
const nonce = () => randomBytes(16).toString('hex')

// Consume the launch environment before any workbench, CLI, hook or Git subprocess can start.
export function takeProjectionKey(env = process.env) {
  const value = env.MATTIE_VEYRA_PROJECTION_SECRET
  const file = env.MATTIE_VEYRA_PROJECTION_SECRET_FILE
  delete env.MATTIE_VEYRA_PROJECTION_SECRET
  delete env.MATTIE_VEYRA_PROJECTION_SECRET_FILE
  if (value === undefined && file === undefined) return null
  try {
    if (value !== undefined && file !== undefined) throw new Error()
    const key = file === undefined ? value : readFileSync(file, 'utf8').replace(/\r?\n$/, '')
    if (!/^[!-~]{32,}$/.test(key)) throw new Error()
    return Buffer.from(key, 'ascii')
  } catch {
    // Never forward fs error text (it includes the configured path).
    throw new Error('Invalid Veyra projection configuration.')
  }
}

// JSON.parse alone silently keeps the last occurrence of a repeated property.
// Scan complete JSON string tokens, including escaped spellings of the same key.
export function readProjectionJSON(bytes) {
  const text = bytes.toString('utf8')
  const frames = []
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\]]/g
  const colon = /\s*:/y
  for (const match of text.matchAll(tokens)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      if (frames.length >= 12) throw new Error('Projection depth')
      frames.push(new Set())
    } else if (token === '}' || token === ']') frames.pop()
    else {
      colon.lastIndex = match.index + token.length
      if (!colon.test(text)) continue
      const name = JSON.parse(token)
      const keys = frames.at(-1)
      if (!keys || keys.has(name)) throw new Error('Duplicate projection field')
      keys.add(name)
    }
  }
  return JSON.parse(text, (_, value, context) => {
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || !/^-?\d+$/.test(context.source))) {
      throw new Error('Invalid projection integer')
    }
    return value
  })
}

function proof(key, fields) {
  return createHmac('sha256', key).update(fields.join('\n'), 'utf8').digest('hex')
}

export function authenticate(key, challenge, auth) {
  if (!exact(auth, ['type', 'protocol', 'veyraOrigin', 'veyraEpoch', 'clientNonce', 'capabilities', 'clientProof']) ||
      auth.type !== 'projection.auth' || auth.protocol !== 3 || !veyraOrigin(auth.veyraOrigin) ||
      !positive(auth.veyraEpoch) || !validCapabilities(auth.capabilities) || challenge.protocol !== 3 ||
      !validCapabilities(challenge.capabilities) || auth.capabilities.some(item => !challenge.capabilities.includes(item)) || typeof auth.clientNonce !== 'string' ||
      !/^[0-9a-f]{32}$/.test(auth.clientNonce) || typeof auth.clientProof !== 'string' ||
      !/^[0-9a-f]{64}$/.test(auth.clientProof)) return null
  const { bridgeNonce, bridgeEpoch, bridgeOrigin } = challenge
  const capabilities = auth.capabilities
  const csv = capabilities.join(',')
  const expected = proof(key, ['veyra-to-mattie', 3, bridgeNonce, auth.clientNonce, auth.veyraOrigin, auth.veyraEpoch, csv])
  if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(auth.clientProof, 'hex'))) return null
  return {
    type: 'projection.ready', protocol: 3, bridgeOrigin, bridgeEpoch, capabilities,
    serverProof: proof(key, ['mattie-to-veyra', 3, auth.clientNonce, bridgeNonce, bridgeOrigin, bridgeEpoch, csv]),
  }
}

const receiptStatuses = {
  applied: ['ok'],
  forbidden: ['capability_disabled','policy_denied','origin_mismatch'],
  stale: ['stale_revision','expired_or_missing','origin_mismatch'],
  rejected: ['command_conflict','policy_denied','origin_mismatch','invalid_guidance'],
  unavailable: ['busy_or_unavailable'],
}
const base = ['type','protocol','direction','kind','commandId']
export function validInboundCommand(frame, caps) {
  if (frame?.type !== 'projection.command' || frame.protocol !== 3 || !commandId(frame.commandId) ||
      frame.direction !== 'veyra_to_mattie' || typeof frame.origin !== 'string' ||
      !/^mattie:[0-9a-f]{16}$/.test(frame.origin)) return false
  if (frame.kind === 'mattie_remote') return caps.includes(REMOTE) && validRemoteCommand(frame)
  if (frame.kind === 'mattie_posture') {
    return caps.includes(POSTURE) && exact(frame, [...base,'origin','posture']) && posture(frame.posture)
  }
  const fields = [...base,'origin','approvalRef','action']
  if (frame.action === 'abort' && typeof frame.guidance === 'string') fields.push('guidance')
  return frame.kind === 'mattie_decision' && caps.includes(DECIDE) && exact(frame,fields) &&
    approvalRef(frame.approvalRef) && ['approve','abort'].includes(frame.action)
}

export function validVeyraReceipt(frame, caps) {
  return caps.includes(DECIDE) && exact(frame, [...base,'status','taskId','revision','taskStatus','reasonCode']) &&
    frame.type === 'projection.receipt' && frame.protocol === 3 && frame.direction === 'veyra_to_mattie' &&
    frame.kind === 'veyra_decision' && commandId(frame.commandId) && taskId(frame.taskId) &&
    (frame.revision === null || positive(frame.revision)) &&
    (frame.taskStatus === null || (typeof frame.taskStatus === 'string' && Object.hasOwn(taskStates, frame.taskStatus))) &&
    typeof frame.status === 'string' && Object.hasOwn(receiptStatuses,frame.status) &&
    receiptStatuses[frame.status].includes(frame.reasonCode)
}

function resultFor(command, status, reasonCode, pose) {
  if (command.kind === 'mattie_remote') {
    const view = status === 'applied' || reasonCode === 'stale_sequence' ? pose : null
    return { type:'projection.receipt', protocol:3, direction:'mattie_to_veyra', kind:'mattie_remote',
      commandId:command.commandId, op:command.op, status, reasonCode, remoteState:pose?.remoteState ?? 'idle',
      sessionId:view?.sessionId ?? null, seq:view?.seq ?? 0, remainingSeconds:view?.remainingSeconds ?? 0,
      activeSlotIndex:view?.activeSlotIndex ?? null, cameraFocus:view?.cameraFocus ?? null, cursor:view?.cursor ?? null }
  }
  const target = command.kind === 'mattie_posture'
    ? { configuredPosture: pose?.configuredPosture ?? null, effectivePosture: pose?.effectivePosture ?? null }
    : { approvalRef: command.approvalRef, action: command.action }
  return { type:'projection.receipt', protocol:3, direction:'mattie_to_veyra', kind:command.kind,
    commandId:command.commandId, status, ...target, reasonCode }
}

function remember(cache, id, entry, capacity = 128) {
  cache.delete(id)
  cache.set(id, entry)
  if (cache.size > capacity) cache.delete(cache.keys().next().value)
}

// The maps belong to this authenticated socket only. No operation is enqueued for reconnection.
function commands(peer, origin, execute, send, current) {
  const business = { pending:new Map(), done:new Map(), capacity:128, limit:4 }
  const remote = { pending:new Map(), done:new Map(), capacity:32, limit:1 }
  const releases = { pending:new Map(), done:new Map(), capacity:32, limit:1 }
  const outgoing = new Map(), retired = new Map()
  const respond = receipt => { if (current()) send(peer.socket,receipt) }
  function receive(command) {
    const id = command.commandId
    // The strict, flat schema makes key ordering the only serialization ambiguity.
    const digest = createHash('sha256').update(JSON.stringify(command,Object.keys(command).sort())).digest('hex')
    const lane = command.kind !== 'mattie_remote' ? business : command.op === 'end' ? releases : remote
    const { pending:incoming, done:completed, capacity } = lane
    const prior = incoming.get(id) ?? completed.get(id)
    // A request ID cannot change its kind or become a release by changing its payload.
    if (!prior && [business, remote, releases].some(other => other.pending.has(id) || other.done.has(id))) {
      return respond(resultFor(command,'rejected','command_conflict'))
    }
    if (prior) {
      if (prior.digest !== digest) return respond(resultFor(command,'rejected','command_conflict'))
      if (completed.has(id)) remember(completed,id,prior,capacity)
      return prior.promise.then(respond)
    }
    if (incoming.size >= lane.limit) return respond(resultFor(command,'unavailable','busy_or_unavailable'))
    const entry = { digest }
    incoming.set(id,entry)
    // Occupy the ID before executing. The approval owner checks and claims without an await.
    entry.promise = (async () => {
      try {
        if (command.origin !== origin) return resultFor(command,command.kind === 'mattie_remote' ? 'rejected' : 'forbidden','origin_mismatch')
        const result = await execute(command, current)
        return resultFor(command,result.status,result.reasonCode,result)
      } catch {
        return resultFor(command,'unavailable','busy_or_unavailable')
      }
    })()
    void entry.promise.then(receipt => {
      if (!current()) return
      incoming.delete(id)
      remember(completed,id,entry,capacity)
      respond(receipt)
    })
  }

  function decide(target) {
    if (!current() || !peer.caps.includes(DECIDE)) return {status:'forbidden',reasonCode:'capability_disabled'}
    if (outgoing.size >= 4 || [...outgoing.values()].some(item => item.taskId === target.taskId)) {
      return {status:'unavailable',reasonCode:'busy_or_unavailable'}
    }
    const id = nonce()
    return new Promise(resolve => {
      const done = outcome => {
        clearTimeout(timer)
        outgoing.delete(id)
        remember(retired,id,target.taskId)
        resolve(outcome)
      }
      const timer = setTimeout(() => done({status:'unconfirmed'}), 8000)
      outgoing.set(id,{ taskId:target.taskId, done })
      send(peer.socket,{ type:'projection.command',protocol:3,direction:'mattie_to_veyra',kind:'veyra_decision',
        commandId:id, origin:target.origin, taskId:target.taskId, revision:target.revision,
        decisionId:target.decisionId, action:target.action })
    })
  }

  return {
    receive, decide,
    receipt(frame) {
      const item = outgoing.get(frame.commandId)
      if (!item) return retired.get(frame.commandId) === frame.taskId
      if (frame.taskId !== item.taskId) return false
      item.done({status:frame.status,reasonCode:frame.reasonCode,revision:frame.revision,taskStatus:frame.taskStatus})
      return true
    },
    dispose() {
      for (const item of outgoing.values()) item.done({status:'unconfirmed'})
      for (const lane of [business,remote,releases]) {
        lane.pending.clear()
        lane.done.clear()
      }
      retired.clear()
    },
  }
}

// A separate noServer group: never a desk subscriber, command target or CLI approval listener.
export function createProjection({ key, capabilities = [READ], collect, onSnapshot, onSession, onCommand, sensitive }) {
  const peers = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: limit })
  const bridgeOrigin = 'mattie:' + randomBytes(8).toString('hex')
  const bridgeEpoch = Date.now()
  const watermarks = new Map()
  let seq = 0
  let active, scheduled, previous
  let closed = false

  function send(socket, frame) {
    const text = JSON.stringify(frame)
    if (socket.readyState !== WebSocket.OPEN) return
    if (Buffer.byteLength(text) > limit) return socket.close(1009)
    if (socket.bufferedAmount > 4 * limit) return socket.terminate()
    socket.send(text, error => { if (error) socket.terminate() })
  }

  function publish() {
    scheduled = undefined
    if (!active || closed) return
    const body = collect()
    const serialized = JSON.stringify(body)
    if (serialized === previous) return
    const frame = { type: 'projection.snapshot', protocol: 3, direction: 'mattie_to_veyra',
      origin: bridgeOrigin, epoch: bridgeEpoch, seq: ++seq, observedAt: new Date().toISOString(), ...body }
    if (!isMattieSnapshot(frame,active.caps)) return active.stop(1008)
    previous = serialized
    send(active.socket, frame)
  }

  function connect(socket) {
    const challenge = { type: 'projection.challenge', protocol: 3, bridgeOrigin, bridgeEpoch,
      bridgeNonce: nonce(), capabilities }
    let ended = false
    let pulse
    let deadline = setTimeout(() => stop(1008), 5_000)
    const peer = { socket, stop }
    function stop(code) {
      if (ended) return
      ended = true
      clearTimeout(deadline)
      clearInterval(pulse)
      peer.commands?.dispose()
      if (active === peer) {
        active = undefined
        previous = undefined
        clearTimeout(scheduled)
        scheduled = undefined
        onSession([])
        onSnapshot(null)
      }
      if (code && socket.readyState === WebSocket.OPEN) socket.close(code)
    }
    function alive() {
      clearTimeout(deadline)
      deadline = setTimeout(() => stop(1008), 25_000)
    }
    function accept(auth) {
      const ready = authenticate(key, challenge, auth)
      if (!ready) return stop(1008)
      const origin = auth.veyraOrigin
      if (active && active.origin !== origin) return stop(4009)
      if (auth.veyraEpoch < Math.max(active?.epoch ?? 0,watermarks.get(origin)?.epoch ?? 0)) return stop(1008)
      active?.stop(1000)
      peer.origin = origin
      peer.epoch = auth.veyraEpoch
      peer.caps = ready.capabilities
      active = peer
      peer.commands = commands(peer,bridgeOrigin,onCommand,send,() =>
        active === peer && !ended && !closed && socket.readyState === WebSocket.OPEN)
      onSession(peer.caps)
      alive()
      pulse = setInterval(() => send(socket, { type: 'projection.ping', protocol: 3, ts: Date.now() }), 10_000)
      send(socket, ready)
      publish()
    }
    socket.on('error', () => stop())
    socket.on('close', () => stop())
    socket.on('message', (bytes, binary) => {
      if (ended || closed || socket.readyState !== WebSocket.OPEN) return
      if (binary) return stop(1008)
      try {
        const frame = readProjectionJSON(bytes)
        if (!peer.origin) return accept(frame)
        if (active !== peer) return stop(1008)
        if (frame.type === 'projection.command' || frame.type === 'projection.receipt') alive()
        if (frame.type === 'projection.ping' || frame.type === 'projection.pong') {
          if (!exact(frame, ['type', 'protocol', 'ts']) || frame.protocol !== 3 || !count(frame.ts)) return stop(1008)
          alive()
          if (frame.type === 'projection.ping') send(socket, { type: 'projection.pong', protocol: 3, ts: frame.ts })
          return
        }
        if (frame.type === 'projection.command') {
          if (!validInboundCommand(frame, peer.caps) ||
              (frame.kind === 'mattie_remote' && frame.op === 'request' && sensitive?.(frame.deviceLabel))) return stop(1008)
          return peer.commands.receive(frame)
        }
        if (frame.type === 'projection.receipt') {
          if (!validVeyraReceipt(frame,peer.caps) || !peer.commands.receipt(frame)) return stop(1008)
          return
        }
        if (!isVeyraSnapshot(frame,peer.caps) || frame.origin !== peer.origin) return stop(1008)
        if (frame.epoch < peer.epoch || !newerThan(frame, watermarks.get(peer.origin))) return
        if (frame.epoch !== peer.epoch) return stop(1008)
        alive()
        watermarks.set(peer.origin, { epoch: frame.epoch, seq: frame.seq })
        // Do not trust free text from the peer as a label, even when it is within the length limit.
        for (const task of frame.tasks) task.displayAlias = 'Veyra · ' + task.taskId.slice(0, 6)
        onSnapshot(frame.availability === 'online' ? frame : null)
      } catch {
        stop(1008)
      }
    })
    send(socket, challenge)
  }

  return {
    decide(target) {
      return active?.commands.decide(target) ?? {status:'unavailable',reasonCode:'busy_or_unavailable'}
    },
    upgrade(req, socket, head, port) {
      const names = req.rawHeaders.filter((_, i) => i % 2 === 0).map(name => name.toLowerCase())
      if (closed || req.url !== projectionPath || req.socket.remoteAddress !== '127.0.0.1' ||
          names.includes('origin') || names.filter(name => name === 'host').length !== 1 ||
          !['127.0.0.1:' + port, 'localhost:' + port].includes(req.headers.host) || peers.clients.size >= 8) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      peers.handleUpgrade(req, socket, head, connect)
    },
    changed() {
      if (!closed && active && !scheduled) scheduled = setTimeout(publish, 16)
    },
    flush() {
      clearTimeout(scheduled)
      publish()
    },
    close() {
      closed = true
      active?.stop(1000)
      clearTimeout(scheduled)
      for (const socket of peers.clients) socket.terminate()
      peers.close()
      watermarks.clear()
      key.fill(0)
    },
  }
}
