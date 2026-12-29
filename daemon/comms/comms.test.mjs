import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'
import { captureWorkspace, fleetReview, prepareWorkspaceGit } from './gitGuard.mjs'

const exec = promisify(execFile)
const standard = { timeout: 12_000 }
const agentMessages = list => list.filter(message => message.role === 'agent')

async function temp(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mattie-comms-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function eventually(read, condition, timeout = 4500) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (condition(value)) return value
    if (Date.now() >= deadline) assert.fail('Timed out waiting for the expected state: ' + JSON.stringify(value))
    await delay(15)
  }
}

async function fixture(t, options = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(path.join(tmpdir(), 'mattie-comms-test-'))
  const bridge = await startBridge({ port: 0, ...options, dataDir })
  t.after(async () => {
    try { await bridge.close() }
    finally { if (!options.dataDir) await rm(dataDir, { recursive: true, force: true }) }
  })
  const base = 'http://127.0.0.1:' + bridge.port
  async function request(endpoint, method = 'GET', body, headers) {
    const response = await fetch(base + endpoint, {
      method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  async function socket(origin = 'http://127.0.0.1:5173') {
    const client = new WebSocket('ws://127.0.0.1:' + bridge.port + '/ws', { origin })
    t.after(() => client.terminate())
    const frames = []
    client.on('message', raw => frames.push(JSON.parse(raw)))
    await once(client, 'open')
    return {
      frames,
      send: message => client.send(JSON.stringify(message)),
      wait: match => eventually(() => frames.find(match), Boolean),
    }
  }
  const roomPath = id => '/api/comms/rooms/' + id
  const state = async () => (await request('/api/comms/state')).body
  const messages = async id => (await request(roomPath(id) + '/messages')).body.messages
  const send = (id, content, extra) => request(roomPath(id) + '/messages', 'POST', { content, ...extra })
  const idle = id => eventually(state, data => data.rooms?.find(room => room.id === id)?.activeRunId === null)
  async function create(fields = {}) {
    const result = await request('/api/comms/rooms', 'POST', { name: 'Local room', ...fields })
    assert.equal(result.status, 201, JSON.stringify(result.body))
    return result.body.room
  }
  return { bridge, dataDir, request, socket, roomPath, state, messages, send, idle, create }
}

test('seeds, validates, saves, reloads and deletes Comms rooms independently of workbench', standard, async t => {
  const first = await fixture(t)
  const seeded = await first.state()
  assert.deepEqual(seeded.rooms.filter(room => room.kind === 'dm').map(room => room.members[0]),
    ['claude', 'codex', 'zcode', 'dsh', 'antigravity', 'lead'])
  assert.deepEqual(seeded.rooms.filter(room => room.pinned).map(room => room.name).sort(), ['coursework-lab', 'research-debate'])
  assert.equal((await first.request(first.roomPath('dm-codex'), 'DELETE')).status, 409)
  const room = await first.create()
  assert.equal(room.leadEnabled, false)
  assert.equal(room.maxTurns, 4)
  assert.equal((await first.request(first.roomPath(room.id), 'PATCH', { maxTurns: 9 })).status, 400)
  const updated = await first.request(first.roomPath(room.id), 'PATCH', { name: 'Saved room', pinned: true, members: ['codex'] })
  assert.equal(updated.body.room.name, 'Saved room')
  assert.equal(updated.body.room.pinned, true)
  assert.equal((await first.send(room.id, 'A thought with no mention.')).status, 202)
  await first.idle(room.id)
  assert.deepEqual(await readdir(first.dataDir), ['comms.json'])
  assert.equal(JSON.parse(await readFile(path.join(first.dataDir, 'comms.json'), 'utf8')).rooms.length, 9)
  await first.bridge.close()

  const second = await fixture(t, { dataDir: first.dataDir })
  assert.ok((await second.state()).rooms.some(saved => saved.id === room.id && saved.name === 'Saved room'))
  assert.match((await second.messages(room.id))[0].content, /A thought/)
  assert.equal((await second.request(second.roomPath(room.id), 'DELETE')).status, 200)
  assert.equal((await second.request(second.roomPath(room.id) + '/messages')).status, 404)
  await second.bridge.close()
})

test('Mode A dispatches explicit members concurrently, ignores implicit/injected mentions, and quotes relayed output', standard, async t => {
  const started = []
  let release
  const barrier = new Promise(resolve => { release = resolve })
  t.after(release)
  const f = await fixture(t, { commsOptions: { discuss: async turn => {
    started.push(turn)
    await Promise.race([barrier, delay(5000, null, { signal: turn.signal, ref: false })])
    return { content: 'A response from ' + turn.agent, provider: 'test' }
  } } })
  const room = await f.create({ members: ['claude', 'codex', 'dsh'] })
  await f.send(room.id, 'No mention in this message.', { mentions: ['dsh'] })
  assert.deepEqual(started, [])
  assert.ok((await f.messages(room.id)).some(message => message.role === 'system' && /mention/i.test(message.content)))
  await f.send(room.id, '@Codex and @claude please compare the options. @zcode')
  await eventually(() => started.map(turn => turn.agent).sort(), agents => agents.length === 2)
  assert.deepEqual(started.map(turn => turn.agent).sort(), ['claude', 'codex'])
  assert.equal((await f.request(f.roomPath(room.id), 'DELETE')).status, 409)
  release()
  await f.idle(room.id)
  const source = agentMessages(await f.messages(room.id)).find(message => message.senderId === 'codex')
  assert.ok(source)
  assert.equal((await f.request(f.roomPath(room.id) + '/relay', 'POST', {
    sourceMessageId: source.id, targetAgent: 'dsh', instruction: 'Review the assumptions',
  })).status, 202)
  await f.idle(room.id)
  assert.equal(started[2].agent, 'dsh')
  assert.equal(started[2].source.content, source.content)
  assert.match(started[2].task, /Review the assumptions/)
  assert.equal((await f.request(f.roomPath(room.id) + '/read', 'POST')).body.room.unreadCount, 0)

  await f.send('dm-codex', 'A direct question')
  await f.idle('dm-codex')
  assert.equal(started.at(-1).agent, 'codex')
})

test('Mode B accepts a structured plan, performs one optional review, and caps total turns', standard, async t => {
  const calls = []
  let planned = 0
  const f = await fixture(t, { commsOptions: {
    planLead: async ({ room }) => {
      planned++
      return { summary: 'Start with one implementation pass.', allowPeerReview: true,
        steps: Array.from({ length: room.maxTurns === 1 ? 6 : 1 }, (_, turn) => ({
          agent: turn % 2 ? 'claude' : 'codex', task: 'Implementation pass ' + turn,
        })) }
    },
    discuss: async turn => { calls.push(turn); return 'Completed ' + turn.agent },
  } })
  const room = await f.create({ members: ['claude', 'codex'], leadEnabled: true, leadProvider: 'heuristic', maxTurns: 3 })
  await f.send(room.id, 'Coordinate the tasks.')
  await f.idle(room.id)
  assert.deepEqual(calls.map(turn => turn.agent), ['codex', 'claude'])
  assert.match(calls[1].task, /review/i)
  assert.match(calls[1].source.content, /Completed codex/)
  assert.ok((await f.messages(room.id)).some(message => message.senderId === 'lead' && /implementation pass/.test(message.content)))

  assert.equal((await f.request(f.roomPath(room.id), 'PATCH', { maxTurns: 1 })).status, 200)
  await f.send(room.id, 'Keep it to one turn.')
  await f.idle(room.id)
  assert.equal(planned, 2)
  assert.equal(calls.length, 3)
})

test('Comms queues agent work behind all four occupied desk leases and starts only when a slot is released', standard, async t => {
  const agents = ['claude', 'codex', 'dsh', 'zcode', 'antigravity']
  const releases = new Map()
  const started = []
  const f = await fixture(t, { commsOptions: { discuss: async ({ agent, signal }) => {
    started.push(agent)
    await new Promise((resolve, reject) => {
      releases.set(agent, resolve)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    return agent + ' finished.'
  } } })
  const first = await f.create({ name: 'Four-agent panel', members: agents.slice(0, 4) })
  const second = await f.create({ name: 'One-agent panel', members: [agents[4]] })
  await f.send(first.id, '@all Check this plan.')
  await eventually(() => started.length, count => count === 4)
  await f.send(second.id, '@antigravity Check this alternative.')
  await eventually(async () => (await f.request('/health')).body, health => health.queuedCount === 1)
  assert.equal(started.length, 4)
  releases.get('codex')()
  await eventually(() => started.includes('antigravity'), Boolean)
  releases.forEach(release => release())
  await Promise.all([f.idle(first.id), f.idle(second.id)])
  assert.equal(agentMessages(await f.messages(first.id)).length, 4)
  assert.equal(agentMessages(await f.messages(second.id)).length, 1)
})

test('Stop aborts a running turn and keeps the streaming bubble visibly aborted', standard, async t => {
  let running
  const f = await fixture(t, { commsOptions: { discuss: async ({ signal }) => {
    running = signal
    await delay(30_000, null, { signal })
    return 'Unexpected completion'
  } } })
  const room = await f.create({ members: ['codex'], leadEnabled: true, leadProvider: 'heuristic' })
  await f.send(room.id, 'Start a job.')
  await eventually(() => running, Boolean)
  const stopped = await f.request(f.roomPath(room.id) + '/stop', 'POST')
  assert.equal(stopped.status, 200)
  assert.equal(stopped.body.stopped, true)
  assert.equal(running.aborted, true)
  await f.idle(room.id)
  assert.deepEqual(agentMessages(await f.messages(room.id)).map(message => message.status), ['aborted'])
})

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, windowsHide: true })).stdout.trim()
}

async function repo(t) {
  const cwd = await temp(t)
  await git(cwd, 'init', '-b', 'main')
  await writeFile(path.join(cwd, 'draft.txt'), 'Baseline\n')
  await git(cwd, 'add', 'draft.txt')
  await git(cwd, '-c', 'user.name=Mattie Test', '-c', 'user.email=mattie-test@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Test fixture')
  return cwd
}

test('Fleet compares tracked patches and edits to previously untracked files without reading their contents', standard, async t => {
  const cwd = await repo(t)
  const workspace = { cwd, root: cwd }
  await writeFile(path.join(cwd, 'new.txt'), 'Local')
  const before = await captureWorkspace(workspace)
  await writeFile(path.join(cwd, 'draft.txt'), 'Revised\n')
  await writeFile(path.join(cwd, 'new.txt'), 'Private untracked contents')
  await writeFile(path.join(cwd, '.env.private'), 'Hidden')
  const after = await captureWorkspace(workspace, undefined, before)
  const review = fleetReview(before, after, text => text)
  assert.deepEqual(review.files.map(file => file.path), ['draft.txt', 'new.txt'])
  assert.ok(review.files[0].lines.includes('-Baseline'))
  assert.ok(review.files[0].lines.includes('+Revised'))
  assert.equal(review.files[1].preexisting, true)
  assert.deepEqual(review.files[1].lines, [])
  assert.doesNotMatch(JSON.stringify(review), /Private untracked contents|\.env\.private/)
})

test('Git guard switches a clean primary branch and preserves a dirty primary branch', standard, async t => {
  const clean = await repo(t)
  const dirty = await repo(t)
  const now = new Date(2026, 11, 3, 14, 17)
  const result = await prepareWorkspaceGit({ workspaceDir: clean, name: 'Coursework Lab' }, { now })
  assert.match(result.branch, /^mattie\/coursework-lab-20261203-1417/)
  assert.equal(await git(clean, 'branch', '--show-current'), result.branch)
  await writeFile(path.join(dirty, 'draft.txt'), 'Uncommitted work\n')
  const check = await prepareWorkspaceGit({ workspaceDir: dirty, name: 'Coursework Lab' }, { now })
  assert.match(check.warning, /uncommitted changes/)
  assert.equal(await git(dirty, 'branch', '--show-current'), 'main')
  assert.equal(await readFile(path.join(dirty, 'draft.txt'), 'utf8'), 'Uncommitted work\n')
})

test('the workspace launch and installed-hook approvals share one desk lease with chat, and promote to one pending Todo', standard, async t => {
  const workspaceDir = await repo(t)
  const f = await fixture(t, { commsOptions: { workspaceProvider: 'mock', runner: async input => {
    assert.equal(input.provider, 'mock')
    assert.equal(input.cwd.toLowerCase(), workspaceDir.toLowerCase())
    assert.match(input.prompt, /Never read or write \.env/)
    input.onLog('stdout', 'Preparing a workspace patch.')
    const response = await fetch(input.env.MATTIE_BRIDGE_URL + '/api/approval/request', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: input.signal,
      body: JSON.stringify({ sessionId: input.env.MATTIE_COMMS_SESSION_ID, provider: 'Codex',
        summary: 'Approve the mock review?', command: 'Review patch' }),
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).decision, 'approve')
    await writeFile(path.join(workspaceDir, 'draft.txt'), 'Updated and reviewed\n')
    input.onLog('stdout', 'Reviewed draft.')
    return { exitCode: 0, verification: 'mock' }
  } } })
  const desk = await f.socket()
  const chat = await f.socket()
  chat.send({ type: 'comms.subscribe' })
  await chat.wait(frame => frame.type === 'comms_summary')
  const room = await f.create({ roomType: 'workspace', workspaceDir, members: ['codex'] })
  await f.send(room.id, '@codex Review the draft.')
  const firstGate = await desk.wait(frame => frame.slot?.status === 'NEEDS_APPROVAL')
  const firstId = firstGate.slot.pendingApproval.id
  const matchesCard = (id, status) => frame => frame.type === 'comms_message' &&
    frame.message.cards?.some(card => card.type === 'approval' && card.id === id && card.status === status)
  await chat.wait(matchesCard(firstId, 'pending'))
  desk.send({ type: 'approve', slotId: firstGate.slot.id, approvalId: firstId })
  await chat.wait(matchesCard(firstId, 'approved'))
  await desk.wait(frame => frame.slot?.status === 'CODING')

  const hook = await desk.wait(frame => frame.slot?.pendingApproval?.command === 'Review patch')
  assert.equal(hook.slot.id, firstGate.slot.id)
  const hookId = hook.slot.pendingApproval.id
  await chat.wait(matchesCard(hookId, 'pending'))
  // The Comms button sends the same opaque approval ID over the desktop WebSocket protocol.
  chat.send({ type: 'approve', approvalId: hookId })
  await chat.wait(matchesCard(hookId, 'approved'))
  await f.idle(room.id)
  const message = agentMessages(await f.messages(room.id)).find(item => item.status === 'done')
  assert.ok(message?.cards.some(card => card.type === 'summary' && card.changedFiles.includes('draft.txt')))
  assert.ok(message?.cards.some(card => card.type === 'diff' && card.lines.some(line => line.startsWith('+Updated'))))
  const promotion = '/api/comms/messages/' + message.id + '/promote-todo'
  const todo = (await f.request(promotion, 'POST')).body.todo
  assert.equal(todo.status, 'pending_approval')
  assert.equal(todo.targetDir, workspaceDir)
  assert.equal((await f.request(promotion, 'POST')).body.todo.id, todo.id)
  const board = (await f.request('/api/workbench')).body
  assert.equal(board.todos.length, 1)
  assert.equal(board.inbox.find(item => item.id === todo.inboxId).status, 'triaged')
})

