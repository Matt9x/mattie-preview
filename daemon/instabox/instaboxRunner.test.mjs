import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'
import { createInstaboxRunner } from './instaboxRunner.mjs'
import { collectWorkspace } from './workspace.mjs'

const exec = promisify(execFile)
const filePatch = 'diff --git a/source.md b/source.md\n--- a/source.md\n+++ b/source.md\n@@ -1 +1 @@\n-before\n+after\n'
const status = { timeout: 30_000 }

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mattie-instabox-test-'))
  const cwd = path.join(root, 'workspace')
  await mkdir(cwd)
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => exec('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + path.join(root, 'empty-hooks'), ...args], { cwd })
  const write = (file, content) => writeFile(path.join(cwd, file), content)
  await git('init', '-q')
  await git('config', 'core.autocrlf', 'false')
  await mkdir(path.join(cwd, 'memory'))
  await Promise.all([write('source.md', 'before\n'), write('dirty.md', 'committed\n'), write('ignored.md', 'ignored\n'),
    write('.gitignore', 'ignored.md\n'), write('.env', 'DEMO_SECRET=fixture-value-001\n'), write('embedded.txt', 'fixture-value-001\n'),
    write('comms.json', '{"note":"private data"}\n'), write('memory/profile.md', 'private profile\n')])
  await git('add', '-f', '--', '.')
  await git('-c', 'user.name=Mattie test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  await Promise.all([write('dirty.md', 'changed\n'), write('untracked.md', 'untracked\n')])
  return { root, cwd, write }
}

function args(cwd, overrides = {}) {
  return { provider: 'mock', role: 'chat', prompt: 'Review the class project.', cwd,
    node: { config: { executionTarget: 'instabox', snapshotBeforeRun: true } }, ...overrides }
}

async function desk(t, options) {
  const bridge = await startBridge({ port: 0, ...options })
  const url = 'http://127.0.0.1:' + bridge.port
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: 'http://127.0.0.1:5173' })
  const frames = []
  ws.on('message', frame => frames.push(JSON.parse(frame)))
  t.after(async () => { ws.terminate(); await bridge.close() })
  await once(ws, 'open')
  async function request(route, method, input) {
    const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
    const body = await res.json()
    assert.ok(res.ok, res.status + ' ' + JSON.stringify(body))
    return body
  }
  async function waitFor(predicate) {
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const found = await predicate()
      if (found) return found
      await delay(15)
    }
    assert.fail('Desk never emitted the required InstaBox event.')
  }
  const waitForFrame = predicate => waitFor(() => frames.find(predicate))
  const send = body => ws.send(JSON.stringify(body))
  const approve = slot => send({ type: 'approve', slotId: slot.id, approvalId: slot.pendingApproval.id })
  return { frames, request, waitFor, waitForFrame, send, approve }
}

test('bounded sync excludes ignored, untracked, dirty and secret files, then gates a retrieved patch', status, async t => {
  const { root, cwd } = await fixture(t)
  const log = []
  const driver = {
    async wake() { log.push('wake') }, async snapshot() { log.push('snapshot'); return 'snapshot-test' },
    async prepare(_id, files) { log.push('sync'); assert.deepEqual(files.map(file => file.path), ['.gitignore', 'source.md']) },
    async run(_id, request, _signal, onLog) { log.push('run'); onLog('stdout', 'live log line'); return { exitCode: 0 } },
    async patch() { log.push('patch'); return filePatch }, async cleanup() { log.push('cleanup') },
  }
  const runner = createInstaboxRunner({ directory: root, driver, getSecret: async key => key === 'instaboxToken' ? 'fixture-value-001' : undefined })
  const result = await runner.runAgent(args(cwd, {
    onLog(_channel, line) { if (line === 'live log line') log.push('stream') },
    async askPatchApproval(details) {
      log.push('gate')
      assert.equal(details.command, 'Apply InstaBox patch')
      assert.match(details.summary, /source\.md/)
      assert.equal(await readFile(path.join(cwd, 'source.md'), 'utf8'), 'before\n')
      return 'approve'
    },
  }))
  assert.deepEqual(log, ['wake', 'snapshot', 'sync', 'run', 'stream', 'patch', 'cleanup', 'gate'])
  assert.equal(result.snapshotId, 'snapshot-test')
  assert.equal(result.patchApplied, true)
  assert.equal(await readFile(path.join(cwd, 'source.md'), 'utf8'), 'after\n')
  const [stored] = await createInstaboxRunner({ directory: root }).recentRuns()
  assert.equal(stored.status, 'completed')
  assert.equal(stored.snapshotId, 'snapshot-test')
  assert.doesNotMatch(await readFile(path.join(root, 'instabox-runs.json'), 'utf8'), /fixture-value-001|source\.md|live log line/)
})

