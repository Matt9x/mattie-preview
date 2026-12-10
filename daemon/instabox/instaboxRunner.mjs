import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { agentApprovalDeclined, authorizeAgentShell, resolveExecutable, resolveProgram, runProcess, shellFreeLaunch } from '../agentRunner.mjs'
import { assertPolicyGate } from '../policy.mjs'
import { writeAtomic } from '../store.mjs'
import { collectWorkspace, hasSecretMaterial, patchLimit, validatePatch } from './workspace.mjs'

const liveProviders = new Set(['claude', 'codex', 'bash'])
const runProviders = new Set([...liveProviders, 'mock', 'chromium-patrol'])
const runStates = new Set(['running', 'waiting_approval', 'completed', 'failed', 'aborted', 'interrupted'])
const runId = /^mattie-[a-f\d-]{36}$/
const fixtureSpec = '# Coursework specification (InstaBox mock)\n'
const boxName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const sshHost = /^(?:[a-z_][a-z0-9_.-]{0,63}@)?[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/
const guestPath = new URL('./guest.cjs', import.meta.url)
const knownStates = new Set(['running', 'paused', 'suspended', 'stopped', 'starting', 'creating', 'restoring', 'stopping', 'error'])
const workspaceInstructions = 'Work within this isolated assignment directory. Keep credentials out of files and logs. ' +
  'Do not publish, send external messages, commit, or push. The local desk reviews the resulting patch.'

export async function resolveInstaboxCommand(env = process.env) {
  const override = Object.entries(env).find(([key]) => key.toUpperCase() === 'MATTIE_INSTABOX_CMD')?.[1]?.trim()
  if (override === 'npx instabox') {
    const npx = await resolveExecutable(['npx'], 'MATTIE_UNUSED_NPX_OVERRIDE', env)
    if (!npx) return null
    const launch = await shellFreeLaunch(npx)
    return { ...launch, npx: true, prefix: [...launch.prefix, '--offline', '--no', 'instabox'] }
  }
  const file = await resolveExecutable(['instabox'], 'MATTIE_INSTABOX_CMD', env)
  if (file) return shellFreeLaunch(file)
  if (override) return null
  const npx = await resolveExecutable(['npx'], 'MATTIE_UNUSED_NPX_OVERRIDE', env)
  if (!npx) return null
  const launch = await shellFreeLaunch(npx)
  return { ...launch, npx: true, prefix: [...launch.prefix, '--offline', '--no', 'instabox'] }
}

function cliEnvironment(env, token) {
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|HOMEDRIVE|HOMEPATH|HOME|APPDATA|LOCALAPPDATA|PROGRAMDATA|TMPDIR|TEMP|TMP|LANG|SSH_AUTH_SOCK)$/i.test(name))),
  INSTABOX_NO_UPDATE_CHECK: '1', ...(token ? { INSTABOX_API_KEY: token } : {}) }
}

function checked(result, stage) {
  if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error('InstaBox could not ' + stage + '.')
  return result.stdout
}

function machineState(raw) {
  const value = JSON.parse(raw)
  const status = value.status ?? value.state
  return knownStates.has(status) ? status : 'unknown'
}