test('Fleet rejects overlapping plans before dispatch, gates each assignment and saves one review', { timeout: 25000 }, async t => {
  const workspaceDir = await temp(t)
  const dataDir = await temp(t)
  const prompts = []
  const f = await fixture(t, { dataDir, commsOptions: { workspaceProvider: 'mock', runner: async ({ prompt, cwd }) => {
    prompts.push(prompt)
    const file = prompt.includes('fix layout') ? 'layout.ts' : 'cases.ts'
    await writeFile(path.join(cwd, file), 'sample')
    await writeFile(path.join(cwd, '.env.sample'), 'excluded')
    return { exitCode: 0, verification: 'mock' }
  } } })
  const desk = await f.socket()
  const room = await f.create({ roomType: 'workspace', workspaceDir, members: ['claude', 'codex'] })
  const endpoint = f.roomPath(room.id)
  const plan = { workspaceDir, mode: 'parallel', goal: 'Polish search', tasks: [
    { agent: 'codex', task: 'fix layout', paths: ['layout.ts'] },
    { agent: 'claude', task: 'add checks', paths: ['cases.ts'] },
  ] }
  const dispatch = body => f.request(endpoint + '/fleet', 'POST', body)
  for (const scope of ['LAYOUT.ts', 'layout.ts/sub', '../secret', 'src/.env.local', '.git/config', 'C:\\work', '/tmp', '*']) {
    const candidate = structuredClone(plan)
    candidate.tasks[1].paths = [scope]
    assert.ok([400, 409].includes((await dispatch(candidate)).status), scope)
  }
  assert.equal((await dispatch({ ...plan, workspaceDir: dataDir })).status, 409)
  assert.equal((await dispatch({ ...plan, tasks: [plan.tasks[0], plan.tasks[0]] })).status, 400)
  assert.equal((await f.messages(room.id)).length, 0)
  const started = await dispatch(plan)
  assert.equal(started.status, 202)
  assert.equal((await f.request(endpoint + '/stop', 'POST', { runId: 'expired' })).status, 409)
  assert.equal((await dispatch(plan)).status, 409)
  const gates = await eventually(() => new Map(desk.frames.filter(frame => frame.slot?.pendingApproval)
    .map(({ slot }) => [slot.id, slot.pendingApproval.id])), map => map.size === 2)
  const [active] = (await f.state()).activeRoomRuns
  assert.equal(active.fleetId, started.body.message.id)
  assert.equal(active.phase, 'running')
  assert.equal(active.pendingCount, 2)
  assert.equal(prompts.length, 0)
  for (const [slotId, approvalId] of gates) desk.send({ type: 'approve', slotId, approvalId })
  await f.idle(room.id)
  assert.equal(prompts.length, 2)
  assert.equal(prompts.filter(prompt => prompt.includes('fix layout') && !prompt.includes('add checks')).length, 1)
  assert.equal(prompts.filter(prompt => prompt.includes('add checks') && !prompt.includes('fix layout')).length, 1)
  const [message] = await f.messages(room.id)
  assert.deepEqual(message.review.files.map(file => file.path), ['cases.ts', 'layout.ts'])
  assert.ok(message.review.files.every(file => !file.lines.length))
  const input = { messageId: message.id, index: 0, version: 0, reviewed: true, note: 'Check the empty state' }
  assert.equal((await f.request(endpoint + '/review', 'POST', { ...input, note: 'x'.repeat(801) })).status, 400)
  assert.equal((await f.request(endpoint + '/review', 'POST', input)).status, 200)
  assert.equal((await f.request(endpoint + '/review', 'POST', input)).status, 409)
  assert.equal((await f.request(f.roomPath('dm-claude') + '/review', 'POST', input)).status, 404)
  await f.bridge.close()
  const reopened = await fixture(t, { dataDir })
  const [persisted] = await reopened.messages(room.id)
  assert.equal(persisted.review.version, 1)
  assert.equal(persisted.review.files[0].reviewed, true)
  assert.equal(persisted.review.files[0].note, input.note)
  assert.equal(persisted.review.files[1].reviewed, false)
})

