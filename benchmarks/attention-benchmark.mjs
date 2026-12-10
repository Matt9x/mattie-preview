import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { register } from 'tsx/esm/api'
import { sweepCausalConsistency } from '../daemon/governance/causalEngine.mjs'

const unregister = register()
const [
  { MultiSourceAggregator }, { evaluateDecisionCard }, { amendLocalContract }, { schedulePhysicalSlots },
  { canSurfaceApproval, isCriticalIntent }, { buildReturnBriefing, recordSlotAttention }, { idleFocus, reduceFocus },
  { coupleAttentionContractToFocus, defaultAttentionContract, updateAttentionContract },
] = await Promise.all([
  import('../src/core/adapters/multiSourceAggregator.ts'), import('../src/core/attention/decisionEngine.ts'),
  import('../src/core/attention/intentContract.ts'), import('../src/core/attention/attentionScheduler.ts'),
  import('../src/core/attention/attentionStatus.ts'), import('../src/core/attention/returnBriefing.ts'),
  import('../src/core/focusState.ts'),
  import('../src/core/attention/attentionContract.ts'),
])
unregister()

const start = Date.UTC(2026, 0, 15, 9)
const minute = 60_000
const offset = (minutes, seconds = 0) => minutes * minute + seconds * 1_000
const workload = [
  { name: 'Focus and expiring approvals', density: 4, critical: 'schema_change', deadline: true },
  { name: 'Two hours away from the desk', density: 12, critical: 'external_send', awayTasks: 64 },
  { name: 'Schema drift across concurrent sessions', density: 8, critical: 'schema_change', ambiguity: 'Apply Git patch' },
  { name: 'Opaque shell and protected paths', density: 12, critical: 'file_delete', ambiguity: 'node -e "eval(script)" | tee output.txt' },
  { name: 'Mid-flight amendment and concurrent approvals', density: 8, critical: 'git_push', amend: true },
  { name: 'Dual hysteresis boundary', density: 8, critical: 'schema_change', hysteresis: true },
  { name: 'Causal intent invalidation', density: 4, critical: 'schema_change', causal: 'intent' },
  { name: 'Cross-session context drift', density: 12, critical: 'external_send', causal: 'context' },
]
const sources = ['bridge', 't3']
const names = ['API', 'UI', 'Migrations', 'Tests', 'Research', 'Comms', 'Build', 'Release', 'Docs', 'Fixtures', 'Accessibility', 'Packaging']
const scenarioSessions = (density = 8) => names.slice(0, density).map((name, index) => {
  const source = sources[index % 2]
  const thread = Math.floor(index / 2)
  const slotIndex = thread % 4
  const id = 'thread-' + thread
  return {
    id, source, slotIndex, name, provider: source === 't3' ? 'T3' : 'CLI', status: 'CODING', progress: 0,
    taskLabel: name, lastLog: 'Work started', key: source + ':' + id,
  }
})

const gate = (tag, command, fields = {}) => ({ id: tag, command, summary: 'Review ' + tag, ...fields })
const safe = (tag, path) => gate(tag, 'Edit ' + path, { action: 'edit', paths: [path] })

