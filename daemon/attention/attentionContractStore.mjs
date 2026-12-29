import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { defaultDataDir } from '../secrets.mjs'
import { readPlanningJson, serialPlanningWork, writePlanningJson } from '../planning/persistence.mjs'
import { coupleAttentionContractToFocus, defaultAttentionContract, isAttentionContract, updateAttentionContract } from './attentionPolicy.mjs'

export async function openAttentionContractStore(directory = defaultDataDir(), now = Date.now) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'attention-contract.json')
  let contract = await readPlanningJson(file, defaultAttentionContract(now()), isAttentionContract)
  const work = serialPlanningWork()

  const change = transform => work.run(async () => {
    const next = transform(contract, now())
    if (!next) return null
    const changed = next !== contract
    if (changed) {
      await writePlanningJson(file, next)
      contract = next
    }
    return { contract: { ...contract }, changed }
  })

  return {
    get: () => ({ ...contract }),
    update: (patch, current) => change((previous, at) =>
      current && !current() ? null : updateAttentionContract(previous, patch, at)),
    applyFocus: (before, after) => change((previous, at) => coupleAttentionContractToFocus(previous, before, after, at)),
    settle: work.settle,
  }
}
