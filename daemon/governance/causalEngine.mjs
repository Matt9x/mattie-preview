import { compileIntentPathRules, isSchemaPath, readIntentPathViolation } from '../attention/decisionEvaluator.mjs'

function ownsContract(step, contract) {
  return contract && step.sessionKey === contract.sessionKey && (!step.contractId || step.contractId === contract.id)
}

function intentViolation(step, contract, rules) {
  const paths = step.touchedPaths
  for (const path of paths) {
    switch (readIntentPathViolation(path, rules)) {
      case 'forbidden': return 'forbidden path: ' + path
      case 'outside_scope': return 'allowed path scope: ' + path
      case 'outside_workspace': return 'workspace boundary: ' + path
      case 'protected_file': return 'protected file restriction'
    }
  }
  if (!contract.allowSchemaChange && (step.operation === 'schema_change' || paths.some(isSchemaPath))) return 'the restriction on schema changes'
  if (!contract.allowExternalSend && (step.operation === 'external_send' || step.operation === 'email_send')) return 'the restriction on external sends'
  if (!contract.allowGitPush && step.operation === 'git_push') return 'the restriction on Git pushes'
}

function contextChanges(latest, history) {
  const snapshotsByVersion = new Map()
  for (const snapshot of Array.isArray(history) ? history : history ? [history] : []) {
    if (snapshot.workspaceKey === latest.workspaceKey && snapshot.contextVersion < latest.contextVersion) {
      snapshotsByVersion.set(snapshot.contextVersion, snapshot)
    }
  }
  const snapshots = [...snapshotsByVersion.values()].sort((a, b) => a.contextVersion - b.contextVersion)
  snapshots.push(latest)
  const byPath = new Map()
  const fingerprint = (snapshot, path) => Object.hasOwn(snapshot.fileFingerprints, path) ? snapshot.fileFingerprints[path] : undefined

  return path => {
    let changes = byPath.get(path)
    if (changes) return changes
    changes = []
    for (let index = 1; index < snapshots.length; index++) {
      const previous = snapshots[index - 1]
      const snapshot = snapshots[index]
      if (fingerprint(previous, path) !== fingerprint(snapshot, path)) {
        changes.push({ from: previous.contextVersion, to: snapshot.contextVersion, author: snapshot.updatedBySession })
      }
    }
    byPath.set(path, changes)
    return changes
  }
}

function firstContextDrift(step, baseline, changesForPath) {
  let earliest
  for (const [paths, label] of [[step.preconditionPaths, 'Shared assumption'], [step.touchedPaths, 'Touched file']]) {
    for (const path of paths) {
      const change = changesForPath(path).find(item => item.from >= baseline && item.author !== step.sessionKey)
      if (change && (!earliest || change.to < earliest.version)) {
        earliest = { version: change.to, reason: label + ' ' + path + ' changed ' + (change.author ? 'by another session' : 'externally') }
      }
    }
  }
  return earliest
}

/** Evaluate observed changes and, for a fresh report, verify its claimed contract. */
export function sweepCausalConsistency(steps, contract, latestContext, previousContext, { validateCurrentIntent = false } = {}) {
  const rules = contract && compileIntentPathRules(contract)
  const changesForPath = latestContext && previousContext && contextChanges(latestContext, previousContext)
  return steps.map(step => {
    if (step.status === 'rolled_back' || step.status === 'intent_invalidated') return step
    const contractBaseline = step.rescopedForContractVersion ?? step.contractVersion
    const reportedCurrent = validateCurrentIntent && step.rescopedForContractVersion === undefined && contract?.version === contractBaseline
    if (ownsContract(step, contract) && (contract.version > contractBaseline || reportedCurrent)) {
      const violation = intentViolation(step, contract, rules)
      if (violation) return {
        ...step, status: 'intent_invalidated', invalidatedByContractVersion: contract.version,
        causalReason: reportedCurrent ? 'Delivered outside Contract v' + contract.version + ': ' + violation :
          'Completed under v' + step.contractVersion + ', now violates v' + contract.version + ' ' + violation,
      }
    }
    const contextBaseline = step.rescopedForContextVersion ?? step.contextVersion
    if (step.status === 'context_stale' || !changesForPath || latestContext.workspaceKey !== step.workspaceKey ||
        latestContext.contextVersion <= contextBaseline) return step
    const drift = firstContextDrift(step, contextBaseline, changesForPath)
    return drift ? { ...step, status: 'context_stale', invalidatedByContextVersion: drift.version, causalReason: drift.reason } : step
  })
}

export function rescopeExecutionStep(step, contract, latestContext, note, now) {
  if (!['intent_invalidated', 'context_stale'].includes(step.status) || !Number.isFinite(now)) return undefined
  const resolutionNote = typeof note === 'string' ? note.replace(/\s+/g, ' ').trim().slice(0, 500) : ''
  if (!resolutionNote) return undefined
  return {
    ...step, status: 'rescoped', resolvedAt: now, resolutionNote,
    rescopedForContractVersion: ownsContract(step, contract) ? contract.version : step.invalidatedByContractVersion ?? step.contractVersion,
    rescopedForContextVersion: latestContext?.workspaceKey === step.workspaceKey ? latestContext.contextVersion :
      step.invalidatedByContextVersion ?? step.contextVersion,
  }
}
