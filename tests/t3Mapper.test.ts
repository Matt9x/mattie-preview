import test from 'node:test'
import assert from 'node:assert/strict'
import { T3Mapper } from '../src/core/adapters/t3Mapper'
import type { DeskEvent } from '../src/core/types'

// Unrelated projection fields are elided. Names and nesting follow the v0.1.13 shell/detail streams.
const row = (id: string, status = 'running') => ({
  id, title: 'Refactor ' + id, status, providerInstanceId: 'codex',
  activeRunId: status === 'running' ? 'run-' + id : null, archivedAt: null, deletedAt: null,
})
const shell = (threads: unknown[], snapshotSequence = 1) => ({
  kind: 'snapshot', snapshot: { snapshotSequence, threads, archivedThreads: [] },
})
const event = (sequence: number, type: string, payload: object, threadId = 'a') => ({
  kind: 'event', sequence, event: { id: 'event-' + sequence, threadId, runId: 'run-' + threadId, type, payload },
})
const item = (seq: number, type: string, fields: object, threadId = 'a') =>
  event(seq, 'turn-item.updated', { threadId, runId: 'run-' + threadId, id: 'item-' + seq, type, status: 'running', ...fields }, threadId)
const request = (id: string, status: string, kind = 'command') => ({
  id, nodeId: 'node-a', kind, status, createdAt: '2026-12-01T09:00:00.000Z',
  responseCapability: { type: 'live', providerSessionId: 'session' },
})
const make = () => { const mapper = new T3Mapper(); mapper.shell(shell([row('a')])); return mapper }
const patch = (events: DeskEvent[]) => {
  const slot = events.findLast(event => event.type === 'slots.snapshot')?.slots.find(slot => slot.id === 't3:a')
  assert.ok(slot)
  return slot
}

test('reasoning, editing with a real patch, command execution, and completion', () => {
  const m = make()
  const reasoning = patch(m.thread('a', item(2, 'reasoning', { text: 'Tracing the transaction.' })))
  assert.equal(reasoning.status, 'THINKING')
  assert.equal(reasoning.lastLog, 'Tracing the transaction.')
  const edited = patch(m.thread('a', item(3, 'file_change', { fileName: 'src/a.ts', diffStr: '@@ -1 +1 @@\n-old\n+new' })))
  assert.equal(edited.status, 'CODING')
  assert.deepEqual(edited.diff, { path: 'src/a.ts', lines: ['@@ -1 +1 @@', '-old', '+new'] })
  assert.equal(patch(m.thread('a', item(4, 'command_execution', { input: 'npm test' }))).lastLog, '$ npm test')
  assert.equal(patch(m.thread('a', item(5, 'dynamic_tool', { toolName: 'typecheck' }))).status, 'TOOL_EXEC')
  const result = patch(m.thread('a', event(6, 'run.updated', { id: 'run-a', threadId: 'a', status: 'completed' })))
  assert.equal(result.status, 'COMPLETED')
  assert.equal(result.progress, 1)
  assert.equal(m.target('t3:a')?.runId, undefined)
  assert.deepEqual(m.thread('a', item(7, 'reasoning', { text: 'Late output' })), [])
})

test('retains exact command output and reconciles a late exit code after the run ends', () => {
  const m = make()
  const command = { id: 'command-a', ordinal: 4, input: 'npm test' }
  const initial = patch(m.thread('a', item(2, 'command_execution', command)))
  assert.deepEqual(initial.commandOutput, {
    id: 'command-a', command: 'npm test', text: '', truncated: false, running: true, exitCode: null,
  })
  assert.equal(patch(m.commandOutput('a', 'command-a', {
    kind: 'replace', text: '  first line\r\n', truncated: true, running: true,
  })).lastLog, '$ npm test')
  const tail = patch(m.commandOutput('a', 'command-a', {
    kind: 'append', text: 'second line  \n', truncated: false, running: true,
  }))
  assert.equal(tail.commandOutput?.text, '  first line\r\nsecond line  \n')
  assert.equal(tail.commandOutput?.truncated, true)
  const runCompleted = patch(m.thread('a', event(3, 'run.updated', { id: 'run-a', threadId: 'a', status: 'completed' })))
  assert.equal(runCompleted.commandOutput?.running, true)
  const terminal = patch(m.thread('a', item(4, 'command_execution', {
    ...command, status: 'completed', exitCode: 0,
  })))
  assert.equal(terminal.status, 'COMPLETED')
  assert.deepEqual(terminal.commandOutput, { ...tail.commandOutput, running: false, exitCode: 0 })
})

