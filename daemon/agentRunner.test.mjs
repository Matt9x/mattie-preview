import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startBridge } from '../bridge/mattie-bridge.mjs'
import * as runner from './agentRunner.mjs'
import { courseworkWorkflow } from './template.mjs'

async function temp(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mattie-agent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('Windows lookup follows absolute PATH entries, PATHEXT and literal overrides', async () => {
  assert.equal(typeof runner.resolveAgentCommand, 'function')
  const first = 'C:\\程序 Files\\agents'
  const second = 'D:\\other'
  const override = 'E:\\Tools (local)\\custom.bat'
  const files = new Set([
    first + '\\codex.cmd', first + '\\codex.exe', first + '\\agy.ps1',
    second + '\\dsh.exe', override,
  ].map(file => file.toLowerCase()))
  const options = { platform: 'win32', isExecutable: async file => files.has(file.toLowerCase()) }
  const env = { Path: `relative;"${first}";${second}`, Pathext: '.CMD;.EXE;.BAT', MATTIE_AGENT_CMD_CLAUDE: `"${override}"` }
  const find = (provider, overrides) => runner.resolveAgentCommand(provider, { ...env, ...overrides }, options)
  assert.equal(await find('codex'), first + '\\codex.CMD')
  assert.equal(await find('codex', { Pathext: '.EXE;.CMD' }), first + '\\codex.EXE')
  assert.equal(await find('dsh'), second + '\\dsh.EXE')
  assert.equal(await find('antigravity'), first + '\\agy.PS1')
  assert.equal(await find('claude'), override)
  assert.equal(await find('codex', { MATTIE_AGENT_CMD_CODEX: 'missing.exe' }), null)
  assert.equal(await find('zcode'), null)
})

test('absolute PATH lookup rejects directories and current-directory fallbacks', async t => {
  assert.equal(typeof runner.resolveAgentCommand, 'function')
  const root = await temp(t)
  const name = process.platform === 'win32' ? 'claude.cmd' : 'claude'
  await mkdir(path.join(root, name))
  assert.equal(await runner.resolveAgentCommand('claude', { PATH: root }), null)
  assert.equal(await runner.resolveAgentCommand('claude', { PATH: '.', MATTIE_AGENT_CMD_CLAUDE: './claude' }), null)
})

async function localCli(t, file, source) {
  const root = await temp(t)
  const bin = path.join(root, '程序 (fixture) & local %PATH%!')
  await mkdir(bin)
  if (process.platform === 'win32') {
    await writeFile(path.join(bin, 'fixture.cjs'), source)
    await writeFile(path.join(bin, file + '.cmd'), `@"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`)
    return { root, file: path.join(bin, file + '.cmd') }
  }
  const executable = path.join(bin, file)
  await writeFile(executable, '#!/usr/bin/env node\n' + source, { mode: 0o700 })
  return { root, file: executable }
}

test('headless CLI receives UTF-8 and multiline prompts only through stdin', async t => {
  const prompt = '作业 "多行" & (literal) %PATH%!\n--sandbox danger-full-access ^'
  const { root, file } = await localCli(t, 'local-codex', `
    const chunks = [];
    process.stdin.on('data', value => chunks.push(value));
    process.stdin.on('end', () => console.log(JSON.stringify({args:process.argv.slice(2),input:Buffer.concat(chunks).toString('utf8')})));
  `)
  const command = await runner.agentCommand('codex', prompt, { env: { ...process.env, MATTIE_AGENT_CMD_CODEX: file } })
  assert.ok(!command.args.some(arg => arg.includes('多行')))
  if (process.platform === 'win32') {
    assert.match(path.basename(command.executable), /^cmd\.exe$/i)
    assert.deepEqual(command.args.slice(0, 4), ['/d', '/s', '/v:off', '/c'])
  }
  const result = await runner.runProcess({ ...command, cwd: root, collectStdout: true })
  assert.equal(result.exitCode, 0, result.output)
  assert.deepEqual(JSON.parse(result.stdout), { args: ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-'], input: prompt })

  const readOnly = await runner.agentCommand('codex', prompt, { readOnly: true, env: { ...process.env, MATTIE_AGENT_CMD_CODEX: file } })
  const strict = await runner.runProcess({ ...readOnly, cwd: root, collectStdout: true })
  assert.equal(strict.exitCode, 0, strict.output)
  assert.ok(JSON.parse(strict.stdout).args.includes('web_search="disabled"'))
})

async function bridgeFixture(t, root) {
  const bridge = await startBridge({ port: 0, dataDir: path.join(root, 'state') })
  t.after(() => bridge.close())
  return async (route, method = 'GET', body) => {
    const response = await fetch('http://127.0.0.1:' + bridge.port + route, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, data: await response.json() }
  }
}

test('preflight checks the writable directory and the effective workflow providers without starting them', async t => {
  const root = await temp(t)
  const targetDir = path.join(root, 'target')
  await mkdir(targetDir)
  const pathOnly = path.join(root, process.platform === 'win32' ? 'fake codex.exe' : 'fake codex')
  await writeFile(pathOnly, 'resolution fixture only', { mode: 0o700 })
  const originalCodex = process.env.MATTIE_AGENT_CMD_CODEX, originalClaude = process.env.MATTIE_AGENT_CMD_CLAUDE
  process.env.MATTIE_AGENT_CMD_CODEX = pathOnly
  process.env.MATTIE_AGENT_CMD_CLAUDE = path.join(root, 'missing claude.exe')
  t.after(() => {
    if (originalCodex === undefined) delete process.env.MATTIE_AGENT_CMD_CODEX
    else process.env.MATTIE_AGENT_CMD_CODEX = originalCodex
    if (originalClaude === undefined) delete process.env.MATTIE_AGENT_CMD_CLAUDE
    else process.env.MATTIE_AGENT_CMD_CLAUDE = originalClaude
  })
  const request = await bridgeFixture(t, root)
  const graph = structuredClone(courseworkWorkflow)
  graph.id = 'preflight-fixture'
  graph.nodes.find(node => node.id === 'scaffold_agent').config.useDefaultProvider = false
  graph.nodes.find(node => node.id === 'scaffold_agent').config.provider = 'codex'
  assert.equal((await request('/api/workflows', 'POST', graph)).status, 200)
  await request('/api/settings', 'PATCH', { defaultAgents: { spec: 'claude', scaffold: 'mock', repair: 'mock' } })
  const preflight = (dir, workflowId = graph.id) => request('/api/runs/preflight', 'POST', { workflowId, targetDir: dir })
  assert.equal((await preflight(targetDir, 'missing')).status, 404)
  const missing = await preflight(targetDir)
  assert.equal(missing.status, 200)
  assert.equal(missing.data.ok, false)
  const checks = Object.fromEntries(missing.data.checks.map(check => [check.name, check]))
  assert.equal(checks.targetDir.status, 'ok')
  assert.equal(checks['agent:codex'].status, 'ok')
  assert.equal(checks['agent:claude'].status, 'error')
  assert.match(checks['agent:claude'].detail, /PATH.*MATTIE_AGENT_CMD_CLAUDE/)
  await request('/api/settings', 'PATCH', { defaultAgents: { spec: 'mock' } })
  assert.equal((await preflight(targetDir)).data.ok, true)
  const unusable = (await preflight(pathOnly)).data
  assert.equal(unusable.ok, false)
  assert.equal(unusable.checks.find(check => check.name === 'targetDir').status, 'error')
  assert.deepEqual(await readdir(targetDir), [])
  assert.deepEqual((await request('/api/workbench')).data.runs, [])
})

test('runs diagnose missing CLIs and retain exactly the last twelve sanitized stderr lines on agent failure', async t => {
  const { root, file } = await localCli(t, 'local-claude', `
    process.stderr.write('API key rejected: fixture-secret-value\\n');
    for (let i = 1; i <= 13; ++i) process.stderr.write('diagnostic line ' + i + '\\n');
    process.stderr.write('Authorization: never-display-this-value\\n');
    for (let i = 0; i < 110; ++i) console.log('progress ' + i);
    process.exitCode = 17;
  `)
  const original = process.env.MATTIE_AGENT_CMD_CLAUDE
  t.after(() => {
    if (original === undefined) delete process.env.MATTIE_AGENT_CMD_CLAUDE
    else process.env.MATTIE_AGENT_CMD_CLAUDE = original
  })
  const targetDir = path.join(root, 'target')
  await mkdir(targetDir)
  const request = await bridgeFixture(t, root)
  await request('/api/settings', 'PATCH', { plannerMode: 'heuristic', defaultAgents: { spec: 'claude' } })
  const captured = await request('/api/ingest?sync=1', 'POST', { source: 'manual', title: 'Local CLI fixture' })
  const route = '/api/todos/' + captured.data.todo.id
  await request(route, 'PATCH', { targetDir })
  async function failedRun() {
    const approved = await request(route + '/approve', 'POST', {})
    assert.equal(approved.status, 200)
    for (let i = 0; i < 120; ++i) {
      const run = (await request('/api/workbench')).data.runs.find(item => item.id === approved.data.id)
      if (run?.status === 'failed') return run
      await delay(30)
    }
    assert.fail('Run did not fail')
  }
  process.env.MATTIE_AGENT_CMD_CLAUDE = path.join(root, 'missing executable')
  const missing = await failedRun()
  assert.match(missing.failureMessage, /PATH.*MATTIE_AGENT_CMD_CLAUDE/)
  assert.match(missing.nodeLogs.spec_agent.join('\n'), /PATH.*MATTIE_AGENT_CMD_CLAUDE/)

  process.env.MATTIE_AGENT_CMD_CLAUDE = file
  const failed = await failedRun()
  assert.match(failed.failureMessage, /Claude Code.*authentication.*17/is)
  assert.deepEqual(failed.failureMessage.split('\n').slice(1), [
    ...Array.from({ length: 11 }, (_, index) => 'diagnostic line ' + (index + 3)), '[redacted]',
  ])
  assert.match(failed.nodeLogs.spec_agent.join('\n'), /Claude Code.*authentication/i)
  assert.match(failed.nodeLogs.spec_agent.join('\n'), /diagnostic line 13/)
  assert.deepEqual(failed.failureMessage.split('\n').slice(1),
    [...Array.from({length:11},(_,index) => 'diagnostic line ' + (index+3)),'[redacted]'])
  assert.doesNotMatch(JSON.stringify(failed), /fixture-secret-value|never-display-this-value/)
})
