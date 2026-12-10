import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { healthCheck } from './shared/bridgeClient.mjs'

const templates = {
  claude: 'claude.settings.json', codex: 'codex.hooks.json', antigravity: 'antigravity.hooks.json',
  zcode: 'zcode.hooks.json', dsh: 'dsh.plugin.json',
}
const policies = ['permission-only', 'risky', 'all']
const root = fileURLToPath(new URL('../', import.meta.url))
const readTemplate = name => readFile(new URL('configs/' + name, import.meta.url), 'utf8')
const pretty = value => JSON.stringify(value, null, 2) + '\n'
const usage = [
  'node connectors/mattie-connect.mjs --check',
  'node connectors/mattie-connect.mjs --print claude|codex|antigravity|zcode|dsh|all [--policy risky]',
  'node connectors/mattie-connect.mjs --install claude|codex|antigravity|zcode [--dry-run] [--policy permission-only|risky|all]',
  'On Windows, Codex and Antigravity must be able to run node from their PATH.',
  'Config paths: MATTIE_CONFIG_HOME (alternate home), CLAUDE_CONFIG_DIR, CODEX_HOME, DSH_HOME.',
  'Exact file overrides: MATTIE_CLAUDE_SETTINGS, MATTIE_CODEX_HOOKS, MATTIE_CODEX_CONFIG,',
  'MATTIE_ANTIGRAVITY_HOOKS, MATTIE_ZCODE_CONFIG, MATTIE_DSH_CONFIG. Bridge: MATTIE_BRIDGE_URL.',
].join('\n')

export function claudeSettingsFile(env = process.env) {
  return path.resolve(env.MATTIE_CLAUDE_SETTINGS_PATH || env.MATTIE_CLAUDE_SETTINGS ||
    path.join(env.CLAUDE_CONFIG_DIR || path.join(env.MATTIE_CONFIG_HOME || homedir(), '.claude'), 'settings.json'))
}

function locations(env) {
  const home = env.MATTIE_CONFIG_HOME || homedir()
  const codexDir = env.CODEX_HOME || path.join(home, '.codex')
  const dshDir = env.DSH_HOME || path.join(home, '.dsh')
  return {
    claudeHome: path.dirname(claudeSettingsFile(env)),
    codexHome: path.resolve(env.MATTIE_CODEX_HOOKS ? path.dirname(env.MATTIE_CODEX_HOOKS) : codexDir),
    antigravityHome: path.resolve(env.MATTIE_ANTIGRAVITY_HOOKS ? path.dirname(env.MATTIE_ANTIGRAVITY_HOOKS) : path.join(home, '.gemini')),
    zcodeHome: path.resolve(env.MATTIE_ZCODE_CONFIG ? path.dirname(env.MATTIE_ZCODE_CONFIG) : path.join(home, '.zcode')),
    dshHome: path.resolve(env.MATTIE_DSH_CONFIG ? path.dirname(env.MATTIE_DSH_CONFIG) : dshDir),
    claude: claudeSettingsFile(env),
    codex: path.resolve(env.MATTIE_CODEX_HOOKS || path.join(codexDir, 'hooks.json')),
    codexConfig: path.resolve(env.MATTIE_CODEX_CONFIG || path.join(codexDir, 'config.toml')),
    antigravity: path.resolve(env.MATTIE_ANTIGRAVITY_HOOKS || path.join(home, '.gemini', 'config', 'hooks.json')),
    zcode: path.resolve(env.MATTIE_ZCODE_CONFIG || path.join(home, '.zcode', 'cli', 'config.json')),
    dsh: path.resolve(env.MATTIE_DSH_CONFIG || path.join(dshDir, 'cordis.patch.yml')),
    dshProfiles: path.resolve(dshDir, 'profiles'),
  }
}

const bootstrapStart = 'node --input-type=module -e "const p=Buffer.from(\''
const bootstrapEnd = "','base64url').toString();process.argv.splice(1,0,p);await import((await import('node:url')).pathToFileURL(p))\" --"