test('Fleet gates cross-file dependencies, preserves them on reload and rejects forward links', { timeout: 20000 }, async t => {
  const workspaceDir = await temp(t)
  const dataDir = await temp(t)
  const prompts = []
  const f = await fixture(t, { dataDir, commsOptions: { workspaceProvider: 'mock', runner: async ({ prompt }) => {
    prompts.push(prompt)
    return { exitCode: 0, verification: 'mock' }
  } } })
  assert.equal((await f.state()).fleetDependencies, true)
  const desk = await f.socket()
  const room = await f.create({ roomType: 'workspace', workspaceDir, members: ['codex', 'claude', 'zcode'] })
  const plan = { workspaceDir, mode: 'auto', goal: 'Search result navigation', tasks: [
    { agent: 'codex', task: 'Add history', paths: ['src/search.ts'] },
    { agent: 'claude', task: 'Test navigation', paths: ['tests/search.ts'], after: ['codex'] },
    { agent: 'zcode', task: 'Document behavior', paths: ['docs/search.md'], after: ['claude'] },
  ] }
  const dispatch = tasks => f.request(f.roomPath(room.id) + '/fleet', 'POST', { ...plan, tasks })
  const cycle = structuredClone(plan.tasks)
  cycle[0].after = ['zcode']
  assert.equal((await dispatch(cycle)).status, 400)
  assert.deepEqual(await f.messages(room.id), [])
  assert.equal((await dispatch(plan.tasks)).status, 202)
  const first = await desk.wait(frame => frame.slot?.pendingApproval)
  assert.deepEqual(agentMessages(await f.messages(room.id)).map(item => item.senderId), ['codex'])
  assert.equal(prompts.length, 0)
  const approvalId = first.slot.pendingApproval.id
  desk.send({ type: 'approve', approvalId })
  const next = await desk.wait(frame => frame.slot?.pendingApproval && frame.slot.pendingApproval.id !== approvalId)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Add history/)
  assert.doesNotMatch(prompts[0], /Test navigation/)
  desk.send({ type: 'abort', approvalId: next.slot.pendingApproval.id })
  await f.idle(room.id)
  assert.equal(prompts.length, 1)
  await f.bridge.close()
  const reopened = await fixture(t, { dataDir })
  const transcript = await reopened.messages(room.id)
  assert.deepEqual(transcript[0].fleet.tasks, plan.tasks)
  assert.deepEqual(agentMessages(transcript).map(item => [item.senderId, item.status]),
    [['codex', 'done'], ['claude', 'aborted']])
})