test('retains only the latest command and bounds a streamed output tail', () => {
  const m = make()
  const older = { id: 'first', ordinal: 1, input: 'first' }
  const newer = { id: 'second', ordinal: 2, input: 'second' }
  m.thread('a', item(2, 'command_execution', older))
  m.thread('a', item(3, 'command_execution', newer))
  m.thread('a', item(4, 'command_execution', { ...older, status: 'completed', exitCode: 3 }))
  assert.deepEqual(m.commandOutput('a', 'first', {
    kind: 'replace', text: 'old output', truncated: false, running: false,
  }), [])
  const bounded = patch(m.commandOutput('a', 'second', {
    kind: 'replace', text: 'prefix' + 'x'.repeat(20_000) + '\nlast  ', truncated: false, running: true,
  })).commandOutput
  assert.ok(bounded)
  assert.equal(bounded.id, 'second')
  assert.equal(bounded.text.length, 16_384)
  assert.equal(bounded.text.endsWith('\nlast  '), true)
  assert.equal(bounded.truncated, true)
})

test('hydrates completed command output from a fresh thread snapshot without regressing run status', () => {
  const m = new T3Mapper()
  m.shell(shell([row('a', 'completed')]))
  const selection = patch(m.thread('a', { kind: 'snapshot', snapshotSequence: 8, projection: {
    thread: { id: 'a' }, nodes: [], runtimeRequests: [],
    runs: [
      { threadId: 'a', id: 'old-run', ordinal: 1, status: 'completed' },
      { threadId: 'a', id: 'recent-run', ordinal: 2, status: 'completed' },
    ],
    turnItems: [
      { type: 'command_execution', threadId: 'a', runId: 'old-run', id: 'old-cmd', ordinal: 8,
        input: 'old', output: 'old', status: 'completed', exitCode: 0 },
      { type: 'command_execution', threadId: 'a', runId: 'recent-run', id: 'recent-cmd', ordinal: 1,
        input: 'recent', output: ' result\n', status: 'failed', exitCode: 7 },
    ],
  } }))
  assert.equal(selection.status, 'COMPLETED')
  assert.deepEqual(selection.commandOutput, {
    id: 'recent-cmd', command: 'recent', text: ' result\n', truncated: false, running: false, exitCode: 7,
  })
  assert.equal(m.commandTarget('a'), undefined)
})

test('only live approval requests become actionable, with the matching prompt and timestamp', () => {
  const m = make()
  m.thread('a', item(2, 'file_change', { fileName: 'schema.sql', oldStr: 'a', newStr: 'b' }))
  m.thread('a', item(3, 'approval_request', { requestId: 'p1', requestKind: 'command', prompt: 'migrate up', reason: 'Apply the migration?' }))
  assert.equal(m.approval('p1'), undefined)
  const pending = patch(m.thread('a', event(4, 'runtime-request.updated', request('p1', 'pending'))))
  assert.equal(pending.status, 'NEEDS_APPROVAL')
  assert.equal(pending.pendingApproval?.command, 'migrate up')
  assert.equal(pending.pendingApproval?.requestedAt, Date.parse('2026-12-01T09:00:00.000Z'))
  assert.equal(pending.diff, undefined)
  assert.equal(m.approval('p1')?.threadId, 'a')
  assert.equal(patch(m.thread('a', event(5, 'runtime-request.updated', request('p1', 'resolved')))).status, 'CODING')
  assert.equal(m.approval('p1'), undefined)
  m.thread('a', event(6, 'runtime-request.updated', request('form', 'pending', 'user_input')))
  m.thread('a', event(7, 'runtime-request.updated', { ...request('dead', 'pending'), responseCapability: { type: 'not_resumable' } }))
  assert.equal(m.approval('form'), undefined)
  assert.equal(m.approval('dead'), undefined)
})

test('hydrates the active run, its request, diff, and held queue from a thread snapshot', () => {
  const m = make()
  const result = m.thread('a', { kind: 'snapshot', snapshotSequence: 12, projection: {
    thread: { id: 'a' }, runs: [
      { threadId: 'a', id: 'old', ordinal: 1, status: 'completed' },
      { threadId: 'a', id: 'run-a', ordinal: 2, status: 'running' },
      { threadId: 'a', id: 'next', ordinal: 3, status: 'queued', queueHeld: true },
    ], nodes: [{ id: 'node-a', runId: 'run-a' }], runtimeRequests: [request('p', 'pending', 'file-change')],
    turnItems: [
      { threadId: 'a', runId: 'run-a', nodeId: 'node-a', ordinal: 2, type: 'file_change', fileName: 'a.ts', diffStr: '+z' },
      { threadId: 'a', runId: 'old', ordinal: 3, type: 'command_execution', input: 'old command' },
    ],
  } })
  assert.equal(patch(result).diff?.path, 'a.ts')
  assert.deepEqual(m.approval('p'), { threadId: 'a', approvalId: 'p', runId: 'run-a', queueHeld: true })
  m.thread('a', event(13, 'run.updated', { id: 'next', threadId: 'a', status: 'queued', queueHeld: false }))
  assert.equal(m.target('t3:a')?.queueHeld, false)
  assert.equal(m.target('t3:a')?.runId, 'run-a')
})