// Only the two shell-only hosts take a command line. Claude and ZCode spawn Node
// directly with a JSON argument vector. Flag values here come from the templates.
function shellCommand(node, hook, flags, platform) {
  if (platform !== 'win32') {
    const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'"
    return quote(node) + ' ' + quote(hook) + ' ' + flags
  }
  // A bare node executable works in cmd.exe and PowerShell without starting
  // another shell. The host must have Node on PATH. Protect files containing
  // characters expanded even inside quotes; encode only the filename as data.
  if (!/["%$!\x60\r\n]/.test(hook)) return 'node "' + hook + '" ' + flags
  return bootstrapStart + Buffer.from(hook).toString('base64url') + bootstrapEnd + ' ' + flags
}

export async function renderConfig(agent, policy, { base = root, node = process.execPath, platform = process.platform } = {}) {
  if (!Object.hasOwn(templates, agent) || !policies.includes(policy)) throw new Error('Unknown agent or policy')
  const paths = platform === 'win32' ? path.win32 : path.posix
  const forward = value => platform === 'win32' ? value.replaceAll('\\', '/') : value
  const hook = forward(paths.join(base, 'bridge', 'mattie-hook.mjs'))
  node = forward(node)
  const body = await readTemplate(templates[agent])
  // Resolve placeholders on parsed strings: quotes and whitespace in a path
  // must never escape a JSON value or be interpreted as template syntax.
  return JSON.parse(body, (_, value) => {
    if (value === '{{NODE}}') return node
    if (value === '{{HOOK}}') return hook
    if (value === '{{POLICY}}') return policy
    if (value === '{{PLUGIN_URL}}') return pathToFileURL(path.join(base, 'connectors', 'dsh-plugin-mattie', 'index.mjs')).href
    if (typeof value === 'string' && value.startsWith('{{COMMAND}} ')) {
      const flags = value.slice('{{COMMAND}} '.length).replace('{{POLICY}}', policy)
      return shellCommand(node, hook, flags, platform)
    }
    return value
  })
}

function argumentTail(args, agent, event) {
  return args.length === 8 && args[0] === '--agent' && args[1] === agent &&
    args[2] === '--event' && args[3] === event && args[4] === '--mode' &&
    ['status', 'gate'].includes(args[5]) && args[6] === '--policy' && policies.includes(args[7])
}

// Recognize our entire generated invocation, including an older checkout/path.
// An unrelated shell command that mentions Mattie's filename must be preserved.
function isOurs(handler, agent, event) {
  if (!handler || typeof handler.command !== 'string') return false
  if (Array.isArray(handler.args)) {
    return /(?:^|[/\\])node(?:\.exe)?$/i.test(handler.command) &&
      typeof handler.args[0] === 'string' && /[/\\]bridge[/\\]mattie-hook\.mjs$/.test(handler.args[0]) &&
      argumentTail(handler.args.slice(1), agent, event)
  }
  const command = handler.command
  const flagsAt = command.lastIndexOf(' --agent ')
  if (flagsAt < 0 || !argumentTail(command.slice(flagsAt + 1).split(' '), agent, event)) return false
  const invocation = command.slice(0, flagsAt).replaceAll("'\"'\"'", '_')
  if (invocation.startsWith(bootstrapStart) && invocation.endsWith(bootstrapEnd)) {
    const encoded = invocation.slice(bootstrapStart.length, -bootstrapEnd.length)
    return /^[\w-]+$/.test(encoded) && /\/bridge\/mattie-hook\.mjs$/.test(Buffer.from(encoded, 'base64url').toString())
  }
  return /^'[^']*\/node(?:\.exe)?' '[^']*\/bridge\/mattie-hook\.mjs'$/i.test(invocation) ||
    /^node "[^"]*\/bridge\/mattie-hook\.mjs"$/.test(invocation)
}

export { isOurs as isMattieHook, mergeEvent as mergeMattieHookEvent }

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object at ' + label)
  return value
}

function child(parent, key) {
  if (!Object.hasOwn(parent, key)) parent[key] = {}
  return record(parent[key], key)
}

function mergeEvent(existing, wanted, agent, event) {
  if (!Array.isArray(existing)) throw new Error('Expected an array at ' + event)
  const grouped = Array.isArray(wanted[0].hooks)
  const next = []
  let replaced = false
  for (const entry of existing) {
    record(entry, event)
    if (!grouped) {
      if (!isOurs(entry, agent, event)) next.push(entry)
      else if (!replaced) { next.push(wanted[0]); replaced = true }
      continue
    }
    if (!Array.isArray(entry.hooks)) throw new Error('Expected a hooks array in ' + event)
    const handlers = []
    const matchesAll = entry.matcher === undefined || entry.matcher === '' || entry.matcher === '*'
    let removed = false
    for (const handler of entry.hooks) {
      record(handler, event + '.hooks')
      if (!isOurs(handler, agent, event)) handlers.push(handler)
      else if (matchesAll && !replaced) { handlers.push(wanted[0].hooks[0]); replaced = true }
      else removed = true
    }
    const extraFields = Object.keys(entry).some(key => key !== 'matcher' && key !== 'hooks')
    if (!removed || handlers.length || extraFields) next.push({ ...entry, hooks: handlers })
  }
  if (!replaced) next.push(wanted[0])
  return next
}