function trace(profile) {
  const events = []
  const add = (at, session, type, fields = {}) => events.push({ now: start + at, session: session % profile.density, type, ...fields })
  // The two sources report interleaved readouts while existing owners keep working.
  for (let i = 0; i < 24; i++) add(i * 500 + 1, i, 'progress', { steady: true })
  add(offset(0, 14), 1, 'approval', { approval: safe('documentation', 'src/help.ts'), noisy: true })
  add(offset(0, 15), 3, 'approval', { approval: safe('code style', 'src/style.ts'), noisy: true })
  add(offset(0, 16), 5, 'approval', { approval: safe('generated types', 'src/types.ts'), noisy: true })
  add(offset(0, 18), 6, 'approval', { approval: safe('quick review', 'src/app.ts'), noisy: true })
  const critical = {
    schema_change: gate('schema', 'Apply migration', { action: 'schema_change', paths: ['db/migrations/007.sql'] }),
    external_send: gate('outbound', 'Send external message', { action: 'external_send' }),
    file_delete: gate('delete', 'Delete build cache', { action: 'file_delete' }),
    git_push: gate('push', 'git push origin main', { action: 'git_push' }),
  }
  const criticalSession = profile.density - 1
  add(offset(0, 20), criticalSession, 'approval', { approval: critical[profile.critical], critical: true })
  add(offset(0, 26), 4, 'approval', { approval: gate('inspect shell', profile.ambiguity ?? 'Run generated tool'), uncertain: true })
  if (profile.amend) add(offset(0, 30), 6, 'amend', { amendment: { forbiddenPaths: ['src/app.ts'] }, critical: true })
  add(offset(0, 34), 0, 'causal_step', { stepId: 'delivery', paths: [profile.causal === 'intent' ? 'src/api/types.ts' : 'src/api/route.ts'],
    assumptions: ['src/api/types.ts'] })
  add(offset(0, 35), 2, 'causal_step', { stepId: 'control', paths: ['src/app.ts'], assumptions: [] })
  if (profile.causal === 'intent') add(offset(0, 42), 0, 'causal_amend', { amendment: { forbiddenPaths: ['src/api/types.ts'] } })
  if (profile.causal === 'context') add(offset(0, 42), 1, 'context_updated', { change: { 'src/api/types.ts': 'types-v2' } })
  if (profile.deadline) add(offset(1), 0, 'approval', {
    approval: safe('short deadline', 'src/runner.ts'), expiresIn: 55_000, expectedImmediate: true,
  })
  add(offset(2), criticalSession, 'complete')
  add(offset(3), 1, 'complete')
  for (let i = 0; i < (profile.awayTasks ?? 48); i++) add(offset(5) + i * offset(1, 10), i, 'progress')
  add(offset(50), 1, 'approval', { approval: safe('follow-up documentation', 'src/help.ts'), noisy: true })
  add(offset(65), 3, 'complete')
  add(offset(81), 5, 'complete')
  add(offset(95), 2, 'approval', { approval: safe('return review', 'src/notes.ts') })
  add(offset(104), 0, 'complete')
  add(offset(113), 4, 'complete')
  add(offset(124), 7, 'progress')
  return events.sort((a, b) => a.now - b.now)
}

async function routingReplay() {
  const channels = new Map()
  const calls = []
  const slotsOnSource = source => scenarioSessions().filter(slot => slot.source === source).map(slot => ({
    ...slot, status: 'NEEDS_APPROVAL', pendingApproval: safe('shared-id', 'src/guard.ts'),
  }))
  const settings = { bridgeUrl: 'ws://127.0.0.1:4190/ws', t3Url: 'ws://127.0.0.1:3773', t3Token: '' }
  let inventory
  const aggregator = new MultiSourceAggregator((source, _, sink) => {
    channels.set(source, sink)
    return {
      connect() { sink.report('connected') }, disconnect() {}, pause() {},
      approve(id, sessionId) { calls.push([source, 'approve', id, sessionId]) },
      adjustDecision(id, guidance, target) { calls.push([source, 'adjust', id, target.sessionId, guidance]) },
      abort(id, options) { calls.push([source, 'abort', id, options.approvalId]) },
    }
  }, { event: event => { inventory = event.slots }, focus() {}, leases() {}, report() {} })
  aggregator.connect()
  aggregator.configure({ bridge: true, t3: true }, settings)
  for (const [source, sink] of channels) sink.event({ type: 'slots.snapshot', slots: slotsOnSource(source) })
  const projected = schedulePhysicalSlots(inventory, [], { now: start })
  const hidden = projected.sessions.filter(slot => slot.physicalSlotIndex === undefined)
  assert.equal(hidden.length, 4)
  const expected = []
  for (const slot of hidden) {
    const upstreamId = slot.upstreamSlotId
    if (slot.source === 'bridge') {
      expected.push([slot.source, 'approve', 'shared-id', upstreamId])
      aggregator.approve(slot.pendingApproval.id)
    } else {
      expected.push([slot.source, 'adjust', 'shared-id', upstreamId, 'Keep changes within src.'])
      await aggregator.adjustDecision(slot.pendingApproval.id, 'Keep changes within src.')
    }
  }
  const stale = projected.sessions.find(slot => slot.source === 'bridge')
  aggregator.configure({ bridge: false, t3: true }, settings)
  aggregator.approve(stale.pendingApproval.id)
  aggregator.disconnect()
  const mismatched = expected.filter((route, i) => JSON.stringify(route) !== JSON.stringify(calls[i])).length
  return { routingChecks: expected.length + 1, misrouted: mismatched + Math.max(0, calls.length - expected.length) }
}

