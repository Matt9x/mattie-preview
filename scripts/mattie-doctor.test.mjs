import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

async function fixtureDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mattie-doctor-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('doctor reports fixed loopback health, read-only storage, CLI readiness, and a masked local token', async t => {
  const { printDoctor } = await import('./mattie-doctor.mjs')
  const directory = await fixtureDirectory(t)
  const storage = path.join(directory, 'workbench.json')
  const token = 'isolated-pairing-fixture-a4f2'
  await writeFile(storage, '{}')
  await writeFile(path.join(directory, 'ingest-token'), token + '\n')
  const output = []
  await printDoctor({
    platform: 'linux', env: { MATTIE_DATA_DIR: directory, MATTIE_AGENT_CMD_CODEX: process.execPath,
      MATTIE_PLANNER_API_KEY: 'fixture-api-key', PATH: '' },
    print: line => output.push(line),
    async checkHealth(options) {
      assert.equal(options.bridgeUrl, 'http://127.0.0.1:4190')
      assert.ok(options.signal instanceof AbortSignal)
      return { ok: true, connectedClients: 0, activeSlots: 0 }
    },
  })
  const report = output.join('\n')
  assert.match(report, /Node.+linux/)
  assert.match(report, /Bridge http:\/\/127\.0\.0\.1:4190\/health · reachable/)
  assert.match(report, /Storage.+workbench\.json/)
  assert.match(report, /claude.+missing.*codex.+available.*zcode.+missing.*dsh.+missing.*antigravity.+missing/s)
  assert.match(report, /heuristic ready.*api key configured.*cli ready via codex/)
  assert.match(report, /configured · ends with \.\.\.a4f2/)
  assert.match(report, /chrome:\/\/extensions.+extensions[\\/]mattie-companion/s)
  assert.doesNotMatch(report, /fixture-api-key|isolated-pairing-fixture/)
  assert.equal(await readFile(storage, 'utf8'), '{}')
})

test('doctor reports a fresh install without initializing storage or creating an ingest token', async t => {
  const { printDoctor } = await import('./mattie-doctor.mjs')
  const directory = path.join(await fixtureDirectory(t), 'fresh')
  const output = []
  await printDoctor({ platform: 'linux', env: { MATTIE_DATA_DIR: directory, PATH: '', MATTIE_INGEST_TOKEN: 'tiny' },
    print: line => output.push(line), checkHealth: async () => { throw new Error('fixture offline') } })
  const report = output.join('\n')
  assert.match(report, /Bridge.+unreachable/)
  assert.match(report, /Storage.+not initialized/)
  assert.match(report, /heuristic ready.*api key missing.*cli missing/)
  assert.match(report, /Ingest token.+configured/)
  assert.match(report, /^WeChat ClawBot: Disconnected$/m)
  assert.doesNotMatch(report, /tiny/)
  await mkdir(directory)
})