async function makeDriver({ settings, getSecret, env, redactValue, launchProcess }) {
  const usedEnv = settings.instaboxCommand ? { ...env, MATTIE_INSTABOX_CMD: settings.instaboxCommand } : env
  const [launch, box, token, host] = await Promise.all([resolveInstaboxCommand(usedEnv), getSecret('instaboxBoxId'),
    getSecret('instaboxToken'), getSecret('instaboxSshHost')])
  if (!launch) throw new Error('InstaBox CLI is unavailable. Configure its executable in System.')
  if (!boxName.test(box ?? '')) throw new Error('Configure a valid InstaBox box ID in System.')
  if (host && !sshHost.test(host)) throw new Error('Configure a valid InstaBox SSH host.')
  const redact = value => redactValue(token ? value.replaceAll(token, '[redacted]') : value)
  const cleanEnv = cliEnvironment(env, token)
  function cli(args, options = {}) {
    return launchProcess({ executable: launch.executable, args: [...launch.prefix, ...args], env: cleanEnv,
      redactValue: redact, timeoutMs: 65_000, ...options })
  }
  const status = async signal => machineState(checked(await cli(['get', box, '--json'], { signal, collectStdout: true }), 'check the box'))
  async function guest(operation, id, payload, { signal, onLog, collectStdout, seconds = 60 } = {}) {
    const command = "eval(Buffer.from('" + (await readFile(guestPath)).toString('base64') + "','base64').toString())"
    const options = { signal, onLog, collectStdout, maxStdoutBytes: patchLimit, timeoutMs: (seconds + 10) * 1000,
      input: payload === undefined ? '' : JSON.stringify(payload) }
    if (host) {
      const ssh = await resolveProgram('ssh')
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
      return launchProcess({ ...options, executable: ssh.executable, env: cliEnvironment(env), redactValue: redact,
        args: [...ssh.prefix, '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
          host, ['node', '-e', command, operation, id].map(quote).join(' ')] })
    }
    return cli(['exec', box, '--stream', '--timeout', String(seconds), '--stdin', '--', 'node', '-e', command, operation, id], options)
  }
  return {
    status,
    async wake(signal) {
      const state = await status(signal)
      if (state === 'stopped') checked(await cli(['start', box, '--no-vault'], { signal }), 'start the box')
      else if (state === 'paused' || state === 'suspended') checked(await cli(['resume', box, '--no-vault'], { signal }), 'resume the box')
      else if (state !== 'running') throw new Error('The InstaBox box is currently unavailable (' + state + ').')
      checked(await cli(['exec', box, '--timeout', '10', '--', 'node', '--version'], { signal }), 'verify the guest Node.js runtime')
    },
    async snapshot(id, signal) {
      const result = await cli(['snapshot', 'save', box, '--name', id, '--root-only', '--json'], { signal, collectStdout: true, timeoutMs: 180_000 })
      const data = JSON.parse(checked(result, 'save the pre-run snapshot'))
      const snapshotId = data.id ?? data.snapshotId ?? data.snapshot?.id
      if (!boxName.test(snapshotId ?? '')) throw new Error('InstaBox did not return a valid snapshot ID.')
      return snapshotId
    },
    async prepare(id, files, signal) { checked(await guest('prepare', id, files, { signal }), 'sync the workspace') },
    async run(id, request, signal, onLog) { return guest('run', id, request, { signal, onLog, seconds: 600 }) },
    async patch(id, signal) { return checked(await guest('patch', id, undefined, { signal, collectStdout: true }), 'retrieve the patch') },
    async browser(id, url, signal) {
      const html = checked(await guest('browser', id, { url }, { signal, collectStdout: true }), 'render the patrol page')
      if (!html.trim() || /chrome-error:\/\/chromewebdata|id="main-frame-error"/.test(html)) {
        throw new Error('InstaBox Chromium did not load the patrol page.')
      }
      return html
    },
    async cleanup(id) { checked(await guest('cleanup', id, undefined, { seconds: 10 }), 'clean up its temporary workspace') },
  }
}

function mockDriver() {
  return {
    status: async () => 'running', wake: async () => {}, snapshot: async () => 'mock-snapshot-0001', prepare: async () => {},
    async run(_id, request, signal, onLog) {
      signal?.throwIfAborted()
      onLog('stdout', 'Mock InstaBox provider started.')
      return { exitCode: request.mockFailure ? 1 : 0, verification: 'instabox-mock' }
    },
    async patch() { return '' },
    async browser() { return '<!doctype html><main>Deterministic InstaBox patrol fixture</main>' },
    async cleanup() {},
  }
}

