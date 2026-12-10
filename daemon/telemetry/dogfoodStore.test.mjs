import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { openDogfoodStore } from './dogfoodStore.mjs'
import { dogfoodPath, routeDogfood } from './dogfoodRoutes.mjs'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mattie-proof-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('records only real supplied measurements and durably serializes every increment', async t => {
  const directory = await fixture(t)
  const file = join(directory, 'dogfood-telemetry.json')
  let now = new Date(2026, 11, 5, 23, 59, 59).getTime()
  const first = now
  const store = await openDogfoodStore(directory, () => now)
  assert.equal(store.proof().startedAt, null)
  assert.deepEqual(await readdir(directory), [])
  await Promise.all([
    store.record('activity'), store.record('deep_work_ms', 135000),
    store.record('decision_evaluated', 'scope_conflict'), store.record('decision_evaluated', 'uncertain'),
    store.record('decision_evaluated', 'aligned'), store.record('approved'), store.record('adjusted'),
    store.record('aborted'), store.record('contract_amended'), store.record('causal_invalidated', 2),
    store.record('causal_rescoped'), store.record('causal_rolled_back'),
    ...Array.from({ length: 16 }, () => store.record('shielded')),
    store.record('reunion_recovered', 1000), store.record('reunion_recovered', 2000),
  ])
  now += 2000
  await store.record('reunion_recovered', 3000)
  await store.record('reunion_recovered', 14000)
  await store.close()
  const reopened = await openDogfoodStore(directory, () => now)
  assert.deepEqual(reopened.proof(), {
    startedAt: first, activeDays: ['2026-12-05', '2026-12-06'], deepWorkMinutes: 2.25, shieldedEventsCount: 16,
    decisionsEvaluated: 3, conflictsCaught: 1, uncertainCaught: 1, outcomes: { adjusted: 1, approved: 1, aborted: 1 },
    contractAmendments: 1, causalInvalidationsCaught: 2, causalRescoped: 1, causalRolledBack: 1,
    recoverySamples: 4, medianRecoverySec: 2.5, avgRecoverySec: 5,
  })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).reunionRecoverySamplesMs, [1000, 2000, 3000, 14000])
  assert.deepEqual(await readdir(directory), ['dogfood-telemetry.json'])
  await reopened.close()
})

