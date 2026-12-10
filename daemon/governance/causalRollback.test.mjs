import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { authorizeCausalRollback, executeCausalRollback, planCausalRollback } from './causalRollback.mjs'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()

async function repository(t) {
  const tempRoot = await realpath(tmpdir())
  const cwd = await mkdtemp(join(tempRoot, 'mattie-causal-rollback-'))
  t.after(async () => {
    const target = resolve(await realpath(cwd))
    assert.equal(dirname(target), tempRoot)
    assert.match(relative(tempRoot, target), /^mattie-causal-rollback-[^\\/]+$/)
    await rm(target, { recursive: true, force: true })
  })
  git(cwd, 'init', '-q')
  git(cwd, 'config', 'user.name', 'Mattie fixture')
  git(cwd, 'config', 'user.email', 'mattie-fixture@example.invalid')
  git(cwd, 'config', 'core.autocrlf', 'false')
  await writeFile(join(cwd, 'schema.txt'), 'baseline\n')
  await writeFile(join(cwd, 'other.txt'), 'unrelated baseline\n')
  git(cwd, 'add', '--', 'schema.txt', 'other.txt')
  git(cwd, 'commit', '-qm', 'fixture baseline')
  const baseCommit = git(cwd, 'rev-parse', 'HEAD')
  await writeFile(join(cwd, 'schema.txt'), 'agent version\n')
  await writeFile(join(cwd, 'other.txt'), 'unrelated later commit\n')
  git(cwd, 'commit', '-qam', 'fixture completed step')
  const completedHead = git(cwd, 'rev-parse', 'HEAD')
  await writeFile(join(cwd, 'other.txt'), 'unrelated manual edit\n')
  await writeFile(join(cwd, 'untracked.txt'), 'untracked user file\n')
  return { cwd, step: { stepId: 'rollback-1', workspaceKey: 'fixture', status: 'intent_invalidated', baseCommit, completedHead, touchedPaths: ['schema.txt'] } }
}

test('planning checks the actual touched files without modifying the repository', async t => {
  const { cwd, step } = await repository(t)
  const before = git(cwd, 'status', '--porcelain')
  const plan = await planCausalRollback(step, { cwd })
  assert.equal(plan.canExecute, true, plan.blockReason)
  assert.deepEqual(plan.filesToRestore, ['schema.txt'])
  assert.equal(plan.baseCommit, step.baseCommit)
  assert.equal(git(cwd, 'status', '--porcelain'), before)
  assert.deepEqual(await planCausalRollback({ ...step, touchedPaths: ['../outside.txt'] }, { cwd }).then(result => result.blockReason), 'invalid_path')
  assert.equal((await planCausalRollback({ ...step, touchedPaths: ['untracked.txt'] }, { cwd })).canExecute, false)
})

test('the exact approved plan is required and only touches its recorded target paths', async t => {
  const { cwd, step } = await repository(t)
  const plan = await planCausalRollback(step, { cwd })
  assert.throws(() => authorizeCausalRollback(step, plan, { decision: 'abort', approvalId: 'approval-fixture' }), /approval/i)
  await assert.rejects(executeCausalRollback(step, { cwd, approvalToken: 'approval-fixture' }), /approval/i)
  assert.equal(await readFile(join(cwd, 'schema.txt'), 'utf8'), 'agent version\n')
  const approvalToken = authorizeCausalRollback(step, plan, { decision: 'approve', approvalId: 'approval-fixture' })
  const previousHead = git(cwd, 'rev-parse', 'HEAD')
  const result = await executeCausalRollback(step, { cwd, approvalToken })
  assert.equal(result.status, 'rolled_back')
  assert.equal(await readFile(join(cwd, 'schema.txt'), 'utf8'), 'baseline\n')
  assert.equal(await readFile(join(cwd, 'other.txt'), 'utf8'), 'unrelated manual edit\n')
  assert.equal(await readFile(join(cwd, 'untracked.txt'), 'utf8'), 'untracked user file\n')
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), previousHead)
  await assert.rejects(executeCausalRollback(step, { cwd, approvalToken }), /approval/i)
})

test('manual edits block planning and edits arriving after the gate are preserved', async t => {
  const { cwd, step } = await repository(t)
  const plan = await planCausalRollback(step, { cwd })
  const approvalToken = authorizeCausalRollback(step, plan, { decision: 'approve', approvalId: 'approval-fixture' })
  await writeFile(join(cwd, 'schema.txt'), 'late manual edit\n')
  const blocked = await planCausalRollback(step, { cwd })
  assert.equal(blocked.canExecute, false)
  assert.equal(blocked.blockReason, 'dirty_worktree_conflict')
  await assert.rejects(executeCausalRollback(step, { cwd, approvalToken }), error => error.code === 'dirty_worktree_conflict')
  assert.equal(await readFile(join(cwd, 'schema.txt'), 'utf8'), 'late manual edit\n')
})

test('a target commit made after delivery blocks both a new request and an existing approval', async t => {
  const { cwd, step } = await repository(t)
  const plan = await planCausalRollback(step, { cwd })
  const approvalToken = authorizeCausalRollback(step, plan, { decision: 'approve', approvalId: 'approval-fixture' })
  await writeFile(join(cwd, 'schema.txt'), 'later user commit\n')
  git(cwd, 'commit', '-qm', 'change the target after completion', '--', 'schema.txt')
  const before = git(cwd, 'status', '--porcelain')

  const blocked = await planCausalRollback(step, { cwd })
  assert.equal(blocked.blockReason, 'target_changed_since_completion')
  await assert.rejects(executeCausalRollback(step, { cwd, approvalToken }), error => error.code === 'target_changed_since_completion')
  assert.equal(await readFile(join(cwd, 'schema.txt'), 'utf8'), 'later user commit\n')
  assert.equal(git(cwd, 'status', '--porcelain'), before)
})

test('an unrelated commit after the request preserves both the approval and the committed file', async t => {
  const { cwd, step } = await repository(t)
  const plan = await planCausalRollback(step, { cwd })
  const approvalToken = authorizeCausalRollback(step, plan, { decision: 'approve', approvalId: 'approval-fixture' })
  git(cwd, 'commit', '-qm', 'commit an unrelated edit', '--', 'other.txt')
  const head = git(cwd, 'rev-parse', 'HEAD')

  await executeCausalRollback(step, { cwd, approvalToken })
  assert.equal(await readFile(join(cwd, 'schema.txt'), 'utf8'), 'baseline\n')
  assert.equal(await readFile(join(cwd, 'other.txt'), 'utf8'), 'unrelated manual edit\n')
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), head)
  assert.equal(git(cwd, 'status', '--porcelain', '--', 'other.txt'), '')
})

test('a legacy record without a trusted completion commit cannot be rolled back', async t => {
  const { cwd, step } = await repository(t)
  const blocked = await planCausalRollback({ ...step, completedHead:undefined }, { cwd })
  assert.equal(blocked.canExecute, false)
  assert.equal(blocked.blockReason, 'missing_completion_head')
})