const specPatch = 'diff --git a/SPEC.md b/SPEC.md\nnew file mode 100644\n--- /dev/null\n+++ b/SPEC.md\n@@ -0,0 +1 @@\n+' + fixtureSpec

function publicRun(record, redactValue) {
  if (!record || !runId.test(record.id) || !['agent', 'browser'].includes(record.kind) ||
    !runProviders.has(record.provider) || !runStates.has(record.status) || !['real', 'mock'].includes(record.mode) ||
    typeof record.startedAt !== 'string' || !Number.isFinite(Date.parse(record.startedAt))) return null
  const { id, kind, provider, status, mode, startedAt, finishedAt, files, patchApplied } = record
  const snapshotId = typeof record.snapshotId === 'string' ? redactValue(record.snapshotId) : ''
  return { id, kind, provider, status, mode, startedAt: new Date(startedAt).toISOString(),
    ...(typeof finishedAt === 'string' && Number.isFinite(Date.parse(finishedAt)) ? { finishedAt: new Date(finishedAt).toISOString() } : {}),
    ...(boxName.test(snapshotId) ? { snapshotId } : {}),
    ...(Number.isInteger(files) && files >= 0 && files <= 128 ? { files } : {}),
    ...(patchApplied === true ? { patchApplied } : {}) }
}