test('keeps all threads routable and releases only removed or stale targets', () => {
  const m = new T3Mapper()
  const threads = ['e', 'd', 'b', 'a', 'c'].map(id => row(id))
  const snapshots = m.shell(shell(threads))
  assert.deepEqual(m.threadIds(), ['a', 'b', 'c', 'd', 'e'])
  assert.equal(snapshots.findLast(event => event.type === 'slots.snapshot')?.slots.length, 5)
  assert.equal(m.target('t3:e')?.runId, 'run-e')
  const overflow = m.thread('e', item(2, 'reasoning', { text: 'Off desk' }, 'e'))
  const snapshot = overflow.findLast(event => event.type === 'slots.snapshot')
  assert.equal(snapshot?.logs?.at(-1)?.sessionId, 't3:e')
  m.resetCursors()
  assert.equal(m.target('t3:a'), undefined)
  m.shell(shell([...threads].reverse()))
  assert.deepEqual(m.threadIds(), ['a', 'b', 'c', 'd', 'e'])
  m.shell({ kind: 'thread.removed', location: 'active', sequence: 4, threadId: 'b' })
  assert.deepEqual(m.threadIds(), ['a', 'c', 'd', 'e'])
  assert.equal(m.target('t3:b'), undefined)
  assert.deepEqual(m.thread('b', item(5, 'command_execution', { input: 'stale' }, 'b')), [])
  assert.equal(m.target('slot-1'), undefined)
})

test('ignores unknown, malformed, duplicate, cross-thread and obsolete-run frames', () => {
  const m = make()
  for (const frame of [null, [], '', { kind: 'future' }, { kind: 'snapshot', projection: {} },
    event(-1, 'turn-item.updated', {}), event(2, 'unrecognized', {}), item(3, 'reasoning', { text: 'wrong' }, 'b'),
    item(4, 'file_change', { fileName: 'a', runId: 'old' })]) {
    assert.deepEqual(m.thread('a', frame), [])
  }
  assert.deepEqual(m.shell({ kind: 'snapshot', snapshot: { snapshotSequence: 3, threads: 'wrong' } }), [])
  const valid = item(5, 'file_change', { fileName: 'a', diffStr: '+b' })
  assert.equal(patch(m.thread('a', valid)).status, 'CODING')
  assert.deepEqual(m.thread('a', valid), [])
  assert.deepEqual(m.thread('a', item(4, 'reasoning', { text: 'late' })), [])
})

test('interleaved shell and thread subscriptions preserve active work and reject old approvals', () => {
  const m = make()
  m.thread('a', item(8, 'file_change', { fileName: 'model.ts', diffStr: '+model' }))
  const renamed = patch(m.shell({ kind: 'thread.updated', location: 'active', sequence: 9,
    thread: { ...row('a'), title: 'Renamed thread' } }))
  assert.equal(renamed.name, 'Renamed thread')
  assert.equal(renamed.status, 'CODING')
  m.shell({ kind: 'thread.updated', location: 'active', sequence: 15, thread: { ...row('a'), activeRunId: 'new' } })
  const late = event(10, 'runtime-request.updated', request('old-request', 'pending'))
  const { runId: _oldRun, ...withoutRun } = late.event
  assert.deepEqual(m.thread('a', { ...late, event: withoutRun }), [])
  assert.equal(m.approval('old-request'), undefined)
  assert.equal(m.target('t3:a')?.runId, 'new')
})

test('stream readiness depends on validated snapshots even when hydration emits no changes', () => {
  const m = new T3Mapper()
  assert.equal(m.shellReady, false)
  m.shell(shell([row('a', 'idle')]))
  assert.equal(m.shellReady, true)
  assert.equal(m.threadReady('a'), false)
  m.thread('a', { kind: 'snapshot', snapshotSequence: 2, projection: { thread: { id: 'a' } } })
  assert.equal(m.threadReady('a'), false)
  assert.deepEqual(m.thread('a', { kind: 'snapshot', snapshotSequence: 2,
    projection: { thread: { id: 'a' }, runs: [], nodes: [], runtimeRequests: [], turnItems: [] } }), [])
  assert.equal(m.threadReady('a'), true)
  m.resetCursors()
  assert.equal(m.threadReady('a'), false)
  assert.equal(m.shellReady, false)
})