test('local drift or a missing hardware approval blocks the patch', status, async t => {
  const { cwd, write } = await fixture(t)
  const driver = { wake: async () => {}, snapshot: async () => 'mock', prepare: async () => {}, run: async () => ({ exitCode: 0 }),
    patch: async () => filePatch, cleanup: async () => {} }
  const runner = createInstaboxRunner({ driver })
  await assert.rejects(runner.runAgent(args(cwd)), error => error.code === 'NEEDS_APPROVAL')
  await assert.rejects(runner.runAgent(args(cwd, { provider: 'bash', prompt: 'printf hello' })), { code: 'NEEDS_APPROVAL' })
  await assert.rejects(runner.runAgent(args(cwd, { askPatchApproval: async () => 'abort' })), { name: 'AbortError' })
  assert.equal(await readFile(path.join(cwd, 'source.md'), 'utf8'), 'before\n')
  await assert.rejects(runner.runAgent(args(cwd, { async askPatchApproval() {
    await write('source.md', 'new local work\n')
    return 'approve'
  } })), /local file changed/)
  assert.equal(await readFile(path.join(cwd, 'source.md'), 'utf8'), 'new local work\n')
})

test('mock workspace Comms streams a real desk lease and creates SPEC only after the physical gate', status, async t => {
  const { root, cwd } = await fixture(t)
  const mock = createInstaboxRunner({ mode: 'mock' })
  const { frames, request, waitForFrame, send, approve } = await desk(t, { dataDir: path.join(root, 'state'), commsOptions: { workspaceProvider: 'mock',
    runner: opts => mock.runAgent({ ...opts, role: 'spec' }) } })
  send({ type: 'comms.subscribe' })
  await waitForFrame(frame => frame.type === 'comms_summary')
  const { room } = await request('/api/comms/rooms', 'POST', { name: 'Lab', roomType: 'workspace', workspaceDir: cwd,
    executionTarget: 'instabox', snapshotBeforeRun: true, members: ['codex'] })
  assert.equal(room.executionTarget, 'instabox')
  await request('/api/comms/rooms/' + room.id + '/messages', 'POST', { content: '@codex draft the SPEC for the fixture' })
  const launch = (await waitForFrame(f => f.type === 'slot' && f.slot.pendingApproval?.command.includes('in InstaBox'))).slot
  approve(launch)
  const patch = (await waitForFrame(f => f.type === 'slot' && f.slot.pendingApproval?.command === 'Apply InstaBox patch')).slot
  assert.equal(patch.id, launch.id)
  assert.ok(frames.some(frame => frame.type === 'comms_stream' && frame.delta.includes('InstaBox synced')))
  assert.ok(frames.some(frame => frame.type === 'comms_stream' && frame.delta.includes('mock-snapshot-0001')))
  await assert.rejects(access(path.join(cwd, 'SPEC.md')), { code: 'ENOENT' })
  approve(patch)
  await waitForFrame(frame => frame.type === 'comms_message' && frame.message.roomId === room.id && frame.message.role === 'agent' && frame.message.status === 'done')
  assert.match(await readFile(path.join(cwd, 'SPEC.md'), 'utf8'), /InstaBox mock/)
})

