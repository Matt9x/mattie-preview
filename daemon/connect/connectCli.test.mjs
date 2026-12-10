import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../scripts/mattie-connect.mjs', import.meta.url))

test('Connect CLI detects live local sources and verifies a committed event in under 2 seconds', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-connect-cli-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const originalToken = process.env.MATTIE_INGEST_TOKEN
  delete process.env.MATTIE_INGEST_TOKEN
  let bridge
  try { bridge = await startBridge({ port: 0, dataDir, initializeWorkbench: true }) }
  finally { if (originalToken !== undefined) process.env.MATTIE_INGEST_TOKEN = originalToken }
  t.after(() => bridge.close())
  const t3 = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve, reject) => t3.once('listening', resolve).once('error', reject))
  t.after(() => new Promise(resolve => t3.close(resolve)))
  const env = { ...process.env, MATTIE_DATA_DIR: dataDir, MATTIE_INGEST_TOKEN: '',
    MATTIE_BRIDGE_URL: 'http://127.0.0.1:' + bridge.port, MATTIE_T3_URL: 'ws://127.0.0.1:' + t3.address().port,
    MATTIE_CLAUDE_SETTINGS_PATH: join(dataDir, 'absent-settings.json') }

  const detect = JSON.parse((await run(process.execPath, [cli, '--detect', '--json'], { env, timeout: 4000 })).stdout)
  assert.equal(detect.bridge, 'ready')
  assert.equal(detect.t3Serve, 'ready')
  assert.equal(detect.claudeCode, 'missing')
  assert.equal(detect.eventApi, 'ready')

  const started = performance.now()
  const { stdout } = await run(process.execPath, [cli, '--verify', '--json'], { env, timeout: 2300 })
  const totalMs = performance.now() - started
  const receipt = JSON.parse(stdout)
  assert.equal(receipt.verified, true)
  assert.equal(typeof receipt.eventId, 'string')
  assert.ok(totalMs < 2000, `verification took ${totalMs} ms including process startup`)
})
