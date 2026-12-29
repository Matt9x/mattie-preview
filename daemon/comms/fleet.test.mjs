import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { containsPath, executeFleet, fleetOrder, validateFleet } from './fleet.mjs'
import { fleetReview } from './gitGuard.mjs'

const room = { roomType: 'workspace', workspaceDir: 'sample', members: ['codex', 'claude', 'zcode', 'dsh'] }
const plan = { goal: 'Search results', mode: 'auto', tasks: [
  { agent: 'codex', task: 'Edit view', paths: ['src\\Search'] },
  { agent: 'claude', task: 'Check view', paths: ['src/search/View.ts', 'tests'] },
  { agent: 'zcode', task: 'Docs', paths: ['src/searching/notes.md'] },
  { agent: 'dsh', task: 'Verify', paths: ['tests/search.ts'] },
] }

test('Fleet derives only segment-aware dependencies and rejects malformed scopes', () => {
  const { fleet, conflicts } = validateFleet(room, plan)
  assert.equal(fleet.tasks[0].paths[0], 'src/Search')
  assert.deepEqual(fleetOrder(fleet).map(step => step.level), [0, 1, 0, 2])
  assert.equal(conflicts.length, 2)
  assert.equal(containsPath('é', 'e\u0301/test'), true)
  assert.equal(containsPath('src', 'src-old/file'), false)
  assert.throws(() => validateFleet(room, { ...plan, mode: 'parallel' }), /overlap/)
  for (const path of ['src/.', 'src/..', 'src//file', 'src/trailing. ', 'a/secret/foo', 'data/key.pem',
    'a/[0]', 'src/?', 'src/file\nother', 'a/ credentials', 'C:/a', 'a/..\\escape', '//host/share']) {
    assert.throws(() => validateFleet(room, { ...plan, tasks: [{ ...plan.tasks[0], paths: [path] }] }), path)
  }
  for (const patch of [{ leadEnabled: true }, { executionTarget: 'instabox' }, { workspaceDir: null }, { roomType: 'discussion' }]) {
    assert.throws(() => validateFleet({ ...room, ...patch }, plan))
  }
})

test('Auto combines explicit prerequisites with path edges and releases a join only after both finish', async () => {
  const input = structuredClone(plan)
  input.tasks[1].after = ['codex'] // The path overlap already forces the same edge.
  input.tasks[3].after = ['zcode']
  const { fleet, conflicts, content } = validateFleet(room, input)
  assert.deepEqual(fleet.tasks[3].after, ['zcode'])
  assert.match(content, /@dsh[^\n]*after @zcode/)
  assert.equal(conflicts.length, 2)
  assert.deepEqual(fleetOrder(fleet).map(step => step.waits.map(wait => wait.index)), [[], [0], [], [1, 2]])
  const events = []
  const gates = new Map(fleet.tasks.map(task => [task.agent, Promise.withResolvers()]))
  const execution = executeFleet(fleet, new AbortController().signal, async ({ agent }) => {
    events.push(agent)
    return gates.get(agent).promise
  })
  await wait(0)
  assert.deepEqual(events, ['codex', 'zcode'])
  gates.get('codex').resolve({ status: 'done' })
  await wait(0)
  gates.get('claude').resolve({ status: 'done' })
  await wait(0)
  assert.deepEqual(events, ['codex', 'zcode', 'claude'])
  gates.get('zcode').resolve({ status: 'done' })
  await wait(0)
  assert.deepEqual(events, ['codex', 'zcode', 'claude', 'dsh'])
  gates.get('dsh').resolve({ status: 'done' })
  assert.deepEqual(await execution, ['done', 'done', 'done', 'done'])
})

test('Auto rejects invalid dependencies before execution and skips only the failed chain', async () => {
  const input = structuredClone(plan)
  input.tasks[1].paths = ['tests']
  input.tasks[3].paths = ['release.md']
  for (const after of [null, 'codex', [null], ['dsh'], ['claude'], ['absent'], ['codex', 'codex']]) {
    input.tasks[1].after = after
    assert.throws(() => validateFleet(room, input), /earlier/)
  }
  input.tasks[1].after = ['codex']
  input.tasks[3].after = ['claude', 'zcode']
  for (const mode of ['parallel', 'serial']) {
    assert.throws(() => validateFleet(room, { ...input, mode }), /Auto/)
  }
  const { fleet } = validateFleet(room, input)
  const calls = []
  const result = await executeFleet(fleet, new AbortController().signal, async ({ agent }) => {
    calls.push(agent)
    return { status: agent === 'codex' ? 'error' : 'done' }
  })
  assert.deepEqual(result, ['error', 'skipped', 'done', 'skipped'])
  assert.deepEqual(calls, ['codex', 'zcode'])
})

test('Auto starts independent work immediately and unlocks dependents without a global barrier', async () => {
  const { fleet } = validateFleet(room, plan)
  const events = []
  const gates = new Map(fleet.tasks.map(task => [task.agent, Promise.withResolvers()]))
  const running = executeFleet(fleet, new AbortController().signal, async ({ agent }) => {
    events.push(agent)
    return gates.get(agent).promise
  })
  await wait(0)
  assert.deepEqual(events, ['codex', 'zcode'])
  gates.get('codex').resolve({ status: 'done' })
  await wait(0)
  assert.deepEqual(events, ['codex', 'zcode', 'claude'])
  gates.get('claude').resolve({ status: 'error' })
  gates.get('zcode').resolve({ status: 'done' })
  assert.deepEqual(await running, ['done', 'error', 'done', 'skipped'])
  assert.equal(events.includes('dsh'), false)
})

test('Auto cancellation never starts waiting turns, even after a successful prerequisite', async () => {
  const { fleet } = validateFleet(room, plan)
  const controller = new AbortController()
  const results = await executeFleet(fleet, controller.signal, async () => {
    controller.abort()
    return { status: 'done' }
  })
  assert.deepEqual(results, ['done', 'skipped', 'skipped', 'skipped'])
})

test('Fleet review bounds and redacts a Git preview, reports pre-existing files and missing coverage', () => {
  const before = { files: new Map([['index.ts', 'old'], ['untouched', 'same']]) }
  const files = new Map([['index.ts', 'new'], ['untouched', 'same'], ['.env.local', 'hidden'], ['other.ts', 'new']])
  const patches = new Map([['index.ts', '+    sample\n-    old\n' + '+more\n'.repeat(150)]])
  const review = fleetReview(before, { files, patches, limited: true, branch: 'topic' }, s => s.replaceAll('sample', '[masked]'))
  assert.deepEqual(review.files.map(file => file.path), ['index.ts', 'other.ts'])
  assert.equal(review.limited, true)
  assert.equal(review.files[0].preexisting, true)
  assert.equal(review.files[0].lines[0], '+    [masked]')
  assert.equal(review.files[0].truncated, true)
  assert.equal(review.files[0].lines.length, 120)
  assert.deepEqual(review.files[1].lines, [])
  for (let i = 0; i < 80; i++) files.set('doc-' + i, 'new')
  assert.equal(fleetReview(before, { files, patches }, s => s).omitted, 22)
})
