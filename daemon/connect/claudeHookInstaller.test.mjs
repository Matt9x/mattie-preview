import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectClaudeHooks, installClaudeHooks, uninstallClaudeHooks } from './claudeHookInstaller.mjs'
import { detectEnvironment } from './detector.mjs'
import { renderConfig } from '../../connectors/mattie-connect.mjs'

test('Claude installation previews exact operations and preserves the first backup and unrelated hooks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mattie-connect-claude-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'settings.json')
  const settings = { model: 'my-model', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'my-hook' }] }] } }
  const original = '\ufeff' + JSON.stringify(settings, null, 2).replaceAll('\n', '\r\n') + '\r\n'
  await writeFile(file, original)
  const env = { MATTIE_CLAUDE_SETTINGS_PATH: file }

  assert.equal(await inspectClaudeHooks({ env }), 'missing')
  const preview = await installClaudeHooks({ env, dryRun: true })
  assert.equal(preview.changed, true)
  assert.ok(preview.changes.some(change => change.event === 'SessionStart' && change.before === 0 && change.after === 1))
  assert.deepEqual(await readdir(directory), ['settings.json'])
  assert.equal(await readFile(file, 'utf8'), original)

  const installed = await installClaudeHooks({ env })
  assert.equal(installed.backup, file + '.mattie-backup')
  assert.equal(await readFile(installed.backup, 'utf8'), original)
  assert.equal(await inspectClaudeHooks({ env }), 'installed')
  assert.equal((await installClaudeHooks({ env })).changed, false)

  const edited = JSON.parse((await readFile(file, 'utf8')).replace(/^\ufeff/, ''))
  edited.hooks.Stop.push({ hooks: [{ type: 'command', command: 'added-after-install' }] })
  await writeFile(file, JSON.stringify(edited))
  await uninstallClaudeHooks({ env })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    ...settings, hooks: { ...settings.hooks, Stop: [{ hooks: [{ type: 'command', command: 'added-after-install' }] }] },
  })
  assert.equal(await readFile(installed.backup, 'utf8'), original)
  assert.equal((await uninstallClaudeHooks({ env })).changed, false)
})

test('missing and invalid Claude settings are handled without stray writes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mattie-connect-claude-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'nested', 'settings.json')
  assert.equal((await installClaudeHooks({ file, dryRun: true })).changed, true)
  assert.deepEqual(await readdir(directory), [])
  await installClaudeHooks({ file })
  assert.equal(await readFile(file + '.mattie-backup', 'utf8'), '{}\n')
  await writeFile(file, '{broken')
  await assert.rejects(uninstallClaudeHooks({ file }), /Invalid JSON/)
  assert.equal(await readFile(file, 'utf8'), '{broken')
})

test('Claude detection reports an earlier checkout as outdated and reapply repairs it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mattie-connect-stale-hooks-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'settings.json')
  const old = await renderConfig('claude', 'risky', { base: join(directory, 'previous checkout') })
  await writeFile(file, JSON.stringify(old))

  assert.equal(await inspectClaudeHooks({ file }), 'outdated')
  assert.deepEqual(await readdir(directory), ['settings.json'])
  await installClaudeHooks({ file })
  assert.equal(await inspectClaudeHooks({ file }), 'installed')
  assert.deepEqual(JSON.parse(await readFile(file + '.mattie-backup', 'utf8')), old)
})

test('detection uses injected probes and exposes states without configuration paths', async () => {
  const calls = []
  const report = await detectEnvironment({
    env: { MATTIE_BRIDGE_URL: 'http://127.0.0.1:19001', MATTIE_T3_URL: 'ws://127.0.0.1:19002' },
    inspectClaude: async () => 'disabled',
    probeBridge: async url => { calls.push(url.href); return true },
    probeT3: async url => { calls.push(url.href); return false },
    findCodex: async () => 'a path that must not be returned',
  })
  assert.deepEqual(report, { bridge: 'ready', claudeCode: 'disabled', t3Serve: 'offline', codexCli: 'available', eventApi: 'ready' })
  assert.deepEqual(calls.sort(), ['http://127.0.0.1:19001/', 'ws://127.0.0.1:19002/ws?orchestrationProtocol=2'])
})

test('an older healthy Bridge is detected without claiming support for universal intake', async () => {
  const report = await detectEnvironment({ env: {}, probeBridge: async () => ({ ok: true }),
    probeT3: async () => false, inspectClaude: async () => 'missing', findCodex: async () => null })
  assert.equal(report.bridge, 'ready')
  assert.equal(report.eventApi, 'offline')
})
