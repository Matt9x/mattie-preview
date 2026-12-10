import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { resolveProgram, runProcess, targetDirectory } from '../agentRunner.mjs'

const sourceLimit = 24 * 1024 * 1024
export const patchLimit = 2 * 1024 * 1024
const maxEntries = 8000
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const list = text => text.split('\0').filter(Boolean)
const secretMaterial = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-|ibk_)[\w-]{16,}|(?:AKIA|ASIA)[A-Z\d]{16}/
const sensitiveName = /^(?:\.env.*|\.git|\.ssh|\.aws|\.gnupg|\.mattie|\.secrets?|\.npmrc|\.netrc|\.git-credentials|\.pypirc|node_modules|dist|id_(?:rsa|dsa|ecdsa|ed25519).*|secrets?(?:\.local)?\.json|credentials?\.json|.+\.(?:pem|key|p12|pfx|jks))$/i
const runtimeName = /^(?:ingest-token|(?:workbench|comms|schedules|patrol-cache|file-journal|instabox-runs)\.json)$/i

export function safeWorkspacePath(file) {
  return typeof file === 'string' && file.length <= 512 && !/[<>:"\\|?*\u0000-\u001f\u007f\uFFFD]/.test(file) &&
    file.split('/').every(part => part && !/[. ]$/.test(part) && !sensitiveName.test(part) && !runtimeName.test(part) &&
      !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part)) &&
    !/(?:^|\/)(?:src-tauri\/target(?:\/|$)|memory\/(?:profile\.md|courses\.json|rules\.md|decisions\.md)$)/i.test(file)
}

export function hasSecretMaterial(value, secrets = []) {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : value
  return secretMaterial.test(text) || secrets.some(secret => secret && text.includes(secret))
}

async function git(cwd, args, { input, signal, limit = patchLimit, allowedExit = [0] } = {}) {
  const binary = await resolveProgram('git')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')))
  const result = await runProcess({ executable: binary.executable, args: [...binary.prefix, '-c', 'core.fsmonitor=false', ...args], cwd, input, signal,
    collectStdout: true, collectStdoutBuffer: true, maxStdoutBytes: limit, timeoutMs: 30_000,
    env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } })
  if (!allowedExit.includes(result.exitCode) || result.stdoutTruncated) throw new Error('Git could not safely read or validate the InstaBox workspace.')
  return result.stdout
}

async function workingFile(cwd, file) {
  let current = cwd
  const parts = file.split('/')
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part)
    let info
    try { info = await lstat(current) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    if (info.isSymbolicLink() || (index < parts.length - 1 ? !info.isDirectory() : !info.isFile())) {
      throw new Error('An InstaBox path contains a link or a nonregular file.')
    }
    if (index === parts.length - 1) return { path: current, size: info.size }
  }
}

function parseBlobs(raw, entries, secrets, onLog) {
  const files = []
  let offset = 0
  for (const entry of entries) {
    const lineEnd = raw.indexOf(10, offset)
    if (lineEnd < 0) throw new Error('Git returned an incomplete workspace archive.')
    const [oid, type, size] = raw.toString('ascii', offset, lineEnd).split(' ')
    const end = lineEnd + 1 + Number(size)
    if (oid !== entry.oid || type !== 'blob' || !Number.isSafeInteger(end) || raw[end] !== 10) {
      throw new Error('Git returned an invalid workspace archive.')
    }
    const bytes = raw.subarray(lineEnd + 1, end)
    if (!hasSecretMaterial(bytes, secrets)) files.push({ path: entry.path, mode: entry.mode, data: bytes.toString('base64') })
    offset = end + 1
  }
  if (files.length !== entries.length) onLog('stdout', 'Potential credential material was excluded from source sync.')
  return files
}

