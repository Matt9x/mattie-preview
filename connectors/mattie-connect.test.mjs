import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { renderConfig } from './mattie-connect.mjs'

const run = promisify(execFile)
const entry = fileURLToPath(new URL('./mattie-connect.mjs', import.meta.url))

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mattie setup test '))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const home = path.join(directory, 'new home')
  const env = { ...process.env, MATTIE_CONFIG_HOME: home }
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'DSH_HOME', 'MATTIE_CLAUDE_SETTINGS', 'MATTIE_CODEX_HOOKS',
    'MATTIE_CODEX_CONFIG', 'MATTIE_ANTIGRAVITY_HOOKS', 'MATTIE_ZCODE_CONFIG', 'MATTIE_DSH_CONFIG']) delete env[key]
  return { directory, home, env, cli: (...args) => run(process.execPath, [entry, ...args], { env, cwd: directory }) }
}

test('dry run can target a nonexistent home without creating even a directory', async t => {
  const { directory, home, cli } = await fixture(t)
  const result = await cli('--install', 'claude', '--dry-run', '--policy', 'permission-only')
  assert.ok(result.stdout.includes(path.join(home, '.claude', 'settings.json')))
  assert.match(result.stdout, /would update/)
  assert.match(result.stdout, /permission-only/)
  assert.deepEqual(await readdir(directory), [])
})