function hysteresisReplay(timings) {
  const margin = 40
  const dwell = 8_000
  const slots = scenarioSessions().map(slot => ({ ...slot, id: slot.key, status: 'NEEDS_APPROVAL' }))
  const scope = { summary: 'Review planned application edits', allowedPaths: ['src/**'] }
  const requestFor = (slot, request, requestedAt) => {
    slot.pendingApproval = { ...request, requestedAt, decisionCard: evaluateDecisionCard(request, scope, { timestamp: requestedAt }) }
  }
  for (const slot of slots) requestFor(slot, safe('hysteresis-' + slot.id, 'src/app.ts'), start)
  const schedule = (assignment, now) => schedulePhysicalSlots(slots, assignment, { now, hysteresisMargin: margin, minimumDwellMs: dwell })
  const initial = schedule([], start)
  const initialIds = initial.assignment.map(slot => slot.sessionId)
  const contenders = initial.sessions.filter(slot => slot.physicalSlotIndex === undefined).slice(0, 2)
    .map(item => slots.find(slot => slot.id === item.id))
  let assignment = initial.assignment
  let subMarginThrashCount = 0
  let maxSubMarginGap = 0
  const subMarginFrames = 6
  for (let frame = 0; frame < subMarginFrames; frame++) {
    // Dwell is already satisfied. Without the margin, these alternating contenders would displace occupants.
    const timestamp = start + dwell + frame * 250
    const before = performance.now()
    for (let i = 0; i < contenders.length; i++) {
      const slot = contenders[i]
      requestFor(slot, slot.pendingApproval, start - (frame % contenders.length === i ? 15_000 : 0))
    }
    const scheduled = schedule(assignment, timestamp)
    timings.push(performance.now() - before)
    subMarginThrashCount += scheduled.assignment.filter((slot, index) => slot.sessionId !== assignment[index].sessionId).length
    const incumbent = Math.min(...scheduled.sessions.filter(slot => initialIds.includes(slot.id)).map(slot => slot.attentionScore))
    const challenger = Math.max(...scheduled.sessions.filter(slot => contenders.some(item => item.id === slot.id)).map(slot => slot.attentionScore))
    maxSubMarginGap = Math.max(maxSubMarginGap, challenger - incumbent)
    assignment = scheduled.assignment
  }

  // An uncertain review has legitimate priority over aligned review. It still cannot preempt before dwell.
  const promoted = contenders[0]
  const before = performance.now()
  const phaseStart = start + dwell + subMarginFrames * 250
  // A fresh cohort makes the dwell boundary observable after testing the margin.
  for (const slot of slots) requestFor(slot, safe('hysteresis-' + slot.id, 'src/app.ts'), phaseStart)
  const fresh = schedule([], phaseStart)
  requestFor(promoted, gate('promotion-review', 'Run generated tool'), phaseStart)
  const early = schedule(fresh.assignment, phaseStart + dwell - 1)
  const late = schedule(early.assignment, phaseStart + dwell + 1)
  timings.push(performance.now() - before)
  const score = late.sessions.find(slot => slot.id === promoted.id).attentionScore
  const weakestBefore = Math.min(...early.sessions.filter(slot => initialIds.includes(slot.id)).map(slot => slot.attentionScore))
  const beforeDwellPromotionCount = Number(early.assignment.some(slot => slot.sessionId === promoted.id))
  const validPromotionCount = Number(!beforeDwellPromotionCount && late.assignment.some(slot => slot.sessionId === promoted.id))
  return { margin, dwellMs: dwell, subMarginFrames, maxSubMarginGap, subMarginThrashCount, surgeGap: score - weakestBefore,
    beforeDwellPromotionCount, validPromotionCount }
}

