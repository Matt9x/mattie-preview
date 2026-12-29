import { spawn, execFile } from 'node:child_process'
import { access, mkdtemp, readFile, realpath, stat, lstat, writeFile, unlink, rmdir } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as sleep } from 'node:timers/promises'
import { assertPolicyGate, classifyAction, TIER_1_ORANGE_KEY_GATE } from './policy.mjs'

const agentBinaries = { claude:['claude'], codex:['codex'], zcode:['zcode'], dsh:['dsh'], antigravity:['agy','antigravity'] }
export const providers = new Set([...Object.keys(agentBinaries), 'mock'])
export const providerLabels = { claude:'Claude Code', codex:'Codex', zcode:'ZCode', dsh:'DeepSeek Harness', antigravity:'Antigravity', mock:'Mock agent' }
const windows = process.platform === 'win32'
const authError = /\b(?:401|unauthenticated|unauthorized|not authenticated|not logged in|authentication (?:failed|required|error)|(?:sign|log)[ -]?in (?:required|first)|(?:expired|invalid|missing|rejected) (?:credentials?|api[ _-]?key|access token)|(?:credentials?|api[ _-]?key|access token) (?:missing|invalid|rejected|expired|not set))\b|please (?:sign|log) in|请(?:先)?登录/i
const secret = /(?:bearer\s+|-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)|\b(?:password|passwd|secret|token|api[_-]?key|authorization|credential|cookie|private[_-]?key)\b|(?:password|passwd|secret|token|api[_-]?key|credential)["']?\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-)[\w-]{5,}|[a-z]+:\/\/[^/\s]+:[^\s]+@|[\w.+-]+@[\w.-]+\.[\w-]+)/i

export function redactLog(value) {
  const text = String(value ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  if (text.length > 2048 || secret.test(text) || /\bapi key\b/i.test(text) || /^(?:export\s+|set\s+)?[A-Z_][A-Z_0-9]+=/.test(text) || /[a-zA-Z0-9+/_=-]{40,}/.test(text)) return '[redacted]'
  return text.replace(/(?:[A-Za-z]:[\\/]Users|\/(?:Users|home))[\\/][^\\/\s]+/gi, '~').slice(0, 320)
}

export async function targetDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Choose an absolute, existing target directory.')
  const cwd = await realpath(value)
  if (!(await stat(cwd)).isDirectory() || path.parse(cwd).root === cwd) throw new Error('Choose a project directory rather than a filesystem root.')
  return cwd
}

async function executable(file, onWindows = windows) {
  try {
    await access(file, onWindows ? fsConstants.F_OK : fsConstants.X_OK)
    return (await stat(file)).isFile()
  } catch { return false }
}

function environmentValue(env, name, onWindows = windows) {
  if (!onWindows) return env[name]
  const key = Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase())
  return env[key]
}

const overrideName = provider => 'MATTIE_AGENT_CMD_' + provider.toUpperCase()
const withoutQuotes = value => value.startsWith('"') && value.endsWith('"') ? value.slice(1,-1) : value

export function missingAgentMessage(provider) {
  return providerLabels[provider] + ' CLI unavailable on PATH. Install it or set ' + overrideName(provider) + ' in the bridge environment.'
}

export async function resolveExecutable(names, overrideKey, env = process.env, { platform = process.platform, isExecutable } = {}) {
  const onWindows = platform === 'win32', paths = onWindows ? path.win32 : path.posix
  const exists = isExecutable ?? (file => executable(file,onWindows))
  const fullyQualified = file => paths.isAbsolute(file) && (!onWindows || paths.parse(file).root.length > 1)
  const override = withoutQuotes(environmentValue(env,overrideKey,onWindows)?.trim() ?? '')
  const supportedExtensions = ['.COM','.EXE','.BAT','.CMD','.PS1']
  const suffixes = [...new Set([...(environmentValue(env,'PATHEXT',onWindows) ?? '').toUpperCase().split(';')
    .map(value => value.trim()).filter(value => supportedExtensions.includes(value)), ...supportedExtensions])]
  const byExtension = base => !onWindows ? [base] : paths.extname(base)
    ? (supportedExtensions.includes(paths.extname(base).toUpperCase()) ? [base] : [])
    : suffixes.map(suffix => base + suffix)
  const entries = (environmentValue(env,'PATH',onWindows) ?? '').split(paths.delimiter)
    .map(withoutQuotes).filter(fullyQualified)
  for (const name of override ? [override] : names) {
    const locations = fullyQualified(name) ? [paths.normalize(name)]
      : paths.basename(name) === name && name !== '.' && name !== '..' ? entries.map(dir => paths.join(dir,name)) : []
    for (const base of locations) {
      for (const file of byExtension(base)) if (await exists(file)) return file
    }
  }
  return null
}

