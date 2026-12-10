import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { on, once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'
import { openIntentStore } from '../attention/intentStore.mjs'

const producer = { source: 'test', sessionId: 'step-a', project: 'Local fixture', provider: 'Local', summary: 'Completed schema update' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim()

async function fixture(t) {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, 'mattie-causal-bridge-'))
  let bridge
  t.after(async () => {
    await bridge?.close()
    assert.equal(dirname(await realpath(root)), temp)
    await rm(root, { recursive:true, force:true })
  })
  const directory = join(root, 'data')
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  git(cwd, 'init', '-q')
  git(cwd, 'config', 'user.name', 'Mattie fixture')
  git(cwd, 'config', 'user.email', 'mattie-fixture@example.invalid')
  git(cwd, 'config', 'core.autocrlf', 'false')
  await writeFile(join(cwd, 'schema.txt'), 'baseline\n')
  await writeFile(join(cwd, 'other.txt'), 'unrelated\n')
  git(cwd, 'add', '--', 'schema.txt', 'other.txt')
  git(cwd, 'commit', '-qm', 'fixture baseline')
  const baseCommit = git(cwd, 'rev-parse', 'HEAD')
  await writeFile(join(cwd, 'schema.txt'), 'agent result\n')
  git(cwd, 'commit', '-qam', 'fixture completed step')
  const start = async () => { bridge = await startBridge({ port:0, dataDir:directory, governanceWorkspaces:{ fixture:cwd } }) }
  await start()
  async function request(path, method = 'GET', body, headers = {}) {
    const res = await fetch('http://127.0.0.1:' + bridge.port + '/api/' + path, { method, signal:AbortSignal.timeout(10000),
      headers:{ ...(body && { 'Content-Type':'application/json' }), ...headers }, ...(body && { body:JSON.stringify(body) }) })
    return [res.status, await res.json()]
  }
  const [, secret] = await request('ingest-token')
  assert.ok(secret.token)
  const intake = body => request('intake/event', 'POST', { ...producer, ...body }, { Authorization:'Bearer ' + secret.token })
  const ws = new WebSocket('ws://127.0.0.1:' + bridge.port + '/ws')
  const messages = on(ws, 'message', { signal:AbortSignal.timeout(20000) })
  await once(ws, 'open')
  function send(frame) { ws.send(JSON.stringify(frame)) }
  async function next(predicate) {
    for (;;) {
      const { done, value } = await messages.next()
      if (done) throw new Error('Bridge closed before sending the governance frame.')
      const frame = JSON.parse(value[0])
      if (predicate(frame)) return frame
    }
  }
  send({ type:'attention.subscribe' })
  assert.equal((await next(frame => frame.type === 'causal_state')).revision, 0)
  return { cwd, directory, baseCommit, intake, request, send, next, start, stop: () => bridge.close() }
}

async function completed(f, stepId, sessionId = producer.sessionId, baseCommit = f.baseCommit) {
  const [, running] = await f.intake({ type:'progress', sessionId, intentScope:{ summary:'Execute bounded work', allowedPaths:['**'] } })
  assert.ok(running.slotId)
  const [status] = await f.intake({ type:'completed', sessionId, stepId, workspaceKey:'fixture', baseCommit,
    touchedPaths:['schema.txt'], preconditionPaths:['other.txt'], contractVersion:1, contextVersion:1 })
  assert.equal(status, 200)
  return 'bridge:' + running.slotId
}

