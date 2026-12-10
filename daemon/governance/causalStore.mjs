import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { planningError, readPlanningJson, serialPlanningWork, writePlanningJson } from '../planning/persistence.mjs'
import { rescopeExecutionStep, sweepCausalConsistency } from './causalEngine.mjs'

const capacity = 500
const statuses = ['valid', 'intent_invalidated', 'context_stale', 'rescoped', 'rolled_back']
const auditTypes = new Set(['causal_invalidated', 'context_drifted', 'causal_rescoped', 'causal_rolled_back'])
const problematic = step => step?.status === 'intent_invalidated' || step?.status === 'context_stale'
const identity = step => [step.sessionKey, step.workspaceKey, step.contractId, step.contractVersion,
  step.contextVersion, step.status, step.invalidatedByContractVersion, step.invalidatedByContextVersion]

function isSaved(value) {
  return Number.isSafeInteger(value?.revision) && value.revision >= 0 && Array.isArray(value.steps) &&
    value.steps.length <= capacity && value.steps.every(step => typeof step?.stepId === 'string' &&
      typeof step.sessionKey === 'string' && typeof step.workspaceKey === 'string' && statuses.includes(step.status)) &&
    Array.isArray(value.snapshots) && value.snapshots.every(snapshot => typeof snapshot?.workspaceKey === 'string' &&
      Number.isSafeInteger(snapshot.contextVersion) && snapshot.fileFingerprints && typeof snapshot.fileFingerprints === 'object') &&
    (value.pendingEvents === undefined || Array.isArray(value.pendingEvents) && value.pendingEvents.length <= capacity &&
      value.pendingEvents.every(event => typeof event?.id === 'string' && auditTypes.has(event.type) && Number.isFinite(event.timestamp)))
}

function causeEvents(before, after, timestamp) {
  return after.flatMap(step => {
    const previous = before.get(step.stepId)
    if (step.status === 'intent_invalidated' && (previous?.status !== step.status ||
        previous.invalidatedByContractVersion !== step.invalidatedByContractVersion)) {
      return [governanceEvent('causal_invalidated', step, timestamp)]
    }
    if (step.status === 'context_stale' && previous?.status !== step.status) {
      return [governanceEvent('context_drifted', step, timestamp)]
    }
    return []
  })
}

function governanceEvent(type, step, timestamp) {
  const count = type === 'causal_invalidated' ? step.invalidatedByContractVersion :
    type === 'context_drifted' ? step.invalidatedByContextVersion : timestamp
  return {
    id: `causal:${type}:${step.stepId}:${count ?? 0}`, type, timestamp, sessionKey: step.sessionKey,
    stepId: step.stepId, summary: (type === 'causal_invalidated' || type === 'context_drifted' ? step.causalReason : step.resolutionNote) ?? step.summary,
    contractVersion: step.invalidatedByContractVersion ?? step.contractVersion,
    status: step.status, source: 'bridge',
  }
}

function contextHistory(snapshots, workspaceKey) {
  return snapshots.filter(snapshot => snapshot.workspaceKey === workspaceKey)
}

function retainSnapshots(snapshots, steps) {
  const baseline = new Set()
  for (const step of steps) {
    if (step.status === 'rolled_back') continue
    const accepted = step.rescopedForContextVersion ?? step.contextVersion
    baseline.add(JSON.stringify([step.workspaceKey, accepted]))
  }
  const recent = new Set(snapshots.slice(-capacity))
  return snapshots.filter(snapshot => recent.has(snapshot) || baseline.has(JSON.stringify([snapshot.workspaceKey, snapshot.contextVersion])))
}