test('Fleet stops a serial plan on a declined turn and leaves later work unstarted', standard, async t => {
  const workspaceDir = await temp(t)
  let started = 0
  const f = await fixture(t, { commsOptions: { workspaceProvider: 'mock', runner: async () => { started++; return { exitCode: 0 } } } })
  const desk = await f.socket()
  const room = await f.create({ roomType: 'workspace', workspaceDir, members: ['claude', 'codex'] })
  const response = await f.request(f.roomPath(room.id) + '/fleet', 'POST', {
    workspaceDir, mode: 'serial', goal: 'Rename field', tasks: [
      { agent: 'codex', task: 'Rename field', paths: ['src'] },
      { agent: 'claude', task: 'Update users', paths: ['src/index.ts'] },
    ],
  })
  assert.equal(response.status, 202)
  const { slot } = await desk.wait(frame => frame.slot?.pendingApproval)
  desk.send({ type: 'abort', slotId: slot.id, approvalId: slot.pendingApproval.id })
  await f.idle(room.id)
  const transcript = await f.messages(room.id)
  assert.equal(started, 0)
  assert.ok(transcript[0].finishedAt)
  assert.deepEqual(agentMessages(transcript).map(item => [item.senderId, item.status]), [['codex', 'aborted']])
})

test('explicit workspace mentions can hold separate approved slots in one checkout', standard, async t => {
  const workspaceDir = await temp(t)
  const started = []
  let release
  const barrier = new Promise(resolve => { release = resolve })
  t.after(release)
  const f = await fixture(t, { commsOptions: { workspaceProvider: 'mock', runner: async input => {
    started.push(input)
    await Promise.race([barrier, delay(4500, undefined, { signal: input.signal, ref: false })])
    return { exitCode: 0, verification: 'mock' }
  } } })
  const desk = await f.socket()
  const room = await f.create({ roomType: 'workspace', workspaceDir, members: ['claude', 'codex', 'dsh'] })
  await f.send(room.id, '@claude and @codex Check separate parts of the coursework.')
  const approvals = await eventually(
    () => desk.frames.filter(frame => frame.slot?.pendingApproval),
    frames => new Set(frames.map(frame => frame.slot.id)).size === 2,
  )
  const distinct = new Map(approvals.map(frame => [frame.slot.id, frame.slot.pendingApproval.id]))
  for (const [slotId, approvalId] of distinct) desk.send({ type: 'approve', slotId, approvalId })
  await eventually(() => started.length, count => count === 2)
  assert.ok(started.every(input => input.cwd.toLowerCase() === workspaceDir.toLowerCase()))
  assert.ok(started.every(input => /Avoid overlapping edits/.test(input.prompt)))
  release()
  await f.idle(room.id)
  assert.deepEqual(agentMessages(await f.messages(room.id)).map(message => message.senderId).sort(), ['claude', 'codex'])
})

