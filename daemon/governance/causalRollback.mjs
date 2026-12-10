import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveProgram } from '../agentRunner.mjs'
import { assertPolicyGate, TIER_1_ORANGE_KEY_GATE } from '../policy.mjs'

const exec = promisify(execFile)
const decisions = new WeakMap()
const cwdWork = new Map()
const eligible = new Set(['intent_invalidated', 'context_stale'])
const treeFile = /^100(?:644|755) blob [a-f0-9]+$/
const gitRef = /^(?![-.])[\w./~^@-]{1,160}$/
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
let gitProgram

export function isCausalRelativePath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 240 &&
    !/[\\:\x00-\x1f\x7f*?"<>|]/.test(value) &&
    value.split('/').every(segment => segment && segment !== '.' && segment !== '..' &&
      !/[. ]$/.test(segment) && !/^(?:\.git(?:~\d+)?|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i.test(segment))
}

async function git(cwd, args) {
  gitProgram ??= resolveProgram('git').catch(error => { gitProgram = undefined; throw error })
  const { executable, prefix } = await gitProgram
  const safeEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const disabledHooks = path.join(cwd, '.git', 'mattie-disabled-' + randomUUID())
  return (await exec(executable, [...prefix, '--literal-pathspecs', '--no-replace-objects',
    '-c', 'core.hooksPath=' + disabledHooks, '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', ...args], {
    cwd, timeout: 8000, windowsHide: true, maxBuffer: 512 * 1024, encoding: 'utf8',
    env: { ...safeEnvironment, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  })).stdout
}

function sameDirectory(left, right) {
  return path.relative(left, right) === ''
}

export async function captureCausalRollbackCommits(ref, { cwd } = {}) {
  if (typeof ref !== 'string' || !gitRef.test(ref)) return {}
  const statedBase = oid.test(ref) ? { baseCommit: ref } : {}
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return statedBase
  try {
    const revisions = (await git(cwd, ['rev-parse', '--revs-only', '--end-of-options', 'HEAD^{commit}', ref + '^{commit}'])).trim().split(/\r?\n/)
    if (revisions.length === 2 && revisions.every(value => oid.test(value))) {
      const [completedHead, baseCommit] = revisions
      return { baseCommit, completedHead }
    }
  } catch {}
  return statedBase
}

async function ordinaryPaths(cwd, files) {
  for (const file of files) {
    const parts = file.split('/')
    let current = cwd
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index])
      const info = await lstat(current)
      if (info.isSymbolicLink()) return false
      if (index === parts.length - 1 ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) return false
    }
  }
  return true
}

function ordinaryTreeFiles(text, files) {
  const modeByPath = new Map(text.split('\0').filter(Boolean).map(record => {
    const split = record.indexOf('\t')
    return [record.slice(split + 1), record.slice(0, split)]
  }))
  return files.every(file => treeFile.test(modeByPath.get(file) ?? ''))
}

function usesContentFilters(attributes) {
  return attributes.split('\0').some((value, index) => index % 3 === 2 && !['unspecified', 'unset'].includes(value))
}

