import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { defaultIntentScope } from './decisionEvaluator.mjs'
import { readPlanningJson, serialPlanningWork, writePlanningJson } from '../planning/persistence.mjs'

const editableFields = ['summary', 'allowedPaths', 'forbiddenPaths', 'allowSchemaChange', 'allowExternalSend', 'allowGitPush']
const initialScope = { ...defaultIntentScope, allowedPaths: [], forbiddenPaths: [] }

const sameValue = (left, right) => Array.isArray(left) && Array.isArray(right)
  ? left.length === right.length && left.every((value, index) => value === right[index])
  : left === right

export async function openIntentStore(directory, now = Date.now) {
  const file = join(directory, 'intent-contracts.json')
  let contracts = await readPlanningJson(file, [], value => Array.isArray(value) && value.every(contract =>
    typeof contract?.id === 'string' && typeof contract.sessionKey === 'string' &&
    Number.isSafeInteger(contract.version) && contract.version >= 1 && Array.isArray(contract.history)))
  const work = serialPlanningWork()
  return {
    get(sessionKey) {
      const contract = contracts.find(item => item.sessionKey === sessionKey)
      return contract && structuredClone(contract)
    },
    list: () => structuredClone(contracts),
    amend(sessionKey, patch, { initializeOnly = false } = {}) {
      return work.run(async () => {
        const previous = contracts.find(item => item.sessionKey === sessionKey)
        if (previous && initializeOnly) return { contract: structuredClone(previous), changed: false }
        const scope = { ...(previous ?? initialScope) }
        for (const field of editableFields) {
          if (Object.hasOwn(patch, field)) scope[field] = structuredClone(patch[field])
        }
        const changedFields = editableFields.filter(field => !previous || !sameValue(scope[field], previous[field]))
        if (previous && !changedFields.length) return { contract: structuredClone(previous), changed: false }
        const updatedAt = now()
        const version = (previous?.version ?? 0) + 1
        const contract = { ...scope, id: previous?.id ?? randomUUID(), sessionKey, version,
          createdAt: previous?.createdAt ?? updatedAt, updatedAt,
          history: [...(previous?.history ?? []), { version, summary: scope.summary, changedFields, updatedAt }] }
        const next = previous
          ? contracts.map(item => item === previous ? contract : item)
          : [...contracts, contract]
        await writePlanningJson(file, next)
        contracts = next
        return { contract: structuredClone(contract), changed: true }
      })
    },
    settle: work.settle,
  }
}
