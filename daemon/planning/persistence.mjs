import { readFile } from 'node:fs/promises'
import { writeAtomic } from '../store.mjs'

export const planningError = (message, status = 400) => Object.assign(new Error(message), { status })

export async function readPlanningJson(file, fallback, valid) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (valid(value)) return value
    throw new Error('Unexpected file format.')
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw new Error('Could not read the planning file. The original file was preserved.', { cause: error })
  }
}

export function writePlanningJson(file, value) {
  return writeAtomic(file, JSON.stringify(value, null, 2) + '\n')
}

export function serialPlanningWork() {
  let tail = Promise.resolve()
  return {
    run(work) {
      const result = tail.then(work)
      tail = result.catch(() => {})
      return result
    },
    settle: () => tail,
  }
}