export async function openCausalStore(directory, { now = Date.now, getContract, appendEvent }) {
  const file = join(directory, 'causal-state.json')
  let state = await readPlanningJson(file, { revision: 0, steps: [], snapshots: [] }, isSaved)
  state.pendingEvents ??= []
  const work = serialPlanningWork()

  function snapshot() {
    const { pendingEvents, ...visible } = state
    const counts = Object.fromEntries(statuses.map(status => [status, 0]))
    for (const step of state.steps) counts[step.status]++
    return { ...structuredClone(visible), counts }
  }

  async function flushEvents() {
    if (!state.pendingEvents.length) return false
    // Keep events until the ledger has acknowledged them. It deduplicates by stable event ID.
    for (const event of state.pendingEvents) await appendEvent(event)
    const next = { ...state, pendingEvents: [] }
    await writePlanningJson(file, next)
    state = next
    return true
  }

  async function commit(steps, snapshots, events = [], actor) {
    if (steps === state.steps && snapshots === state.snapshots) return { changed: false }
    await flushEvents()
    const retainedSteps = steps.slice(-capacity)
    const next = { revision: state.revision + 1, steps: retainedSteps, snapshots: retainSnapshots(snapshots, retainedSteps),
      pendingEvents: actor ? events.map(event => ({ ...event, actor })) : events }
    await writePlanningJson(file, next)
    state = next
    return { changed: true }
  }

  function sweepWorkspaces(steps, snapshots, relevant) {
    const sessions = new Map()
    for (const step of steps) {
      if (!relevant(step)) continue
      const key = JSON.stringify([step.workspaceKey, step.sessionKey])
      const group = sessions.get(key) ?? []
      group.push(step)
      sessions.set(key, group)
    }
    const replacements = new Map()
    for (const group of sessions.values()) {
      const versioned = contextHistory(snapshots, group[0].workspaceKey)
      const next = sweepCausalConsistency(group, getContract(group[0].sessionKey), versioned.at(-1), versioned)
      next.forEach((step, index) => { if (step !== group[index]) replacements.set(step.stepId, step) })
    }
    return replacements.size ? steps.map(step => replacements.get(step.stepId) ?? step) : steps
  }

  function commitSweep(steps) {
    if (steps.every((step, index) => step === state.steps[index])) return { changed: false }
    return commit(steps, state.snapshots, causeEvents(new Map(state.steps.map(step => [step.stepId, step])), steps, now()))
  }

  return {
    snapshot,
    getStep(id) { return structuredClone(state.steps.find(step => step.stepId === id)) },
    settle: work.settle,
    flushEvents: () => work.run(flushEvents),
    reconcile() {
      return work.run(() => commitSweep(sweepWorkspaces(state.steps, state.snapshots, () => true)))
    },
    recordCompleted(input) {
      return work.run(async () => {
        const id = input.stepId ?? randomUUID()
        const previous = state.steps.find(step => step.stepId === id)
        if (previous) {
          if (previous.sessionKey !== input.sessionKey || previous.workspaceKey !== input.workspaceKey) {
            throw planningError('This execution step belongs to another session or workspace.', 409)
          }
          return { changed: false, step: structuredClone(previous) }
        }
        const contract = getContract(input.sessionKey)
        const history = contextHistory(state.snapshots, input.workspaceKey)
        const latest = history.at(-1)
        const knownContext = input.contextVersion === undefined || (input.contextVersion === 0 ? !latest :
          history.some(snapshot => snapshot.contextVersion === input.contextVersion))
        if (input.contractVersion !== undefined && input.contractVersion > (contract?.version ?? 0) || !knownContext) {
          throw planningError('The execution step references a version the Bridge has not observed.', 409)
        }
        const timestamp = now()
        const step = {
          stepId: id, sessionKey: input.sessionKey, workspaceKey: input.workspaceKey, summary: input.summary,
          contractId: contract?.id ?? '', contractVersion: input.contractVersion ?? contract?.version ?? 0,
          contextVersion: input.contextVersion ?? latest?.contextVersion ?? 0,
          touchedPaths: [...input.touchedPaths], preconditionPaths: [...input.preconditionPaths],
          ...(input.baseCommit && { baseCommit: input.baseCommit }), ...(input.completedHead && { completedHead:input.completedHead }),
          ...(input.operation && { operation: input.operation }),
          ...(input.workspaceBinding && { workspaceBinding: input.workspaceBinding }),
          createdAt: timestamp, status: 'valid',
        }
        const [current] = sweepCausalConsistency([step], contract, latest, history, { validateCurrentIntent:true })
        const result = await commit([...state.steps, current], state.snapshots,
          causeEvents(new Map([[id, step]]), [current], timestamp), input.source)
        return { ...result, step: structuredClone(current) }
      })
    },
    recordContext(input) {
      return work.run(async () => {
        const previous = contextHistory(state.snapshots, input.workspaceKey).at(-1)
        const contextVersion = input.contextVersion ?? (previous?.contextVersion ?? 0) + 1
        if (contextVersion <= (previous?.contextVersion ?? 0)) {
          const matches = previous?.contextVersion === contextVersion &&
            previous.updatedBySession === input.updatedBySession &&
            (input.gitHead === undefined || input.gitHead === previous.gitHead) &&
            Object.entries(input.fileFingerprints).every(([name, fingerprint]) => previous.fileFingerprints[name] === fingerprint)
          if (!matches) throw planningError('This context version has already been recorded.', 409)
          return { changed: false, context: structuredClone(previous) }
        }
        const timestamp = now()
        const fingerprints = { ...previous?.fileFingerprints, ...input.fileFingerprints }
        if (Object.keys(fingerprints).length > 4096) throw planningError('This context has too many file fingerprints.', 413)
        const context = { contextVersion, workspaceKey: input.workspaceKey, updatedAt: timestamp,
          fileFingerprints: fingerprints,
          ...(input.gitHead ?? previous?.gitHead ? { gitHead: input.gitHead ?? previous.gitHead } : {}),
          ...(input.updatedBySession && { updatedBySession: input.updatedBySession }), ...(input.reason && { reason: input.reason }),
        }
        const snapshots = [...state.snapshots, context]
        const steps = sweepWorkspaces(state.steps, snapshots, step => step.workspaceKey === context.workspaceKey)
        const result = await commit(steps, snapshots, causeEvents(new Map(state.steps.map(step => [step.stepId, step])), steps, timestamp), input.source)
        return { ...result, context: structuredClone(context) }
      })
    },
    amendContract(contract) {
      return work.run(() => commitSweep(sweepCausalConsistency(state.steps, contract)))
    },
    rescope(id, note) {
      return work.run(async () => {
        const step = state.steps.find(step => step.stepId === id)
        if (!step) throw planningError('This execution step is no longer recorded.', 404)
        const timestamp = now()
        const updated = rescopeExecutionStep(step, getContract(step.sessionKey), contextHistory(state.snapshots, step.workspaceKey).at(-1), note, timestamp)
        if (!updated) throw planningError('Only an invalidated or stale execution step can be re-scoped.', 409)
        return commit(state.steps.map(item => item === step ? updated : item), state.snapshots,
          [governanceEvent('causal_rescoped', updated, timestamp)])
      })
    },
    rollback(approvedStep, execute) {
      return work.run(async () => {
        const step = state.steps.find(step => step.stepId === approvedStep.stepId)
        if (!problematic(step) || JSON.stringify(identity(step)) !== JSON.stringify(identity(approvedStep))) {
          throw planningError('This execution step changed after the rollback was planned.', 409)
        }
        await flushEvents()
        const updated = await execute(structuredClone(step))
        return commit(state.steps.map(item => item === step ? updated : item), state.snapshots,
          [governanceEvent('causal_rolled_back', updated, updated.resolvedAt)])
      })
    },
  }
}