test('mock workflow persists the snapshot and changes the local worktree only after its desk approval', status, async t => {
  const { root, cwd } = await fixture(t)
  const { frames, request, waitFor, waitForFrame, approve } = await desk(t, { dataDir: path.join(root, 'state') })
  await request('/api/settings', 'PATCH', { plannerMode: 'heuristic', instaboxMode: 'mock' })
  const workflow = await request('/api/workflows', 'POST', { name: 'Remote specification fixture',
    nodes: [{ id: 'start', type: 'trigger', label: 'Start', config: {}, position: { x: 0, y: 0 } },
      { id: 'spec', type: 'agent_run', label: 'Draft specification', position: { x: 100, y: 0 },
        config: { provider: 'mock', role: 'spec', executionTarget: 'instabox', snapshotBeforeRun: true, promptTemplate: 'Draft the assignment specification.' } }],
    edges: [{ id: 'start-spec', source: 'start', target: 'spec' }] })
  const { todo } = await request('/api/ingest?sync=1', 'POST', { source: 'manual', course: 'Testing', title: 'Verify InstaBox', body: 'Draft a fixture.' })
  await request('/api/todos/' + todo.id, 'PATCH', { targetDir: cwd, workflowId: workflow.id })
  const started = await request('/api/todos/' + todo.id + '/approve', 'POST', {})
  const gate = (await waitForFrame(f => f.type === 'slot' && f.slot.status === 'NEEDS_APPROVAL' &&
    f.slot.pendingApproval?.command === 'Apply InstaBox patch')).slot
  await delay(275)
  const latest = frames.filter(f => f.type === 'slot' && f.slot.id === gate.id).at(-1).slot
  assert.equal(latest.status, 'NEEDS_APPROVAL')
  await assert.rejects(access(path.join(cwd, 'SPEC.md')), { code: 'ENOENT' })
  const readRun = async () => (await request('/api/workbench')).runs.find(run => run.id === started.id)
  assert.equal((await readRun()).status, 'waiting_approval')
  approve(gate)
  const run = await waitFor(async () => { const record = await readRun(); return record.status === 'completed' && record })
  assert.match(run.nodeLogs.spec.join('\n'), /InstaBox snapshot: mock-snapshot-0001/)
  assert.match(run.nodeLogs.spec.join('\n'), /Mock InstaBox provider started/)
  assert.match(await readFile(path.join(cwd, 'SPEC.md'), 'utf8'), /InstaBox mock/)
})

test('workspace paths stay relative to the selected Git subdirectory', status, async t => {
  const { cwd, write } = await fixture(t)
  const subdir = path.join(cwd, 'course work')
  await mkdir(subdir)
  await write('course work/source.md', 'before\n')
  await exec('git', ['-c', 'core.autocrlf=false', 'add', '--', 'course work/source.md'], { cwd })
  await exec('git', ['-c', 'core.hooksPath=' + path.join(cwd, 'temporary-hooks'), '-c', 'user.name=Mattie test',
    '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'subdirectory'], { cwd })
  const workspace = await collectWorkspace(subdir)
  assert.deepEqual(workspace.files.map(file => file.path), ['source.md'])
  const driver = { wake: async () => {}, snapshot: async () => 'mock', prepare: async () => {}, run: async () => ({ exitCode: 0 }),
    patch: async () => filePatch, cleanup: async () => {} }
  await createInstaboxRunner({ driver }).runAgent(args(subdir, { askPatchApproval: async () => 'approve' }))
  assert.equal(await readFile(path.join(subdir, 'source.md'), 'utf8'), 'after\n')
  assert.equal(await readFile(path.join(cwd, 'source.md'), 'utf8'), 'before\n')
})

test('CLI transport builds lifecycle calls and keeps Mattie credentials out of guest inputs', status, async t => {
  const { cwd } = await fixture(t)
  const calls = []
  const token = 'fixture-value-001'
  const runner = createInstaboxRunner({ mode: 'real', env: { MATTIE_INSTABOX_CMD: process.execPath, MATTIE_IMAP_PASS: 'private mail credential' },
    getSecret: async key => ({ instaboxBoxId: 'fixture-box', instaboxToken: token })[key],
    async launchProcess({ args, env, input }) {
      calls.push(args[0] === 'exec' ? args.at(-2) : args[0])
      assert.equal(env.INSTABOX_API_KEY, token)
      assert.equal(env.MATTIE_IMAP_PASS, undefined)
      assert.ok(!JSON.stringify(args).includes(token))
      assert.ok(!String(input).includes(token))
      if (args[0] === 'get') return { exitCode: 0, stdout: '{"status":"suspended"}' }
      if (args[0] === 'snapshot') {
        assert.ok(args.includes('--root-only'))
        return { exitCode: 0, stdout: '{"id":"sn_fixture"}' }
      }
      if (args.at(-2) === 'prepare') assert.deepEqual(JSON.parse(input).map(file => file.path), ['.gitignore', 'source.md'])
      if (args.at(-2) === 'run') {
        assert.equal(JSON.parse(input).provider, 'codex')
        assert.equal(JSON.parse(input).providerKey, undefined)
      }
      return { exitCode: 0, stdout: '' }
    },
  })
  assert.equal((await runner.health()).status, 'unchecked')
  assert.deepEqual(calls, [])
  const result = await runner.runAgent(args(cwd, { provider: 'codex' }))
  assert.equal(result.snapshotId, 'sn_fixture')
  assert.deepEqual(calls, ['get', 'resume', 'node', 'snapshot', 'prepare', 'run', 'patch', 'cleanup'])
})