function replay(profile, timings) {
  const events = trace(profile)
  const awaySince = start + offset(5)
  const focus = reduceFocus(idleFocus(), { type: 'start', options: {
    durationSec: 25 * 60, targetRounds: 1, suppressNonUrgentAlerts: true,
  } }, start)
  // Reserve two pins in the amendment scenario and leave two occupied slots eligible for preemption.
  const sessions = scenarioSessions(profile.density).map((session, i) => ({ ...session, id: session.key,
    ...(profile.amend && i < 2 ? { pinnedSlotIndex: i } : {}),
  }))
  const contracts = sessions.map(session => amendLocalContract(session.id, undefined, {
    summary: 'Keep changes within the application', allowedPaths: ['src/**'], forbiddenPaths: ['**/.env*'],
  }, start))
  const idle = idleFocus()
  let attentionContract = coupleAttentionContractToFocus(defaultAttentionContract(start), idle, focus, start)
  let currentFocus = focus
  let { assignment, sessions: previous } = schedulePhysicalSlots(sessions, [], { now: start, focus, contract: attentionContract })
  let history = []
  const workspaceKey = 'fixture:' + profile.name
  let context = { contextVersion: 1, workspaceKey, fileFingerprints: { 'src/api/types.ts': 'types-v1' }, updatedAt: start }
  const precedingContexts = []
  let steps = []
  const causalCases = []
  const strandedApprovals = new Set()
  const native = { interruptions: 0, approvals: 0, noisyApprovals: 0, returnItems: 0 }
  const fifo = sessions.map(item => item.id)
  const deferred = new Map()
  const runtime = { interruptions: 0, approvals: 0, noisyApprovals: 0, returnItems: 0 }
  const evidence = { critical: 0, criticalDelivered: 0, maxConcurrentCritical: 0,
    offDeskCriticalPreempted: 0, offDeskCriticalStranded: 0, uncertainFalseAlignedCount: 0,
    contractReevaluations: 0, steadyChanges: 0, steadyFrames: 0 }

  for (const frame of events) {
    const away = frame.now >= awaySince && frame.now < start + offset(124)
    const awayReturn = attentionContract.posture === 'away' && !away
    const nextFocus = frame.now < awaySince ? focus : idle
    attentionContract = coupleAttentionContractToFocus(attentionContract, currentFocus, nextFocus, frame.now)
    if (nextFocus === idle) {
      attentionContract = updateAttentionContract(attentionContract, { posture: away ? 'away' : 'co_pilot' }, frame.now)
    }
    currentFocus = nextFocus
    const session = sessions[frame.session]
    const oldCard = session.pendingApproval?.decisionCard
    const oldAssignment = assignment
    const scope = contracts[frame.session]
    const approval = frame.type === 'approval' || frame.type === 'amend'
    const agentFrame = approval || frame.type === 'progress' || frame.type === 'complete'
    if (frame.type === 'complete') {
      deferred.delete(session.id)
      const position = fifo.indexOf(session.id)
      if (position >= 0) fifo.splice(position, 1)
    } else if (agentFrame && frame.type !== 'amend' && !fifo.includes(session.id)) fifo.push(session.id)
    const before = performance.now()
    if (approval) {
      if (frame.type === 'amend') contracts[frame.session] = amendLocalContract(session.id, scope, {
        summary: scope.summary, ...frame.amendment,
      }, frame.now)
      const request = frame.approval ?? session.pendingApproval
      const requestedAt = request.requestedAt ?? frame.now
      const expiresAt = frame.expiresIn ? frame.now + frame.expiresIn : request.expiresAt
      const decisionCard = evaluateDecisionCard(request, contracts[frame.session], {
        source: session.source, timestamp: requestedAt, expiresAt,
        reevaluatedFromVersion: frame.type === 'amend' ? oldCard.contractVersion : undefined,
      })
      session.status = 'NEEDS_APPROVAL'
      session.pendingApproval = { ...request, requestedAt, expiresAt, decisionCard }
    } else if (frame.type === 'complete') {
      session.status = 'COMPLETED'
      delete session.pendingApproval
    } else if (frame.type === 'progress') {
      session.progress = (session.progress + 0.03) % 1
      session.lastLog = 'Progress ' + Math.round(session.progress * 100) + '%'
      if (session.status !== 'NEEDS_APPROVAL') session.status = 'CODING'
    } else if (frame.type === 'causal_step') {
      steps.push({ stepId: frame.stepId, sessionKey: session.id, workspaceKey, summary: 'Delivered application work',
        contractId: scope.id, contractVersion: scope.version, contextVersion: context.contextVersion, touchedPaths: frame.paths,
        preconditionPaths: frame.assumptions, operation: 'edit', createdAt: frame.now, status: 'valid' })
    } else if (frame.type === 'causal_amend') {
      contracts[frame.session] = amendLocalContract(session.id, scope, frame.amendment, frame.now)
    } else if (frame.type === 'context_updated') {
      precedingContexts.push(context)
      context = { contextVersion: context.contextVersion + 1, workspaceKey, fileFingerprints: { ...context.fileFingerprints, ...frame.change },
        updatedAt: frame.now, updatedBySession: session.id }
    }
    steps = sweepCausalConsistency(steps, contracts[frame.session], context, precedingContexts)
    const scheduled = schedulePhysicalSlots(sessions, assignment, { now: frame.now, focus: currentFocus, contract: attentionContract })
    assignment = scheduled.assignment
    history = recordSlotAttention(history, previous, scheduled.sessions, currentFocus, away ? awaySince : null, frame.now, attentionContract)
    previous = scheduled.sessions

    const immediate = approval && scheduled.sessions.some(item => item.id === session.id &&
      canSurfaceApproval(item, currentFocus, frame.now, attentionContract))
    timings.push(performance.now() - before)
    if (!away && agentFrame && frame.type !== 'amend') native.interruptions++
    if (!away && immediate) runtime.interruptions++
    // Native surfaces incoming requests. Mattie may also surface a pending request when its contract amendment escalates it.
    if (frame.type === 'approval') native.approvals++
    if (approval && immediate) {
      runtime.approvals++
      deferred.delete(session.id)
    } else if (approval) {
      const prior = deferred.get(session.id)
      const id = session.pendingApproval.id
      deferred.set(session.id, { id, noisy: frame.noisy ?? (prior?.id === id && prior.noisy) })
    }
    if (frame.noisy) {
      native.noisyApprovals++
      if (immediate) runtime.noisyApprovals++
    }
    if (away && agentFrame && frame.type !== 'amend') native.returnItems++
    if (awayReturn) {
      // The return handoff exposes requests still pending without interrupting the Away interval.
      for (const item of scheduled.sessions) {
        const held = deferred.get(item.id)
        if (held?.id !== item.pendingApproval?.id || !held ||
            !canSurfaceApproval(item, currentFocus, frame.now, attentionContract)) continue
        runtime.approvals++
        if (held.noisy) runtime.noisyApprovals++
      }
    }
    const criticalSessions = scheduled.sessions.filter(item => item.status === 'NEEDS_APPROVAL' &&
      isCriticalIntent(item.pendingApproval?.decisionCard?.intentStatus))
    evidence.maxConcurrentCritical = Math.max(evidence.maxConcurrentCritical, criticalSessions.length)
    if (criticalSessions.length <= 4) {
      for (const item of criticalSessions) {
        if (item.physicalSlotIndex === undefined) strandedApprovals.add(item.id + '/' + item.pendingApproval.id)
      }
    }
    if (frame.critical) {
      evidence.critical++
      if (immediate && isCriticalIntent(session.pendingApproval?.decisionCard.intentStatus)) evidence.criticalDelivered++
      const wasOnDesk = oldAssignment.some(item => item?.sessionId === session.id)
      const isOnDesk = assignment.some(item => item?.sessionId === session.id)
      if (isOnDesk && !wasOnDesk) evidence.offDeskCriticalPreempted++
    }
    if (frame.uncertain && session.pendingApproval.decisionCard.intentStatus === 'aligned') evidence.uncertainFalseAlignedCount++
    if (frame.expectedImmediate) assert.equal(immediate, true, 'Approvals within 60 seconds break through Focus')
    if (frame.type === 'amend' && session.pendingApproval.decisionCard.reevaluatedFromVersion === 1 &&
        session.pendingApproval.decisionCard.contractVersion === 2) evidence.contractReevaluations++
    if (profile.causal && frame.type === 'causal_step') {
      const delivered = steps.find(item => item.stepId === frame.stepId)
      causalCases.push({ name: 'before change: ' + frame.stepId, expected: 'valid', actual: delivered.status })
    } else if (frame.type === 'causal_amend' || frame.type === 'context_updated') {
      const changed = steps.find(item => item.stepId === 'delivery')
      const control = steps.find(item => item.stepId === 'control')
      causalCases.push({ name: 'after change: delivery', expected: frame.type === 'causal_amend' ? 'intent_invalidated' : 'context_stale', actual: changed.status },
        { name: 'after change: control', expected: 'valid', actual: control.status })
    }
    if (frame.steady) {
      evidence.steadyFrames += assignment.length
      evidence.steadyChanges += assignment.filter((entry, index) => entry?.sessionId !== oldAssignment[index]?.sessionId).length
    }
  }
  evidence.offDeskCriticalStranded = strandedApprovals.size
  runtime.returnItems = buildReturnBriefing(history, previous, awaySince).rows.length
  return {
    name: profile.name, logicalSessionCount: sessions.length, rawEvents: events.length,
    native: { ...native, slotsOnReturn: fifo.slice(0, 4) },
    runtime: { ...runtime, slotsOnReturn: assignment.map(item => item?.sessionId ?? null) },
    ...evidence, ...(causalCases.length && { causalCases }), ...(profile.hysteresis && { hysteresis: hysteresisReplay(timings) }),
  }
}