test('Bridge sweeps completed steps, re-scopes current context, and restores only through a durable Orange Key approval', { timeout:30000 }, async t => {
  const f = await fixture(t)
  assert.equal((await f.intake({ type:'context_updated', workspaceKey:'fixture', contextVersion:1,
    fileFingerprints:{ 'other.txt':'revision-a' } }))[0], 200)
  const completedHead = git(f.cwd, 'rev-parse', 'HEAD')
  const key = await completed(f, 'causal-1', producer.sessionId, 'HEAD~1')
  const recorded = (await f.request('governance/causal'))[1]
  assert.equal(recorded.counts.valid, 1)
  assert.equal(recorded.steps[0].baseCommit, f.baseCommit)
  assert.equal(recorded.steps[0].completedHead, completedHead)
  assert.equal((await f.intake({ type:'context_updated', workspaceKey:'fixture', contextVersion:2, sessionId:'step-b',
    fileFingerprints:{ 'other.txt':'revision-b' } }))[0], 200)
  const drifted = await f.next(frame => frame.type === 'causal_state' && frame.counts.context_stale === 1)
  assert.equal(drifted.steps[0].invalidatedByContextVersion, 2)
  const [, scoped] = await f.request('governance/steps/causal-1/rescope', 'POST', { note:'Accepted changed assumption' })
  assert.equal(scoped.counts.rescoped, 1)
  assert.equal((await f.request('attention/contracts/' + encodeURIComponent(key), 'PUT', { forbiddenPaths:['schema.txt'] }))[0], 200)
  const invalidated = await f.next(frame => frame.type === 'causal_state' && frame.counts.intent_invalidated === 1)
  assert.equal(invalidated.steps[0].invalidatedByContractVersion, 2)
  await writeFile(join(f.cwd, 'other.txt'), 'unrelated new commit\n')
  git(f.cwd, 'commit', '-qam', 'HEAD relative ref advances')
  assert.notEqual(git(f.cwd, 'rev-parse', 'HEAD~1'), f.baseCommit)
  await writeFile(join(f.cwd, 'other.txt'), 'unrelated manual edit\n')

  const [bad] = await f.request('governance/steps/causal-1/rollback-request', 'POST', { cwd:f.cwd })
  assert.equal(bad, 400)
  const [pending, gate] = await f.request('governance/steps/causal-1/rollback-request', 'POST', {})
  assert.equal(pending, 202)
  assert.equal(gate.decisionCard.headline, 'Roll back invalidated step?')
  assert.equal(gate.decisionCard.intentStatus, 'high_risk')
  assert.equal(await readFile(join(f.cwd, 'schema.txt'), 'utf8'), 'agent result\n')
  const next = await f.next(frame => frame.type === 'slot' && frame.slot.pendingApproval?.id === gate.approvalId)
  assert.equal(next.slot.pendingApproval.causalStepId, 'causal-1')
  assert.equal(next.slot.pendingApproval.deskOnly, true)
  f.send({ type:'approve', id:'without-key', slotId:gate.slotId, approvalId:gate.approvalId })
  assert.equal((await f.next(frame => frame.type === 'control.response' && frame.id === 'without-key')).status, 403)
  f.send({ type:'approve', id:'with-key', slotId:gate.slotId, approvalId:gate.approvalId, actor:'desk-key' })
  const rolled = await f.next(frame => frame.type === 'causal_state' && frame.counts.rolled_back === 1)
  assert.equal(rolled.steps[0].status, 'rolled_back')
  assert.equal(await readFile(join(f.cwd, 'schema.txt'), 'utf8'), 'baseline\n')
  assert.equal(await readFile(join(f.cwd, 'other.txt'), 'utf8'), 'unrelated manual edit\n')
  const [, ledger] = await f.request('attention/ledger')
  assert.deepEqual(ledger.events.filter(event => event.stepId === 'causal-1').map(event => event.type),
    ['context_drifted', 'causal_rescoped', 'causal_invalidated', 'causal_rolled_back'])
  const [, proof] = await f.request('telemetry/proof')
  assert.equal(proof.causalInvalidationsCaught, 2)
  assert.equal(proof.causalRescoped, 1)
  assert.equal(proof.causalRolledBack, 1)
  const stored = JSON.parse(await readFile(join(f.directory, 'causal-state.json'), 'utf8'))
  assert.equal(stored.steps[0].status, 'rolled_back')
  assert.equal(stored.snapshots.length, 2)
})