function merge(existing, template, agent) {
  const config = record(existing, 'root')
  let events = agent === 'antigravity' ? child(config, 'mattie') : child(config, 'hooks')
  let desired = agent === 'antigravity' ? template.mattie : template.hooks
  if (agent === 'zcode') {
    // Explicit false disables *all* of the user's hooks. Keep that choice.
    if (!Object.hasOwn(events, 'enabled')) events.enabled = true
    events = child(events, 'events')
    desired = desired.events
  }
  for (const [event, wanted] of Object.entries(desired)) {
    events[event] = mergeEvent(Object.hasOwn(events, event) ? events[event] : [], wanted, agent, event)
  }
  return config
}

async function readOptional(file) {
  try { return await readFile(file) } catch (err) { if (err.code !== 'ENOENT') throw err }
}

async function plan(file, transform) {
  const bytes = await readOptional(file)
  const original = bytes?.toString('utf8') ?? ''
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  let config
  try { config = bytes ? JSON.parse(original.slice(bom.length)) : {} }
  catch { throw new Error('Invalid JSON in ' + file + '. The existing file was preserved.') }
  const before = JSON.stringify(config)
  const changes = await transform(config, file)
  const disabled = config.disableAllHooks === true || config.mattie?.enabled === false || config.hooks?.enabled === false
  const output = pretty(config).replaceAll('\n', original.includes('\r\n') ? '\r\n' : '\n')
  return { bytes, text: bom + output, changed: before !== JSON.stringify(config), disabled, changes }
}

async function lock(file) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try { return await open(file, 'wx', 0o600) }
    catch (err) {
      if (err.code !== 'EEXIST') throw err
      await delay(25)
    }
  }
  throw new Error('Installation is busy. Check for a running installer before removing ' + file)
}

export async function editHookConfig(target, transform, { dryRun, keepFirstBackup = false } = {}) {
  let file = target
  try {
    const targetInfo = await lstat(target)
    if (targetInfo.isSymbolicLink()) {
      try { file = await realpath(target) } catch { throw new Error('Cannot resolve configuration link ' + target) }
    }
  } catch (err) { if (err.code !== 'ENOENT') throw err }
  const initial = await plan(file, transform)
  if (dryRun || !initial.changed) return initial
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const lockPath = file + '.mattie.lock'
  const handle = await lock(lockPath)
  const temp = file + '.' + randomUUID() + '.mattie.tmp'
  let staged = false
  try {
    // Re-read under the lock so two installers can merge without losing work.
    const result = await plan(file, transform)
    if (!result.changed) return result
    const mode = result.bytes ? (await stat(file)).mode & 0o777 : 0o600
    const out = await open(temp, 'wx', mode)
    staged = true
    try { await out.writeFile(result.text); await out.sync() } finally { await out.close() }
    if (keepFirstBackup) {
      const backup = file + '.mattie-backup'
      try {
        await writeFile(backup, result.bytes ?? '{}\n', { flag: 'wx', mode: 0o600 })
        result.backup = backup
      } catch (error) {
        if (error.code !== 'EEXIST' || !(await lstat(backup)).isFile()) throw error
      }
    }
    if (!result.bytes) {
      // Never replace a file created by another application after the read.
      // Linking the finished temp file publishes it atomically and exclusively.
      await link(temp, file)
      return result
    }
    if (!keepFirstBackup) {
      const stamp = new Date().toISOString().replaceAll(':', '-')
      result.backup = file + '.' + stamp + '.' + randomUUID().slice(0, 8) + '.mattie.bak'
      await writeFile(result.backup, result.bytes, { flag: 'wx', mode: 0o600 })
    }
    for (let attempt = 0; ; attempt++) {
      if (!(await readOptional(file))?.equals(result.bytes)) {
        throw new Error('Configuration changed during installation. Retry ' + target)
      }
      try {
        await rename(temp, file)
        staged = false
        return result
      } catch (error) {
        // Windows can briefly deny replacement while another process has the file open.
        if (process.platform !== 'win32' ||
            !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 3) throw error
        await delay(10 * 2 ** attempt)
      }
    }
  } finally {
    try { if (staged) await unlink(temp) }
    finally { try { await handle.close() } finally { await unlink(lockPath) } }
  }
}