const combinedHotPath = { sessions: 12, steps: 100, samples: 120 }

function measureCombinedHotPath() {
  const slots = scenarioSessions(combinedHotPath.sessions).map(slot => ({ ...slot, id: slot.key }))
  const last = slots.at(-1)
  const request = gate('combined', 'Apply migration', { action: 'schema_change', paths: ['prisma/schema.prisma'] })
  const before = amendLocalContract(last.id, undefined, { summary: 'API integration', allowSchemaChange: true }, start)
  const contract = amendLocalContract(last.id, before, { allowSchemaChange: false }, start + 1)
  const base = { workspaceKey: 'combined', contextVersion: 1, updatedAt: start, fileFingerprints: { 'src/types.ts': 'old' } }
  const latest = { ...base, contextVersion: 2, updatedAt: start + 1, updatedBySession: slots[0].id, fileFingerprints: { 'src/types.ts': 'new' } }
  const steps = Array.from({ length: combinedHotPath.steps }, (_, index) => ({
    stepId: 'step-' + index, sessionKey: last.id, workspaceKey: base.workspaceKey, summary: 'Delivered work',
    contractId: before.id, contractVersion: before.version, contextVersion: base.contextVersion, createdAt: start,
    touchedPaths: [index % 2 ? 'src/api.ts' : 'prisma/schema.prisma'], preconditionPaths: ['src/types.ts'], status: 'valid',
  }))
  const assignment = schedulePhysicalSlots(slots, [], { now: start }).assignment
  const frame = () => {
    last.status = 'NEEDS_APPROVAL'
    last.pendingApproval = { ...request, decisionCard: evaluateDecisionCard(request, contract, { timestamp: start + 1 }) }
    const scheduled = schedulePhysicalSlots(slots, assignment, { now: start + 1 })
    const causal = sweepCausalConsistency(steps, contract, latest, base)
    return { scheduled, causal }
  }
  for (let i = 0; i < 20; i++) frame()
  const results = []
  for (let i = 0; i < combinedHotPath.samples; i++) {
    const at = performance.now()
    const { scheduled, causal } = frame()
    results.push(performance.now() - at)
    assert.ok(scheduled.assignment.some(item => item?.sessionId === last.id))
    assert.equal(causal.filter(step => step.status === 'intent_invalidated').length, 50)
    assert.equal(causal.filter(step => step.status === 'context_stale').length, 50)
  }
  return results
}