export async function resolveAgentCommand(provider, env = process.env, options) {
  if (!Object.hasOwn(agentBinaries,provider)) return null
  return resolveExecutable(agentBinaries[provider], overrideName(provider), env, options)
}

export async function shellFreeLaunch(file) {
  if (!windows || /\.(?:exe|com)$/i.test(file)) return { executable: file, prefix: [] }
  if (/\.ps1$/i.test(file)) {
    return { executable: path.join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
      prefix: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', file] }
  }
  const stub = (await readFile(file, 'utf8')).slice(0, 8192)
  const target = /"%dp0%[\\/]([^"%\r\n]+\.(?:m?js|cjs))"\s+%\*/i.exec(stub)?.[1]
  const script = target && path.resolve(path.dirname(file), target)
  if (!script || !await executable(script)) throw new Error('Choose a native executable or an npm launcher.')
  return { executable: process.execPath, prefix: [script] }
}

// Resolve only from absolute PATH entries (never the project's working directory).
// Workspace test commands may include user-chosen arguments, so bypass npm's batch shim.
export async function resolveProgram(name) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('Invalid executable name.')
  for (let dir of (process.env.PATH ?? '').split(path.delimiter)) {
    dir = dir.replace(/^"|"$/g, '')
    if (!path.isAbsolute(dir)) continue
    if (!windows) {
      const bin = path.join(dir, name)
      if (await executable(bin)) return { executable: bin, prefix: [] }
      continue
    }
    const native = path.join(dir, name.endsWith('.exe') ? name : name + '.exe')
    if (await executable(native)) return { executable: native, prefix: [] }
    const shim = path.join(dir, name + '.cmd')
    if (!await executable(shim)) continue
    const stub = (await readFile(shim, 'utf8')).slice(0, 8192)
    const target = /"%dp0%[\\/]([^"%\r\n]+\.(?:m?js|cjs))"\s+%\*/i.exec(stub)?.[1]
    const script = target ? path.resolve(dir, target) : (name === 'npm' ? path.join(dir, 'node_modules/npm/bin/npm-cli.js') : null)
    if (script && await executable(script)) return { executable: process.execPath, prefix: [script] }
  }
  throw new Error('CLI unavailable on PATH: ' + name)
}