test('Bridge preserves a clean user commit to the target from after the reported step', async t => {
  const f = await fixture(t)
  assert.equal((await f.intake({ type:'context_updated', workspaceKey:'fixture', contextVersion:1, fileFingerprints:{} }))[0], 200)
  const key = await completed(f, 'causal-user-commit', producer.sessionId)
  assert.equal((await f.request('attention/contracts/' + encodeURIComponent(key), 'PUT', { forbiddenPaths:['schema.txt'] }))[0], 200)
  await writeFile(join(f.cwd, 'schema.txt'), 'user changes after delivery\n')
  git(f.cwd, 'commit', '-qm', 'target edit after delivery', '--', 'schema.txt')

  const [status, result] = await f.request('governance/steps/causal-user-commit/rollback-request', 'POST', {})
  assert.equal(status, 409)
  assert.equal(result.blockReason, 'target_changed_since_completion')
  assert.equal(await readFile(join(f.cwd, 'schema.txt'), 'utf8'), 'user changes after delivery\n')
  assert.equal(git(f.cwd, 'status', '--porcelain'), '')
})

test('completed steps reject an unobserved context baseline and surface a same-version intent violation', async t => {
  const f = await fixture(t)
  await f.intake({ type:'context_updated', workspaceKey:'fixture', contextVersion:1, fileFingerprints:{ 'schema.txt':'a' } })
  await f.intake({ type:'context_updated', workspaceKey:'peer', contextVersion:2, fileFingerprints:{ 'schema.txt':'b' } })
  await f.intake({ type:'progress', intentScope:{ summary:'No schema edits', forbiddenPaths:['schema.txt'] } })
  const step = { type:'completed', stepId:'causal-version-test', workspaceKey:'fixture', touchedPaths:['schema.txt'], contractVersion:1 }
  for (const version of [0, 2]) {
    assert.equal((await f.intake({ ...step, contextVersion:version }))[0], 409)
  }
  assert.deepEqual((await f.request('governance/causal'))[1].steps, [])
  assert.equal((await f.intake({ ...step, contextVersion:1 }))[0], 200)
  const [invalid] = (await f.request('governance/causal'))[1].steps
  assert.equal(invalid.status, 'intent_invalidated')
  assert.equal(invalid.invalidatedByContractVersion, 1)
  assert.match(invalid.causalReason, /Delivered outside Contract v1/)
})

test('Bridge reconciles a durable intent amendment left incomplete before restart', { timeout:30000 }, async t => {
  const f = await fixture(t)
  await f.intake({ type:'context_updated', workspaceKey:'fixture', contextVersion:1, fileFingerprints:{ 'other.txt':'v1' } })
  const key = await completed(f, 'recover-intent')
  await f.stop()

  const contracts = await openIntentStore(f.directory)
  await contracts.amend(key, { forbiddenPaths:['schema.txt'] })
  await f.start()
  const [, state] = await f.request('governance/causal')
  assert.equal(state.steps[0].status, 'intent_invalidated')
  assert.equal(state.steps[0].invalidatedByContractVersion, 2)
  const [, ledger] = await f.request('attention/ledger')
  assert.equal(ledger.events.filter(event => event.stepId === 'recover-intent' && event.type === 'causal_invalidated').length, 1)
})

test('Bridge recovers an interrupted causal audit on restart and deduplicates a replay', { timeout:30000 }, async t => {
  const f = await fixture(t)
  await f.intake({ type:'context_updated', workspaceKey:'fixture', contextVersion:1, fileFingerprints:{ 'other.txt':'v1' } })
  await completed(f, 'recover-audit')
  const ledgerPath = join(f.directory, 'attention-ledger.json')
  const backup = ledgerPath + '.fixture-backup'
  await rename(ledgerPath, backup)
  await mkdir(ledgerPath)
  const change = { type:'context_updated', workspaceKey:'fixture', contextVersion:2, sessionId:'step-b', fileFingerprints:{ 'other.txt':'v2' } }
  try {
    assert.notEqual((await f.intake(change))[0], 200)
    const [, state] = await f.request('governance/causal')
    assert.equal(state.steps[0].status, 'context_stale')
  } finally {
    await rmdir(ledgerPath)
    await rename(backup, ledgerPath)
  }
  await f.stop()
  await f.start()
  assert.equal((await f.intake(change))[0], 200)
  const [, ledger] = await f.request('attention/ledger')
  assert.equal(ledger.events.filter(event => event.stepId === 'recover-audit' && event.type === 'context_drifted').length, 1)
  const [, proof] = await f.request('telemetry/proof')
  assert.equal(proof.causalInvalidationsCaught, 1)
})