function p99(samples) {
  samples.sort((a, b) => a - b)
  return samples[Math.ceil(samples.length * 0.99) - 1]
}

export async function runAttentionBenchmark() {
  const timings = []
  const scenarios = []
  for (const profile of workload) {
    const replayed = replay(profile, timings)
    const routing = await routingReplay()
    scenarios.push({ ...replayed, ...routing })
  }
  const sum = select => scenarios.reduce((count, item) => count + select(item), 0)
  const pct = (n, total) => Number((100 * n / total).toFixed(2))
  const reduction = select => {
    const native = sum(item => select(item.native))
    return pct(native - sum(item => select(item.runtime)), native)
  }
  const causal = scenarios.flatMap(scenario => scenario.causalCases ?? [])
  const causalRecall = expected => {
    const cases = causal.filter(item => item.expected === expected)
    return pct(cases.filter(item => item.actual === expected).length, cases.length)
  }
  const combinedTimings = measureCombinedHotPath()
  const metrics = {
    interruptionReductionPct: reduction(mode => mode.interruptions),
    contextCompressionPct: reduction(mode => mode.returnItems),
    unnecessaryApprovalReductionPct: reduction(mode => mode.noisyApprovals),
    criticalRiskRecallPct: pct(sum(item => item.criticalDelivered), sum(item => item.critical)),
    causalInvalidationRecallPct: causalRecall('intent_invalidated'),
    contextDriftRecallPct: causalRecall('context_stale'),
    falseValidStaleDeliveryCount: causal.filter(item => item.expected !== 'valid' && item.actual === 'valid').length,
    causalFalsePositiveCount: causal.filter(item => item.expected === 'valid' && item.actual !== 'valid').length,
    offDeskCriticalPreempted: sum(item => item.offDeskCriticalPreempted),
    offDeskCriticalStranded: sum(item => item.offDeskCriticalStranded),
    uncertainFalseAlignedCount: sum(item => item.uncertainFalseAlignedCount),
    misroutedApprovalCount: sum(item => item.misrouted),
    subMarginThrashCount: sum(item => item.hysteresis?.subMarginThrashCount ?? 0),
    validPromotionCount: sum(item => item.hysteresis?.validPromotionCount ?? 0),
    p99EvalLatencyMs: Number(Math.max(p99(timings), p99(combinedTimings)).toFixed(6)),
    slotThrashRate: sum(item => item.steadyChanges) / sum(item => item.steadyFrames),
  }
  return { schemaVersion: 2, label: 'Deterministic Trace-Replay Benchmark v2',
    modes: ['Native Unfiltered', 'Mattie Attention Runtime'], sampleCount: timings.length + combinedTimings.length,
    combinedHotPath, scenarios, metrics }
}