function providerLaunch(executable, args, env, attachment) {
  const directArgs = attachment ? [...args,attachment] : args
  if (!windows) return {executable,args:directArgs}
  if (/\.ps1$/i.test(executable)) {
    const powershell = path.join(environmentValue(env,'SystemRoot') ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
    return {executable:powershell,args:['-NoLogo','-NoProfile','-NonInteractive','-File',executable,...directArgs]}
  }
  if (!/\.(cmd|bat)$/i.test(executable)) return {executable,args:directArgs}
  // Each path arrives via a quoted expansion. Switches are internal literals.
  // Double embedded quotes for the native CLI that the batch launcher calls.
  const quoted = args.map(arg => '"' + arg.replaceAll('"','""') + '"')
  if (attachment) quoted.push('"%MATTIE_AGENT_ATTACHMENT%"')
  return {
    executable: environmentValue(env,'ComSpec') || 'cmd.exe',
    args: ['/d','/s','/v:off','/c','""%MATTIE_AGENT_EXECUTABLE%" ' + quoted.join(' ') + '"'],
    windowsVerbatimArguments: true,
    extraEnv: {MATTIE_AGENT_EXECUTABLE: executable, ...(attachment ? {MATTIE_AGENT_ATTACHMENT:attachment} : {})},
  }
}

export async function agentCommand(provider, prompt, {readOnly = false, env = process.env} = {}) {
  if (readOnly && !['claude','codex'].includes(provider)) throw new Error('Unsupported read-only planner CLI.')
  const codex = readOnly ? [
    '-a','never','exec','--skip-git-repo-check','--ignore-user-config','--ephemeral','--sandbox','read-only',
    '--disable','shell_tool','--disable','unified_exec','--disable','code_mode','--disable','apps',
    '--disable','plugins','--disable','hooks','--disable','multi_agent','-c','mcp_servers={}',
    '-c','web_search="disabled"','-',
  ] : ['exec','--skip-git-repo-check','--sandbox','workspace-write','-']
  if (!Object.hasOwn(agentBinaries,provider)) throw new Error('Unsupported headless provider.')
  const executable = await resolveAgentCommand(provider,env)
  if (!executable) throw new Error(missingAgentMessage(provider))
  if (provider === 'zcode') {
    // Upstream ZCode's headless --prompt takes argv. Attach the full brief so
    // process arguments never carry assignment text.
    const folder = await mkdtemp(path.join(tmpdir(),'mattie-zcode-'))
    const file = path.join(folder,'assignment.md')
    const cleanup = async () => {
      try { await unlink(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
      await rmdir(folder)
    }
    try { await writeFile(file,prompt,{flag:'wx',mode:0o600}) } catch (error) {
      await cleanup()
      throw error
    }
    const args = ['--prompt=Use the attached assignment brief as your instructions.','--attach']
    return { ...providerLaunch(executable,args,env,file), cleanup }
  }
  const args = {
    claude: readOnly ? ['-p','--output-format','json','--tools','','--disable-slash-commands','--strict-mcp-config','--no-session-persistence'] : ['-p'],
    codex,
    dsh: ['headless'],
    antigravity: ['--input-format','stream-json','--output-format','stream-json'],
  }[provider]
  const input = provider === 'antigravity' ? JSON.stringify({event:'user',message:{content:prompt}}) + '\n' : prompt
  return { ...providerLaunch(executable,args,env), input }
}

function killTree(child) {
  if (!child.pid) return Promise.resolve()
  if (windows) {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    return new Promise(resolve => execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 4500 }, () => { child.kill(); resolve() }))
  }
  try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
  return Promise.resolve()
}

function capture(stream, channel, append, inspect) {
  const decoder = new StringDecoder('utf8')
  let partial = '', oversized = false, keyBlock = false
  function line(value) {
    const begin = /-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----/.test(value)
    if (begin) keyBlock = true
    if (!oversized && !keyBlock) inspect(channel,value)
    const safe = oversized || keyBlock ? '[redacted]' : redactLog(value)
    if (/-----END [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----/.test(value)) keyBlock = false
    oversized = false
    if (safe) append(channel, safe)
  }
  function feed(chunk) {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf('\n', start)
      const piece = chunk.slice(start, end < 0 ? chunk.length : end)
      if (partial.length + piece.length > 4096) oversized = true
      if (!oversized) partial += piece
      if (end < 0) break
      line(partial)
      partial = ''
      start = end + 1
    }
  }
  stream.on('data', chunk => feed(decoder.write(chunk)))
  stream.on('end', () => { feed(decoder.end()); if (partial || oversized) line(partial) })
}

export function runProcess({ executable, args = [], cwd, input = '', signal, onLog = () => {}, timeoutMs = 15 * 60_000,
  collectStdout = false, collectStdoutBuffer = false, maxStdoutBytes = 65536,
  redactValue = value => value, windowsVerbatimArguments = false, env: processEnv = process.env, extraEnv, cleanup }) {
  const running = new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const env = Object.fromEntries(Object.entries(processEnv).filter(([key]) =>
      !['MATTIE_PLANNER_API_KEY','MATTIE_INGEST_TOKEN'].includes(key.toUpperCase())))
    const child = spawn(executable, args, { cwd, env: withoutProjectionSecrets({...env,...extraEnv}), shell: false, windowsHide: true,
      windowsVerbatimArguments, detached: !windows, stdio: ['pipe','pipe','pipe'] })
    const tail = [], stderrTail = []
    let stdoutBytes = 0
    const raw = []
    if (collectStdout) child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length
      if (stdoutBytes <= maxStdoutBytes) raw.push(chunk)
      else raw.length = 0
    })
    let termination, timedOut = false, error, authenticationFailed = false
    function append(channel, line) {
      line = redactValue(line)
      tail.push(channel + ': ' + line)
      if (tail.length > 48) tail.shift()
      if (channel === 'stderr') {
        stderrTail.push(line)
        if (stderrTail.length > 12) stderrTail.shift()
      }
      onLog(channel, line)
    }
    function inspect(channel,line) {
      if (authError.test(line) && (channel === 'stderr' || /^(?:error\b|not logged in\b|authentication required\b|\s*\{.*"is_error":true)/i.test(line))) {
        authenticationFailed = true
      }
    }
    capture(child.stdout, 'stdout', append, inspect)
    capture(child.stderr, 'stderr', append, inspect)
    const stop = () => { termination ??= killTree(child) }
    const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
    child.on('error', fault => { error = fault })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.once('close', async (code, termSignal) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      await termination
      if (signal?.aborted) return reject(signal.reason ?? new Error('Cancelled'))
      if (error) return reject(Object.assign(new Error('Unable to launch the selected executable.'),{code:error.code}))
      if (timedOut) append('stderr', 'Process timed out.')
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), signal: termSignal, output: tail.join('\n'), stderrTail, authenticationFailed,
        ...(collectStdout ? { stdout: collectStdoutBuffer ? Buffer.concat(raw) : Buffer.concat(raw).toString('utf8'),
          stdoutTruncated: stdoutBytes > maxStdoutBytes } : {}) })
    })
  })
  return cleanup ? running.finally(cleanup) : running
}