function install(agent, target, template, dryRun) {
  return editHookConfig(target, config => { merge(config, template, agent) }, { dryRun })
}

// Read only simple, explicit boolean settings. Complex TOML forms and files
// with multiline strings are left to Codex's own parser. Never rewrite TOML.
function featureValue(text) {
  if (!text) return 'unset'
  if (/"""|'''/.test(text)) return 'verify manually'
  let section = ''
  for (const row of text.split(/\r?\n/)) {
    const line = row.trim()
    if (line.startsWith('[')) section = line.split('#')[0].trim()
    const match = section === '[features]' ? /^hooks\s*=\s*(true|false)\s*(?:#.*)?$/.exec(line)
      : section === '' && /^features\.hooks\s*=\s*(true|false)\s*(?:#.*)?$/.exec(line)
    if (match) return match[1]
  }
  return /^\s*(?:features\s*=|["']hooks["']\s*=|codex_hooks\s*=|\[\s*["']features)/m.test(text) ? 'verify manually' : 'unset'
}

async function codexNote(file) {
  const value = featureValue((await readOptional(file))?.toString('utf8'))
  return file + ' [features].hooks = ' + value + '. ' +
    (value === 'true' ? '' : 'For an explicit setting, use hooks = true in [features]. ') +
    'Current Codex enables hooks by default. Review and trust the generated commands in /hooks.'
}

async function check(files) {
  const major = Number(process.versions.node.split('.')[0])
  console.log('Node ' + process.version + ' (' + (major >= 20 ? 'ready' : 'too old') + '; requires Node 20+, Node 24 recommended)')
  const health = await healthCheck()
  console.log('Bridge GET /health: ' + (health ? 'online' : 'offline'))
  for (const [agent, file] of Object.entries(files)) {
    let state = 'present'
    try { await stat(file) } catch (err) { state = err.code === 'ENOENT' ? 'missing' : 'unreadable' }
    console.log(agent + ' [' + state + '] ' + file)
  }
  try { console.log(await codexNote(files.codexConfig)) } catch { console.log('Codex feature setting unreadable.') }
  if (!health || major < 20) process.exitCode = 1
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { console.log(usage); return }
  const [action, ...args] = argv
  const files = locations(process.env)
  if (action === '--check' && !args.length) return check(files)
  if (action !== '--print' && action !== '--install') throw new Error(usage)
  const agent = args.shift() ?? (action === '--print' ? 'all' : undefined)
  const all = action === '--print' && agent === 'all'
  if (!all && (!Object.hasOwn(templates, agent) || (action === '--install' && agent === 'dsh'))) throw new Error(usage)
  let policy = 'risky'
  let dryRun = false
  while (args.length) {
    const flag = args.shift()
    if (flag === '--dry-run' && action === '--install') dryRun = true
    else if (flag === '--policy') policy = args.shift()
    else throw new Error(usage)
  }
  if (!policies.includes(policy)) throw new Error('Policy must be permission-only, risky, or all.')
  if (action === '--print') {
    for (const vendor of all ? Object.keys(templates) : [agent]) {
      if (all) console.log('# ' + vendor + ' — ' + (vendor === 'dsh' ? 'mattie.dsh.json' : files[vendor]))
      process.stdout.write(pretty(await renderConfig(vendor, policy)))
      if (vendor === 'codex') {
        const snippet = await readTemplate('codex.config.toml')
        const stream = all ? process.stdout : process.stderr
        stream.write('# Optional in ' + files.codexConfig + ' (merge into the existing table)\n' + snippet + '\n')
      }
      if (vendor === 'dsh') console.error('Save this patch as mattie.dsh.json, then run: dsh tui --patch ./mattie.dsh.json')
    }
    return
  }
  const template = await renderConfig(agent, policy)
  const result = await install(agent, files[agent], template, dryRun)
  console.log((dryRun ? 'Dry run: ' : '') + (result.changed ? (dryRun ? 'would update ' : 'updated ') : 'already current ') + files[agent])
  if (dryRun && result.changed) process.stdout.write(pretty(template))
  if (result.backup) console.log('Backup: ' + result.backup)
  if (result.disabled) console.log('Hooks are explicitly disabled in the existing settings. Enable them in the host to activate Mattie.')
  if (agent === 'codex') console.log(await codexNote(files.codexConfig))
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1 })
}