test('workspace runner and Comms history receive the guidance from a desk adjustment', standard, async t => {
  const workspaceDir = await temp(t)
  let resolution
  const f = await fixture(t, { commsOptions: { workspaceProvider: 'mock', runner: async input => {
    resolution = await input.askPatchApproval({ command: 'Edit draft.txt', summary: 'Apply the updated draft?' })
    return { exitCode: 0 }
  } } })
  const desk = await f.socket()
  const room = await f.create({ roomType: 'workspace', workspaceDir, members: ['codex'] })
  await f.send(room.id, '@codex Review the draft.')
  const launch = (await desk.wait(frame => frame.slot?.pendingApproval?.command.includes('Run Codex'))).slot
  desk.send({ type: 'approve', slotId: launch.id, approvalId: launch.pendingApproval.id })
  const patch = (await desk.wait(frame => frame.slot?.pendingApproval?.command === 'Edit draft.txt')).slot
  const guidance = 'Preserve the current introduction.'
  desk.send({ type: 'abort', slotId: patch.id, approvalId: patch.pendingApproval.id, guidance })
  await f.idle(room.id)
  assert.equal(resolution?.decision, 'abort')
  assert.equal(resolution.guidance, guidance)
  const message = agentMessages(await f.messages(room.id))[0]
  const card = message.cards.find(card => card.id === patch.pendingApproval.id)
  assert.equal(card.status, 'aborted')
  assert.equal(card.guidance, guidance)
})