async function localFile(cwd, name) {
  const file = path.join(cwd, name)
  try {
    if (!(await lstat(file)).isFile()) return undefined
    if (path.dirname(await realpath(file)) !== cwd) return undefined
    return file
  } catch { return undefined }
}

async function specVersion(cwd) {
  try {
    const info = await lstat(path.join(cwd,'SPEC.md'),{bigint:true})
    if (!info.isFile()) throw new Error('SPEC.md must be a regular workspace file.')
    return { size:info.size, key:[info.ino,info.size,info.ctimeNs,info.mtimeNs].join(':') }
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}

async function testCommand(cwd, configured) {
  if (configured !== undefined) {
    if (!Array.isArray(configured) || !configured.length || configured.length > 32 ||
      configured.some(arg => typeof arg !== 'string' || !arg || arg.length > 2048 || arg.includes('\0'))) throw new Error('testCommand must be a literal argument array.')
    return configured
  }
  const json = await localFile(cwd, 'package.json')
  if (json && (await stat(json)).size < 512 * 1024) {
    const script = JSON.parse(await readFile(json, 'utf8')).scripts?.test
    if (typeof script === 'string' && script.trim()) return ['npm', 'test']
  }
  if (await localFile(cwd, 'Cargo.toml')) return ['cargo', 'test']
  if (await localFile(cwd, 'go.mod')) return ['go', 'test', './...']
  if (await localFile(cwd, 'pytest.ini') || await localFile(cwd, 'pyproject.toml')) return ['python', '-m', 'pytest']
  return undefined
}

async function testProgram(name, cwd) {
  if (path.basename(name) === name) return resolveProgram(name)
  const file = await realpath(path.resolve(cwd,name))
  if (!path.isAbsolute(name)) {
    const relative = path.relative(cwd,file)
    if (relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) throw new Error('Relative test executable leaves the workspace.')
  }
  if (!await executable(file)) throw new Error('Test program is unavailable.')
  if (/\.[cm]?js$/i.test(file)) return {executable:process.execPath,prefix:[file]}
  if (windows && !/\.exe$/i.test(file)) throw new Error('Choose a native executable or Node script for Windows tests.')
  return {executable:file,prefix:[]}
}

export async function authorizeAgentShell(command, askApproval, signal, { highRisk = false } = {}) {
  const action = { type: 'shell_tool', command: Array.isArray(command) ? command.join(' ') : command, highRisk }
  if (classifyAction(action) !== TIER_1_ORANGE_KEY_GATE) return
  const resolution = await askApproval?.({ command: 'Run a gated agent command',
    summary: redactLog(action.command) || 'Review this agent shell action.' })
  const approved = (resolution?.decision ?? resolution) === 'approve'
  if (askApproval && !approved) throw agentApprovalDeclined('Agent shell approval declined.', resolution)
  signal?.throwIfAborted()
  assertPolicyGate(action, { approved })
}

export function agentApprovalDeclined(message, resolution) {
  const error = new DOMException(message, 'AbortError')
  if (resolution?.guidance) error.guidance = resolution.guidance
  return error
}

function withoutProjectionSecrets(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^MATTIE_VEYRA_PROJECTION_SECRET(?:_FILE)?$/i.test(name)))
}

export function agentRuntimeEnv(env = process.env) {
  const sensitive = /^(?:MATTIE_(?:PLANNER_API_KEY|INGEST_TOKEN|GITHUB_TOKEN|IMAP_.+|SMTP_.+|INSTABOX_TOKEN)|GH_TOKEN|GITHUB_TOKEN|INSTABOX_API_KEY)$/i
  return Object.fromEntries(Object.entries(withoutProjectionSecrets(env)).filter(([name]) => !sensitive.test(name)))
}