export async function planCausalRollback(step, { cwd } = {}) {
  const supplied = step?.touchedPaths
  let filesToRestore = []
  const blocked = blockReason => ({ filesToRestore, baseCommit: step?.baseCommit ?? null, canExecute: false, blockReason })
  if (!eligible.has(step?.status)) return blocked('step_not_eligible')
  if (!Array.isArray(supplied) || supplied.length > 32 || !supplied.every(isCausalRelativePath)) return blocked('invalid_path')
  filesToRestore = [...new Set(supplied)].sort()
  if (!filesToRestore.length) return blocked('no_touched_paths')
  if (process.platform === 'win32' && new Set(filesToRestore.map(name => name.toLowerCase())).size !== filesToRestore.length) return blocked('invalid_path')
  if (filesToRestore.some(name => /(?:^|\/)\.gitattributes$/i.test(name))) return blocked('unsafe_content_filter')
  if (typeof step.baseCommit !== 'string' || !oid.test(step.baseCommit)) return blocked('invalid_base_commit')
  if (typeof step.completedHead !== 'string' || !oid.test(step.completedHead)) return blocked('missing_completion_head')
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return blocked('invalid_workspace')

  const { baseCommit, completedHead } = step
  let root, head
  try {
    root = await realpath(cwd)
    const toplevel = (await git(root, ['rev-parse', '--show-toplevel'])).trim()
    if (!sameDirectory(root, await realpath(toplevel))) return blocked('invalid_workspace')
    head = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
    if (!oid.test(head)) return blocked('git_history_unavailable')
    await git(root, ['merge-base', '--is-ancestor', baseCommit, completedHead])
  } catch { return blocked(root && head ? 'invalid_base_commit' : 'git_history_unavailable') }

  try {
    if (head !== completedHead) await git(root, ['merge-base', '--is-ancestor', completedHead, head])
  } catch { return blocked('completion_not_in_current_history') }

  try {
    const attrs = await Promise.all([[], ['--cached']].map(options =>
      git(root, ['check-attr', ...options, '-z', 'filter', 'working-tree-encoding', '--', ...filesToRestore])))
    if (attrs.some(usesContentFilters)) return blocked('unsafe_content_filter')
    const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none', '--', ...filesToRestore])
    if (status) return blocked('dirty_worktree_conflict')
    const tree = revision => git(root, ['ls-tree', '-r', '-z', '--full-tree', revision, '--', ...filesToRestore])
    const completionTree = tree(completedHead)
    const [index, before, completion, current] = await Promise.all([
      git(root, ['ls-files', '-v', '-z', '--', ...filesToRestore]),
      tree(baseCommit),
      completionTree,
      head === completedHead ? completionTree : tree(head),
    ])
    if (completion !== current) return blocked('target_changed_since_completion')
    const trackedPaths = new Set(index.split('\0').filter(record => record.startsWith('H ')).map(record => record.slice(2)))
    if (filesToRestore.some(file => !trackedPaths.has(file)) || !ordinaryTreeFiles(before, filesToRestore) ||
      !ordinaryTreeFiles(completion, filesToRestore) || !await ordinaryPaths(root, filesToRestore)) return blocked('unsafe_or_untracked_path')
  } catch { return blocked('unsafe_or_untracked_path') }
  const fingerprint = createHash('sha256').update(JSON.stringify([
    root, baseCommit, completedHead, filesToRestore, step.stepId, step.sessionKey, step.workspaceKey, step.status,
    step.invalidatedByContractVersion, step.invalidatedByContextVersion,
  ])).digest('hex')
  return { cwd: root, filesToRestore, baseCommit, head, canExecute: true, fingerprint }
}

export function authorizeCausalRollback(step, plan, decision) {
  const approved = decision?.decision === 'approve' && typeof decision.approvalId === 'string' && Boolean(decision.approvalId)
  assertPolicyGate('causal_rollback', { approved })
  if (!plan?.canExecute || !eligible.has(step?.status)) throw new Error('The proposed rollback cannot be approved.')
  const token = Object.freeze({})
  decisions.set(token, { fingerprint: plan.fingerprint, stepId: step.stepId, approvalId: decision.approvalId })
  return token
}

export async function executeCausalRollback(step, { cwd, approvalToken } = {}) {
  const decision = decisions.get(approvalToken)
  if (!decision || decision.stepId !== step?.stepId) {
    throw Object.assign(new Error('The exact rollback approval is required.'), { code:'approval_required', status:409, tier:TIER_1_ORANGE_KEY_GATE })
  }
  decisions.delete(approvalToken)
  const workspace = await realpath(cwd)
  const previous = cwdWork.get(workspace) ?? Promise.resolve()
  const work = previous.catch(() => {}).then(async () => {
    const plan = await planCausalRollback(step, { cwd:workspace })
    if (!plan.canExecute || plan.fingerprint !== decision.fingerprint) {
      throw Object.assign(new Error('The rollback plan changed or contains manual edits.'), { code:plan.blockReason ?? 'stale_rollback_plan', status:409 })
    }
    await git(plan.cwd, ['checkout', plan.baseCommit, '--', ...plan.filesToRestore])
    return { ...step, status:'rolled_back', resolvedAt:Date.now(), resolutionNote:'Approved targeted rollback completed.' }
  })
  cwdWork.set(workspace, work)
  try { return await work }
  finally { if (cwdWork.get(workspace) === work) cwdWork.delete(workspace) }
}