test('bounds recovery samples and exports a fixed summary without private text', async t => {
  const directory = await fixture(t)
  const store = await openDogfoodStore(directory, () => new Date(2026, 11, 5, 12).getTime())
  const privateText = 'C:/Users/alice/PrivateRepo/.env'
  await assert.rejects(() => store.record(privateText, privateText))
  await assert.rejects(() => store.record('decision_evaluated', privateText))
  await assert.rejects(() => store.record('reunion_recovered', privateText))
  assert.equal(store.proof().startedAt, null)
  await Promise.all(Array.from({ length: 205 }, (_, index) => store.record('reunion_recovered', index * 1000)))
  assert.equal(store.proof().recoverySamples, 200)
  assert.equal(store.proof().medianRecoverySec, 104.5)
  const json = store.exportAnonymizedProof('json')
  assert.equal(json.recoverySamples, 200)
  assert.equal('reunionRecoverySamplesMs' in json, false)
  const markdown = store.exportAnonymizedProof('markdown')
  assert.match(markdown, /\| Median Reunion time \| 104\.5 s \|/)
  assert.doesNotMatch(markdown + JSON.stringify(json), /alice|PrivateRepo|\.env|[A-Z]:\//i)
  await store.close()
})

test('telemetry route validates the entire payload and reset does not fabricate activity', async t => {
  const directory = await fixture(t)
  const store = await openDogfoodStore(directory, () => 60000)
  assert.equal(dogfoodPath('/api/telemetry/export'), true)
  assert.equal(dogfoodPath('/api/telemetry/exported'), false)
  await assert.rejects(() => routeDogfood('POST', '/api/telemetry/reunion-recovered', { durationMs: 500, source: 'mock' }, store),
    { status: 400 })
  await assert.rejects(() => routeDogfood('GET', '/api/telemetry/export?format=html', undefined, store), { status: 400 })
  await assert.rejects(() => routeDogfood('GET', '/api/telemetry/reset', undefined, store), { status: 405 })
  assert.deepEqual(await routeDogfood('POST', '/api/telemetry/reunion-recovered', { durationMs: 1500 }, store), [200, { ok: true }])
  const [status, proof] = await routeDogfood('GET', '/api/telemetry/proof', undefined, store)
  assert.equal(status, 200)
  assert.equal(proof.medianRecoverySec, 1.5)
  assert.deepEqual(await routeDogfood('POST', '/api/telemetry/reset', {}, store), [200, { ok: true }])
  assert.equal(store.proof().medianRecoverySec, null)
  assert.deepEqual(store.proof().activeDays, [])
  assert.equal(store.proof().startedAt, null)
  await store.close()
})

test('does not overwrite corrupted local telemetry or ingest extra private fields', async t => {
  const directory = await fixture(t)
  const file = join(directory, 'dogfood-telemetry.json')
  const corrupted = JSON.stringify({ name: 'private field', path: '/Users/alice/project' })
  await writeFile(file, corrupted)
  await assert.rejects(() => openDogfoodStore(directory), /original file was preserved/i)
  assert.equal(await readFile(file, 'utf8'), corrupted)
})

test('Bridge counts real local decisions without counting the Connect verification ping', async t => {
  const { startBridge } = await import('../../bridge/mattie-bridge.mjs')
  const directory = await mkdtemp(join(tmpdir(), 'mattie-proof-bridge-'))
  const bridge = await startBridge({ port: 0, dataDir: directory })
  t.after(async () => {
    try { await bridge.close() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
      method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, data: await response.json() }
  }
  const { data: initial } = await request('/api/telemetry/proof')
  assert.equal(initial.startedAt, null)
  assert.equal((await request('/api/connect/test-ping', { method: 'POST', body: {} })).status, 200)
  // The setup ping completes automatically after 1600ms. Its derived events are synthetic too.
  const end = Date.now() + 5000
  while ((await request('/health')).data.activeSlots > 0 && Date.now() < end) await delay(50)
  assert.equal((await request('/health')).data.activeSlots, 0)
  assert.equal((await request('/api/telemetry/proof')).data.startedAt, null)

  const { data: { token } } = await request('/api/ingest-token')
  const approval = await request('/api/intake/event', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: {
    source: 'custom', sessionId: 'private-session', project: 'PrivateRepo', provider: 'codex', type: 'approval_requested',
    summary: 'Private user alice requested review', command: 'Edit prisma/schema.prisma', paths: ['prisma/schema.prisma'],
    intentScope: { summary: 'Business logic only', forbiddenPaths: ['prisma/schema.prisma'] },
  } })
  assert.equal(approval.status, 202)
  assert.equal(approval.data.decisionCard.intentStatus, 'scope_conflict')
  assert.equal((await request('/api/telemetry/reunion-recovered', { method: 'POST', body: { durationMs: 1840 } })).status, 200)
  const { data: proof } = await request('/api/telemetry/proof')
  assert.equal(proof.activeDays.length, 1)
  assert.equal(proof.decisionsEvaluated, 1)
  assert.equal(proof.conflictsCaught, 1)
  assert.equal(proof.medianRecoverySec, 1.84)
  for (const format of ['markdown', 'json']) {
    const result = await request('/api/telemetry/export?format=' + format)
    assert.equal(result.status, 200)
    assert.doesNotMatch(JSON.stringify(result.data), /PrivateRepo|alice|private-session|prisma\/schema/)
  }
  assert.equal((await request('/api/telemetry/proof', { headers: { Origin: 'https://external.invalid' } })).status, 403)
})