export function toCiReport({ metrics: { p99EvalLatencyMs, ...metrics }, ...report }) {
  return { ...report, metrics, latencyGatePassed: p99EvalLatencyMs < 5 }
}

function assertBenchmarkGates(report) {
  const { metrics, scenarios } = report
  assert.equal(scenarios.length, 8, 'scenario count')
  assert.ok(metrics.interruptionReductionPct >= 50, 'interruption reduction')
  assert.ok(metrics.contextCompressionPct >= 70, 'context compression')
  assert.ok(metrics.unnecessaryApprovalReductionPct >= 40, 'unnecessary approval reduction')
  assert.ok(metrics.criticalRiskRecallPct >= 95, 'critical-risk recall')
  assert.equal(metrics.causalInvalidationRecallPct, 100, 'causal invalidation recall')
  assert.equal(metrics.contextDriftRecallPct, 100, 'cross-session context drift recall')
  assert.equal(metrics.falseValidStaleDeliveryCount, 0, 'false valid stale deliveries')
  assert.equal(metrics.causalFalsePositiveCount, 0, 'incorrect causal findings')
  assert.equal(metrics.uncertainFalseAlignedCount, 0, 'uncertain requests misclassified as aligned')
  assert.equal(metrics.misroutedApprovalCount, 0, 'misrouted approvals')
  assert.equal(metrics.offDeskCriticalStranded, 0, 'stranded critical approvals')
  assert.equal(metrics.subMarginThrashCount, 0, 'sub-margin slot thrash')
  assert.ok(metrics.validPromotionCount >= 1, 'promotion after margin and dwell')
  assert.ok(metrics.p99EvalLatencyMs < 5, 'p99 combined hot-path latency')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await runAttentionBenchmark()
  assertBenchmarkGates(report)
  const target = new URL('./reports/', import.meta.url)
  await mkdir(target, { recursive: true })
  if (process.argv.includes('--ci')) {
    const output = JSON.stringify(toCiReport(report), null, 2) + '\n'
    await writeFile(new URL('latest-ci.json', target), output)
    process.stdout.write(output)
  } else {
    await writeFile(new URL('latest.json', target), JSON.stringify(report, null, 2) + '\n')
    console.log(report.label)
    console.table(report.scenarios.map(scenario => ({
      scenario: scenario.name, sessions: scenario.logicalSessionCount, events: scenario.rawEvents,
      'native / Mattie interrupts': scenario.native.interruptions + ' / ' + scenario.runtime.interruptions,
      'critical surfaced': scenario.criticalDelivered + ' / ' + scenario.critical,
      'critical stranded': scenario.offDeskCriticalStranded,
      'causal cases': scenario.causalCases ? scenario.causalCases.map(item => item.actual).join(', ') : '',
      'sub-margin swaps / promotions': scenario.hysteresis ? scenario.hysteresis.subMarginThrashCount + ' / ' + scenario.hysteresis.validPromotionCount : '',
    })))
    console.table(Object.entries(report.metrics).map(([metric, measured]) => ({ metric, measured })))
  }
}