test('each single-host print is valid JSON with an absolute command and supported events', async t => {
  const { directory, cli } = await fixture(t)
  const all = await cli('--print', 'all')
  assert.match(all.stdout, /# claude/)
  assert.match(all.stdout, /# dsh/)
  assert.match(all.stdout, /\[features\]\r?\nhooks = true/)
  for (const agent of ['claude', 'codex', 'antigravity', 'zcode', 'dsh']) {
    const { stdout, stderr } = await cli('--print', agent)
    assert.doesNotMatch(stdout, /\{\{[A-Z_]+\}\}/)
    const value = JSON.parse(stdout)
    if (agent === 'dsh') {
      assert.equal(value[0].insert[0].config.approvals, false)
      assert.match(value[0].insert[0].name, /^file:\/\/.*\/connectors\/dsh-plugin-mattie\/index\.mjs$/)
      continue
    }
    const events = agent === 'antigravity' ? value.mattie : (agent === 'zcode' ? value.hooks.events : value.hooks)
    const pre = events.PreToolUse[0].hooks[0]
    assert.ok((pre.timeout ?? pre.timeoutMs / 1000) > 600)
    assert.equal('PermissionRequest' in events, agent !== 'antigravity')
    if (agent === 'claude') assert.ok(events.Notification[0].hooks.length)
    if (agent === 'claude' || agent === 'zcode') {
      assert.equal(pre.command, process.execPath.split(path.sep).join('/'))
      assert.ok(path.isAbsolute(pre.args[0]))
      assert.match(pre.args[0], /\/bridge\/mattie-hook\.mjs$/)
      assert.equal(pre.args[6], 'gate')
    } else {
      if (process.platform === 'win32') assert.ok(pre.command.startsWith('node '))
      else assert.ok(pre.command.includes(process.execPath))
      assert.match(pre.command, /\/bridge\/mattie-hook\.mjs/)
    }
    if (agent === 'codex') {
      assert.match(stderr, /\[features\]/)
      assert.equal('PostToolUseFailure' in events, false)
    }
  }
  assert.deepEqual(await readdir(directory), [])
})

test('install merges nested groups, prunes duplicates, changes policy and preserves backup bytes', async t => {
  const { directory, cli, env } = await fixture(t)
  const settings = env.MATTIE_CLAUDE_SETTINGS = path.join(directory, 'my settings.json')
  const generated = JSON.parse((await cli('--print', 'claude')).stdout)
  const old = structuredClone(generated.hooks.PreToolUse[0].hooks[0])
  old.args[0] = '/previous checkout/bridge/mattie-hook.mjs'
  const beforeHook = { type: 'command', command: 'echo keep this', custom: 3 }
  const afterHook = { type: 'command', command: 'echo mattie-hook.mjs is documentation' }
  const original = {
    privateValue: 'private-configuration-content',
    hooks: {
      CustomEvent: [{ should: 'stay' }],
      PreToolUse: [
        { matcher: 'Bash', hooks: [beforeHook] },
        { custom: true, hooks: [old, afterHook, old] },
        { hooks: [old] },
      ],
    },
  }
  const bytes = '\uFEFF' + JSON.stringify(original, null, 4).replaceAll('\n', '\r\n')
  await writeFile(settings, bytes)
  const dry = await cli('--install', 'claude', '--dry-run', '--policy', 'all')
  assert.equal(await readFile(settings, 'utf8'), bytes)
  assert.doesNotMatch(dry.stdout, /private-configuration-content/)
  const installed = await cli('--install', 'claude', '--policy', 'all')
  assert.doesNotMatch(installed.stdout, /private-configuration-content/)
  const saved = await readFile(settings, 'utf8')
  assert.ok(saved.startsWith('\uFEFF{'))
  assert.ok(saved.includes('\r\n'))
  const merged = JSON.parse(saved.slice(1))
  assert.equal(merged.privateValue, original.privateValue)
  assert.deepEqual(merged.hooks.CustomEvent, original.hooks.CustomEvent)
  const groups = merged.hooks.PreToolUse
  assert.equal(groups.length, 2)
  assert.deepEqual(groups[0], original.hooks.PreToolUse[0])
  assert.equal(groups[1].custom, true)
  assert.deepEqual(groups[1].hooks[1], afterHook)
  assert.equal(groups[1].hooks[0].args.at(-1), 'all')
  assert.equal(groups[1].hooks.length, 2)
  const backups = (await readdir(directory)).filter(name => name.endsWith('.mattie.bak'))
  assert.equal(backups.length, 1)
  assert.equal(await readFile(path.join(directory, backups[0]), 'utf8'), bytes)
  const second = await cli('--install', 'claude', '--policy', 'all')
  assert.match(second.stdout, /already current/)
  assert.equal(await readFile(settings, 'utf8'), saved)
  assert.equal((await readdir(directory)).length, 2)
})

test('malformed JSON and incompatible event structures are preserved without backup or stdout disclosure', async t => {
  const { directory, cli, env } = await fixture(t)
  const settings = env.MATTIE_ZCODE_CONFIG = path.join(directory, 'config.json')
  for (const bytes of ['{"token":"test-private",', 'null', '{"hooks":[]}', '{"hooks":{"events":{"PreToolUse":{}}}}',
    '{"hooks":{"events":{"Stop":[{"hooks":[null]}]}}}']) {
    await writeFile(settings, bytes)
    await assert.rejects(cli('--install', 'zcode'), error => {
      assert.equal(error.code, 1)
      assert.doesNotMatch(error.stdout + error.stderr, /test-private/)
      return true
    })
    assert.equal(await readFile(settings, 'utf8'), bytes)
    assert.deepEqual(await readdir(directory), ['config.json'])
  }
})

test('Codex uses CODEX_HOME, honors explicit file overrides and only reads feature TOML', async t => {
  const { directory, cli, env } = await fixture(t)
  const codexHome = env.CODEX_HOME = path.join(directory, 'codex config')
  await mkdir(codexHome)
  const config = path.join(codexHome, 'config.toml')
  const toml = '[features]\nother = true\nhooks = false # intentional\n[other]\nhooks = true\n'
  await writeFile(config, toml)
  const report = await cli('--install', 'codex')
  assert.match(report.stdout, /\[features\]\.hooks = false/)
  assert.equal(await readFile(config, 'utf8'), toml)
  assert.deepEqual((await readdir(codexHome)).sort(), ['config.toml', 'hooks.json'])
  const alternate = env.MATTIE_CODEX_HOOKS = path.join(directory, 'override dir', 'hooks.json')
  await cli('--install', 'codex')
  assert.ok(JSON.parse(await readFile(alternate, 'utf8')).hooks.Stop)
})

test('Antigravity keeps other named groups and existing handlers inside mattie; ZCode keeps global disable', async t => {
  const { directory, cli, env } = await fixture(t)
  const anti = env.MATTIE_ANTIGRAVITY_HOOKS = path.join(directory, 'agy.json')
  const zcode = env.MATTIE_ZCODE_CONFIG = path.join(directory, 'z.json')
  const user = { command: 'echo user' }
  const old = { mine: { Stop: [user] }, mattie: { enabled: false, Stop: [user] } }
  await writeFile(anti, JSON.stringify(old))
  await writeFile(zcode, JSON.stringify({ hooks: { enabled: false, timeoutMs: 8900, events: { Stop: [{ hooks: [user] }] } } }))
  for (const [agent, file] of [['antigravity', anti], ['zcode', zcode]]) {
    assert.match((await cli('--install', agent)).stdout, /explicitly disabled/)
    await cli('--install', agent, '--policy', 'all')
    assert.match((await cli('--install', agent, '--policy', 'all')).stdout, /already current/)
    const result = JSON.parse(await readFile(file, 'utf8'))
    if (agent === 'antigravity') {
      assert.deepEqual(result.mine, old.mine)
      assert.equal(result.mattie.enabled, false)
      assert.deepEqual(result.mattie.Stop[0], user)
      assert.equal(result.mattie.Stop.length, 2)
    } else {
      assert.equal(result.hooks.enabled, false)
      assert.equal(result.hooks.timeoutMs, 8900)
      assert.deepEqual(result.hooks.events.Stop[0], { hooks: [user] })
      assert.equal(result.hooks.events.Stop.length, 2)
    }
  }
})

test('concurrent installs write one registration and one copy of the original backup', async t => {
  const { directory, cli, env } = await fixture(t)
  const file = env.MATTIE_CODEX_HOOKS = path.join(directory, 'hooks.json')
  await writeFile(file, '{"other":123}')
  await Promise.all(Array.from({ length: 5 }, () => cli('--install', 'codex')))
  const result = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(result.other, 123)
  assert.equal(result.hooks.PreToolUse.length, 1)
  assert.equal(result.hooks.PreToolUse[0].hooks.length, 1)
  const files = await readdir(directory)
  assert.equal(files.filter(name => name.endsWith('.mattie.bak')).length, 1)
  assert.equal(files.length, 2)
})

test('reinstalling a shell-only hook from a moved checkout replaces both Windows and POSIX command forms', async t => {
  const { directory, env, cli } = await fixture(t)
  env.MATTIE_CODEX_HOOKS = path.join(directory, 'codex.json')
  const events = []
  for (const [platform, base, node] of [
    ['win32', 'C:/former$/repo', 'C:/Program Files/nodejs/node.exe'],
    ['win32', 'C:/former repo', 'C:/Program Files/nodejs/node.exe'],
    ['linux', "/former repo's location", '/usr/local/bin/node'],
  ]) {
    const old = await renderConfig('codex', 'all', { platform, base, node })
    events.push(...old.hooks.PostToolUse)
  }
  const unrelated = { type: 'command', command: 'echo ' + events[0].hooks[0].command }
  await writeFile(env.MATTIE_CODEX_HOOKS, JSON.stringify({ hooks: { PostToolUse: [...events, { hooks: [unrelated] }] } }))
  await cli('--install', 'codex', '--policy', 'risky')
  const result = JSON.parse(await readFile(env.MATTIE_CODEX_HOOKS, 'utf8'))
  assert.equal(result.hooks.PostToolUse.length, 2)
  assert.deepEqual(result.hooks.PostToolUse[1], { hooks: [unrelated] })
})

test('check probes GET /health and displays path status without disclosing contents', async t => {
  const { directory, env, cli } = await fixture(t)
  const seen = []
  const server = createServer((req, res) => {
    seen.push([req.method, req.url]); res.end('{"ok":true,"privateValue":"hidden"}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  env.MATTIE_BRIDGE_URL = 'http://127.0.0.1:' + server.address().port
  const file = env.MATTIE_CLAUDE_SETTINGS = path.join(directory, 'already here.json')
  await writeFile(file, '{"never":"reveal"}')
  const { stdout } = await cli('--check')
  assert.deepEqual(seen, [['GET', '/health']])
  assert.match(stdout, /Node v/)
  assert.match(stdout, /Bridge GET \/health: online/)
  assert.match(stdout, /claude \[present\]/)
  assert.match(stdout, /antigravity \[missing\]/)
  assert.doesNotMatch(stdout, /hidden|reveal/)
})

test('shell-only launchers deliver stdin and exact arguments across spaced and special checkout paths', async t => {
  const { directory } = await fixture(t)
  for (const folder of ['unicode 中文 checkout', "O'Brien & co", "price$5 %PATH% !"]) {
    const base = path.join(directory, folder)
    await mkdir(path.join(base, 'bridge'), { recursive: true })
    const script = [
      "let input = ''; process.stdin.setEncoding('utf8')",
      'for await (const chunk of process.stdin) input += chunk',
      'process.stdout.write(JSON.stringify({ input, args: process.argv.slice(2) }))',
    ].join('\n')
    await writeFile(path.join(base, 'bridge', 'mattie-hook.mjs'), script)
    const command = (await renderConfig('codex', 'all', { base })).hooks.PreToolUse[0].hooks[0].command
    const shells = process.platform === 'win32'
      ? [['cmd.exe', ['/d', '/s', '/c', '"' + command + '"']], ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]]
      : [['/bin/sh', ['-c', command]]]
    for (const [shell, args] of shells) {
      const input = '{"message":"test"}\n'
      const res = spawnSync(shell, args, { input, encoding: 'utf8', timeout: 8000, windowsHide: true,
        windowsVerbatimArguments: shell === 'cmd.exe' })
      assert.equal(res.status, 0, String(res.error ?? res.stderr))
      assert.ok(res.stdout.startsWith('{'), shell + ': ' + res.stdout)
      assert.deepEqual(JSON.parse(res.stdout), {
        input, args: ['--agent', 'codex', '--event', 'PreToolUse', '--mode', 'gate', '--policy', 'all'],
      })
    }
  }
})