test('chat HTTP and WebSocket reject extensions, external trusted origins and invalid Host headers', standard, async t => {
  const origin = 'https://external.example'
  const f = await fixture(t, { origins: origin })
  assert.equal((await f.request('/api/comms/state', 'GET', undefined, { Origin: origin })).status, 403)
  assert.equal((await f.request('/api/comms/state', 'OPTIONS', undefined, { Origin: origin })).status, 403)
  const wrongHostStatus = await new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port: f.bridge.port, path: '/api/comms/state',
      headers: { Host: 'example.invalid:' + f.bridge.port } }, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject)
  })
  assert.equal(wrongHostStatus, 403)
  assert.equal((await f.request('/api/comms/state', 'GET', undefined, { Origin: 'chrome-extension://' + 'a'.repeat(32) })).status, 403)
  const external = await f.socket(origin)
  external.send({ type: 'comms.request', id: 'blocked', method: 'GET', path: '/api/comms/state' })
  assert.equal((await external.wait(frame => frame.id === 'blocked')).status, 403)
  const local = await f.socket()
  local.send({ type: 'comms.request', id: 'accepted', method: 'GET', path: '/api/comms/state' })
  assert.equal((await local.wait(frame => frame.id === 'accepted')).body.rooms.length, 8)
  assert.ok(external.frames.every(frame => !frame.type.startsWith('comms_')))
})