export async function collectWorkspace(cwd, { signal, secrets = [], onLog = () => {} } = {}) {
  cwd = await targetDirectory(cwd)
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--relative', '--no-renames', '--name-only', '-z']
  const [raw, ignored, unstaged, staged, indexFlags, workingPrefix] = await Promise.all([
    git(cwd, ['ls-files', '--stage', '-z', '--', '.'], { signal }),
    git(cwd, ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z', '--', '.'], { signal }),
    git(cwd, [...diffArgs, '--', '.'], { signal }),
    git(cwd, [...diffArgs, '--cached', 'HEAD', '--', '.'], { signal }),
    git(cwd, ['ls-files', '-v', '-z', '--', '.'], { signal }),
    git(cwd, ['rev-parse', '--show-prefix'], { signal }),
  ])
  const prefix = workingPrefix.toString('utf8').replace(/\r?\n$/, '')
  const skipped = new Set([ignored, unstaged, staged].flatMap(value => list(value.toString('utf8'))).concat(
    list(indexFlags.toString('utf8')).filter(entry => !entry.startsWith('H ')).map(entry => entry.slice(2))))
  const entries = []
  const fingerprints = new Map()
  const names = new Set()
  let bytes = 0
  for (const record of list(raw.toString('utf8'))) {
    const match = /^(100(?:644|755)) ([a-f0-9]{40,64}) 0\t([\s\S]+)$/.exec(record)
    if (!match) continue
    const [, mode, oid, file] = match
    if (!safeWorkspacePath(prefix + file) || skipped.has(file)) continue
    const key = file.toLowerCase()
    if (names.has(key)) throw new Error('InstaBox cannot sync case-colliding paths.')
    names.add(key)
    const target = await workingFile(cwd, file)
    if (!target) continue
    bytes += target.size
    if (entries.length >= maxEntries || bytes > sourceLimit) throw new Error('The tracked workspace exceeds the InstaBox source limit.')
    fingerprints.set(file, digest(await readFile(target.path)))
    entries.push({ path: file, mode, oid })
  }
  if (!entries.length) throw new Error('InstaBox requires a Git workspace with clean, eligible tracked files.')
  const blobs = await git(cwd, ['cat-file', '--batch'], { input: entries.map(entry => entry.oid + '\n').join(''), signal,
    limit: sourceLimit + entries.length * 100 })
  const files = parseBlobs(blobs, entries, secrets, onLog)
  if (!files.length) throw new Error('InstaBox found no eligible source files after credential screening.')
  return { cwd, files, fingerprints: new Map(files.map(file => [file.path, fingerprints.get(file.path)])) }
}

export async function validatePatch(workspace, patch, secrets, signal) {
  if (typeof patch !== 'string' || Buffer.byteLength(patch) > patchLimit || hasSecretMaterial(patch, secrets) ||
    /^(?:GIT binary patch|new file mode (?!100644$)|(?:old|new) mode |deleted file mode (?!100(?:644|755)$)|rename |copy )/m.test(patch)) {
    throw new Error('InstaBox returned an unsupported patch. Review a regular text patch without mode or link changes.')
  }
  const { cwd, fingerprints } = workspace
  const prefix = (await git(cwd, ['rev-parse', '--show-prefix'], { signal })).toString('utf8').replace(/\r?\n$/, '')
  const root = await realpath((await git(cwd, ['rev-parse', '--show-toplevel'], { signal })).toString('utf8').replace(/\r?\n$/, ''))
  if (await realpath(path.resolve(root, prefix)) !== cwd) throw new Error('The InstaBox workspace scope changed.')
  const args = ['-c', 'apply.ignoreWhitespace=no', '-c', 'apply.whitespace=nowarn', 'apply', '--whitespace=nowarn',
    ...(prefix ? ['--directory=' + prefix.slice(0, -1)] : [])]
  const report = await git(root, [...args, '--numstat', '-z', '-'], { input: patch, signal })
  const records = list(report.toString('utf8'))
  const files = new Map()
  for (const record of records) {
    const match = /^(\d+)\t(\d+)\t(.+)$/.exec(record)
    const full = match?.[3]
    const file = full?.startsWith(prefix) ? full.slice(prefix.length) : undefined
    if (!safeWorkspacePath(file) || !safeWorkspacePath(full) || files.has(file.toLowerCase())) throw new Error('InstaBox returned an unsafe patch path.')
    files.set(file.toLowerCase(), { path: file, additions: Number(match[1]), deletions: Number(match[2]) })
  }
  if (!records.length || records.length > 128) throw new Error('InstaBox returned an empty or oversized patch.')
  async function check() {
    if (await realpath(cwd) !== cwd) throw new Error('The InstaBox workspace changed during review.')
    for (const { path: file } of files.values()) {
      const target = await workingFile(cwd, file)
      if (fingerprints.has(file)) {
        if (!target || target.size > sourceLimit || digest(await readFile(target.path)) !== fingerprints.get(file)) {
          throw new Error('A local file changed after InstaBox sync. Review and rerun.')
        }
      } else {
        if (target) throw new Error('InstaBox cannot overwrite a file that was outside the synced source.')
        const result = await git(root, ['check-ignore', '-z', '--stdin', '--non-matching', '-v'],
          { input: prefix + file + '\0', signal, allowedExit: [0, 1] })
        if (!result.toString('utf8').startsWith('\0\0\0')) throw new Error('InstaBox cannot create a locally ignored file.')
      }
    }
    await git(root, [...args, '--check', '-'], { input: patch, signal })
  }
  await check()
  return { files: [...files.values()], async apply() {
    await check()
    signal?.throwIfAborted()
    await git(root, [...args, '-'], { input: patch })
  } }
}