export async function runAgent({ provider, role, prompt, cwd, signal, onLog, attempt, node, env = process.env,
  instaboxRunner, askPatchApproval }) {
  const config = node.config ?? {}
  assertPolicyGate('agent_run')
  if (config.executionTarget === 'instabox') {
    if (!instaboxRunner) throw new Error('The InstaBox target is unavailable in this bridge.')
    return instaboxRunner.runAgent({ provider, role, prompt, cwd, signal, onLog, attempt, node, askPatchApproval })
  }
  if (provider === 'mock') {
    const delay = Number.isInteger(config.delayMs) ? Math.max(0, Math.min(5000, config.delayMs)) : 30
    await sleep(delay, undefined, { signal })
    const test = role === 'scaffold' || role === 'repair' || Boolean(config.testCommand)
    if (role === 'spec') {
      const mockSpec = '# Coursework specification (mock)\n\nGenerated by the Mattie workflow fixture.\n\n' +
        '1. Review this demonstration specification at the desk.\n2. Exercise the implementation and test branches with simulated agent results.\n'
      try {
        await writeFile(path.join(cwd,'SPEC.md'),mockSpec,{flag:'wx',mode:0o600})
        const checked = await localFile(cwd,'SPEC.md')
        if (!checked || await readFile(checked,'utf8') !== mockSpec) throw new Error('The sample SPEC.md could not be verified.')
        onLog('stdout','Created and verified a clearly marked mock SPEC.md.')
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        if (!await localFile(cwd,'SPEC.md')) throw new Error('Existing SPEC.md is not a regular workspace file.')
        onLog('stdout','The existing SPEC.md was preserved for this mock run.')
      }
    }
    const fail = test && (config.mockResult === 'always-fail' || (config.mockResult === 'fail-once' && attempt === 0))
    onLog('stdout', 'Mock ' + role + (test ? (fail ? ' test result: failed.' : ' test result: passed.') : ' step completed.'))
    return { exitCode: fail ? 1 : 0, verification: 'mock' }
  }
  if (!providers.has(provider)) throw new Error('Unsupported agent provider.')
  const previous = role === 'spec' ? await specVersion(cwd) : undefined
  if (previous) {
    const action = { type: 'ddl_prepare', existing: true }
    const decision = await askPatchApproval?.({ command: 'Overwrite existing SPEC.md',
      summary: 'Allow the specification agent to change the existing SPEC.md in this workspace?' })
    if (askPatchApproval && decision !== 'approve') throw new DOMException('SPEC.md overwrite approval declined.', 'AbortError')
    assertPolicyGate(action, { approved: decision === 'approve' })
    if ((await specVersion(cwd))?.key !== previous.key) throw new Error('SPEC.md changed during approval. Review and rerun.')
  }
  signal?.throwIfAborted()
  const runtimeEnv = agentRuntimeEnv(env)
  const launch = await agentCommand(provider, prompt, {env: runtimeEnv})
  let result
  try {
    result = await runProcess({ ...launch, cwd, signal, onLog, env: runtimeEnv })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error('Could not start the ' + providerLabels[provider] + ' CLI. Check its executable or set ' + overrideName(provider) + ' in the bridge environment.',{cause:error})
  }
  if (result.exitCode !== 0) {
    const message = result.authenticationFailed
      ? providerLabels[provider] + ' CLI authentication failed (exit code ' + result.exitCode + '). Sign in or configure the provider on the bridge computer, then retry.'
      : providerLabels[provider] + ' CLI exited with code ' + result.exitCode + '. Review the CLI diagnostics and retry.'
    return { ...result, failureMessage:message }
  }
  if (role === 'spec') {
    const spec = await specVersion(cwd)
    if (spec?.size > 0n && spec.key !== previous?.key && await localFile(cwd,'SPEC.md')) return result
    onLog('stderr', 'The agent exited successfully but produced no new or updated nonempty SPEC.md.')
    return { exitCode: 1, verification: 'unverified-spec' }
  }
  if (!['scaffold','repair'].includes(role) && !config.testCommand) return result
  const command = await testCommand(cwd, config.testCommand)
  if (!command) { onLog('stderr', 'No test command was found in the target workspace.'); return { exitCode: 1, verification: 'missing-test' } }
  await authorizeAgentShell(command, askPatchApproval, signal)
  const [name, ...args] = command
  const resolved = await testProgram(name,cwd)
  onLog('stdout', 'Running workspace tests with ' + name + '.')
  const tests = await runProcess({ ...resolved, args: [...resolved.prefix, ...args], cwd, signal, onLog, env: runtimeEnv })
  onLog(tests.exitCode === 0 ? 'stdout' : 'stderr', 'Workspace test process exit code: ' + tests.exitCode)
  return { ...tests, verification: 'test-process' }
}