export function createInstaboxRunner({ getSecret = async () => undefined, getSettings = () => ({}), env = process.env,
  mode, directory, driver, launchProcess = runProcess, redactValue = value => value } = {}) {
  const recent = []
  let activeReal = false
  const historyFile = directory && path.join(directory, 'instabox-runs.json')
  let openingHistory, historyBroken = false, saves = Promise.resolve(true)
  const publicRecords = () => recent.map(record => publicRun(record, redactValue)).filter(Boolean)

  function loadHistory() {
    openingHistory ??= (async () => {
      if (!historyFile) return
      try {
        const info = await lstat(historyFile)
        if (!info.isFile() || info.size > 32_768) throw new Error('Invalid InstaBox history.')
        const records = JSON.parse(await readFile(historyFile, 'utf8'))
        if (!Array.isArray(records)) throw new Error('Invalid InstaBox history.')
        for (const source of records.slice(0, 30)) {
          const record = publicRun(source, redactValue)
          if (record) recent.push(['running', 'waiting_approval'].includes(record.status) ? { ...record, status: 'interrupted' } : record)
        }
      } catch (error) { if (error.code !== 'ENOENT') historyBroken = true }
    })()
    return openingHistory
  }

  function saveHistory() {
    if (!historyFile || historyBroken) return Promise.resolve(!historyBroken)
    saves = saves.then(() => writeAtomic(historyFile, JSON.stringify(publicRecords()) + '\n')).then(() => true, () => false)
    return saves
  }

  async function configuration(mock) {
    const settings = await getSettings()
    const selected = mock || (mode ?? env.MATTIE_INSTABOX_MODE ?? settings.instaboxMode) === 'mock' ? 'mock' : 'real'
    return { settings, mode: selected }
  }

  async function lifecycle({ kind, provider, mock, snapshotBeforeRun, signal, onLog = () => {} }, job) {
    const config = await configuration(mock)
    await loadHistory()
    if (config.mode === 'real' && activeReal) throw new Error('An InstaBox turn already owns the configured box. Retry after it finishes.')
    const record = { id: 'mattie-' + randomUUID(), mode: config.mode, kind, provider, status: 'running', startedAt: new Date().toISOString() }
    let ownsBox = config.mode === 'real'
    if (ownsBox) activeReal = true
    recent.unshift(record)
    if (recent.length > 30) recent.pop()
    let adapter, prepareStarted = false
    const log = (channel, line) => onLog(channel, redactValue(line))
    function releaseBox() {
      if (!ownsBox) return
      activeReal = false
      ownsBox = false
    }
    async function cleanup() {
      if (!prepareStarted) return
      await adapter.cleanup(record.id)
      prepareStarted = false
      releaseBox()
      log('stdout', 'InstaBox closed the temporary session.')
    }
    try {
      signal?.throwIfAborted()
      await saveHistory()
      adapter = driver ?? (config.mode === 'mock' ? mockDriver() : await makeDriver({ ...config, getSecret, env, redactValue, launchProcess }))
      await adapter.wake(signal)
      log('stdout', 'InstaBox guest is active and healthy.')
      if (snapshotBeforeRun ?? config.settings.instaboxAutoSnapshot) {
        record.snapshotId = await adapter.snapshot(record.id, signal)
        log('stdout', 'InstaBox snapshot: ' + record.snapshotId)
        await saveHistory()
      }
      const result = await job({ adapter, record, log, cleanup, async prepare(files) {
        prepareStarted = true
        await adapter.prepare(record.id, files, signal)
      } })
      await cleanup()
      record.status = result?.exitCode ? 'failed' : 'completed'
      return result
    } catch (error) {
      record.status = signal?.aborted || error?.name === 'AbortError' ? 'aborted' : 'failed'
      try { await cleanup() } catch { log('stderr', 'InstaBox could not confirm remote cleanup. The guest command has a time limit.') }
      throw error
    } finally {
      record.finishedAt = new Date().toISOString()
      releaseBox()
      if (!await saveHistory()) log('stderr', 'InstaBox could not save recent run history.')
    }
  }

  return {
    async recentRuns() { await loadHistory(); return publicRecords() },
    async health({ probe = false, signal } = {}) {
      const config = await configuration(false)
      if (config.mode === 'mock') return { mode: 'mock', configured: true, cliAvailable: true, connected: null, status: 'mock' }
      const usedEnv = config.settings.instaboxCommand ? { ...env, MATTIE_INSTABOX_CMD: config.settings.instaboxCommand } : env
      const launch = await resolveInstaboxCommand(usedEnv).catch(() => null)
      const available = launch && (!launch.npx || probe && await launchProcess({ executable: launch.executable,
        args: [...launch.prefix, '--version'], env: cliEnvironment(env), timeoutMs: 5000, signal }).then(result => result.exitCode === 0, () => false))
      const configured = boxName.test(await getSecret('instaboxBoxId') ?? '')
      let connected = null, status = 'unchecked'
      if (probe && available && configured) {
        try { status = await (await makeDriver({ ...config, getSecret, env, redactValue, launchProcess })).status(signal); connected = status !== 'unknown' }
        catch { status = 'unavailable'; connected = false }
      }
      return { mode: config.mode, configured, cliAvailable: Boolean(available), npxAvailable: Boolean(launch?.npx), connected, status }
    },
    async renderBrowser({ url, signal, onLog, snapshotBeforeRun, mock } = {}) {
      const target = new URL(url)
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.port || target.href.length > 2048) {
        throw new Error('Choose a public HTTP or HTTPS patrol URL.')
      }
      return lifecycle({ kind: 'browser', provider: 'chromium-patrol', snapshotBeforeRun, mock, signal, onLog },
        async ({ adapter, record, prepare, log }) => {
          await prepare([])
          log('stdout', 'Rendering the patrol page in InstaBox Chromium.')
          return adapter.browser(record.id, target.href, signal)
        })
    },
    async runAgent({ provider, role, prompt, cwd, signal, onLog, attempt = 0, node, askPatchApproval }) {
      const config = node.config ?? {}
      if (!liveProviders.has(provider) && provider !== 'mock') throw new Error('Choose Claude Code, Codex, Bash, or Mock for an InstaBox workflow.')
      const injected = ['plannerApiKey', 'githubToken', 'imapPass', 'smtpPass', 'instaboxToken']
      const providerSecrets = Object.entries(env).filter(([key]) => /^(?:OPENAI|ANTHROPIC)_API_KEY$/i.test(key)).map(([, value]) => value)
      const secrets = [...await Promise.all(injected.map(getSecret)), ...providerSecrets].filter(Boolean)
      if (typeof prompt !== 'string' || Buffer.byteLength(prompt) > 75_000 || hasSecretMaterial(prompt, secrets)) {
        throw new Error('InstaBox requires a bounded assignment brief without credential material.')
      }
      const testCommand = config.testCommand
      if (testCommand !== undefined && (!Array.isArray(testCommand) || !testCommand.length || testCommand.length > 32 ||
        testCommand.some(arg => typeof arg !== 'string' || !arg || arg.length > 2048 || arg.includes('\0') || hasSecretMaterial(arg, secrets)))) {
        throw new Error('Choose a bounded InstaBox test command without credential material.')
      }
      if (provider === 'bash') await authorizeAgentShell(prompt, askPatchApproval, signal, { highRisk: true })
      if (testCommand) await authorizeAgentShell(testCommand, askPatchApproval, signal)
      const workspace = await collectWorkspace(cwd, { signal, secrets, onLog })
      return lifecycle({ kind: 'agent', provider, mock: provider === 'mock', snapshotBeforeRun: config.snapshotBeforeRun, signal, onLog },
        async ({ adapter, record, log, prepare, cleanup }) => {
          await prepare(workspace.files)
          log('stdout', 'InstaBox synced ' + workspace.files.length + ' clean tracked files.')
          const runsTests = Boolean(testCommand) || ['scaffold', 'repair'].includes(role)
          const request = { provider, role, prompt: provider === 'bash' ? prompt : workspaceInstructions + '\n\n' + prompt,
            testCommand, mockFailure: runsTests && (config.mockResult === 'always-fail' || (config.mockResult === 'fail-once' && attempt === 0)) }
          const result = await adapter.run(record.id, request, signal, log)
          if (result.exitCode !== 0) return { ...result, snapshotId: record.snapshotId }
          signal?.throwIfAborted()
          const returned = await adapter.patch(record.id, signal)
          const synthesizeSpec = !returned && record.mode === 'mock' && role === 'spec' && !workspace.fingerprints.has('SPEC.md')
          const patch = synthesizeSpec ? specPatch : returned
          await cleanup()
          if (!patch) {
            if (role === 'spec' && record.mode === 'real') {
              log('stderr', 'The InstaBox agent returned no specification patch.')
              return { ...result, snapshotId: record.snapshotId, exitCode: 1, verification: 'unverified-spec' }
            }
            return { ...result, snapshotId: record.snapshotId }
          }
          const guarded = await validatePatch(workspace, patch, secrets, signal)
          record.files = guarded.files.length
          log('stdout', 'InstaBox retrieved a patch for ' + guarded.files.length + ' file(s).')
          const details = guarded.files.length + ' file(s). ' + guarded.files.map(({ path, additions, deletions }) =>
            path + ' (+' + additions + ' −' + deletions + ')').join(', ')
          const preview = patch.split('\n').filter(line => /^[+-](?![+-])/.test(line)).slice(0, 5).join(' ').slice(0, 180)
          record.status = 'waiting_approval'
          const resolution = await askPatchApproval?.({ command: 'Apply InstaBox patch',
            summary: (details.slice(0, 1700) + (preview ? ' · ' + preview : '')).slice(0, 1980) })
          const approved = (resolution?.decision ?? resolution) === 'approve'
          if (askPatchApproval && !approved) throw agentApprovalDeclined('InstaBox patch approval declined.', resolution)
          assertPolicyGate('instabox_apply_patch', { approved })
          signal?.throwIfAborted()
          await guarded.apply()
          record.patchApplied = true
          log('stdout', 'InstaBox patch applied after desk approval.')
          return { ...result, snapshotId: record.snapshotId, patchApplied: true }
        })
    },
  }
}
