import { lstatSync } from 'node:fs'
import path from 'node:path'

// Only these projections leave the hook. Never serialize a host input, tool result,
// environment, or transcript into a desk event.
const mutation = /^(?:edit|write|replace|multiedit|notebookedit|applypatch|patch|(?:create|write|edit|patch|update|delete|remove|rename|move)file|writetofile|(?:multi)?replacefilecontent|strreplace(?:editor)?|replaceinfile|inserteditintofile)$/
const shell = /^(?:bash|pwsh|powershell|terminal|shell|exec|execcommand|shellcommand|runcommand|runshellcommand|executecommand)$/
const secretPath = /(?:^|[/\\])(?:\.env(?:rc|s|[.\-][^/\\]*)?|\.(?:aws|ssh|gnupg|kube)|\.(?:npmrc|netrc|pypirc)|\.docker[/\\]config\.json|(?:auth|creds)\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/\\]*)?|[^/\\]*(?:credential|password|secret|token|private[_-]?key|service[_-]?account)[^/\\]*|[^/\\]+\.(?:pem|key|p12|pfx|jks|kdbx))(?:[/\\]|$)/i
const logPath = /(?:^|[/\\])(?:logs?(?:[/\\]|$)|[^/\\]+\.(?:log|jsonl|sqlite|db)(?:\.|$))/i
const secretLine = /(?:\b(?:authorization|bearer|basic|password|passwd|passphrase|secret|token|api[_ -]?key|access[_ -]?key|private[_ -]?key|cookie|credential|client[_ -]?secret)\b|(?:password|passwd|secret|token|api_?key|private_?key|access_?key)\s*["']?\s*[:=]|-----BEGIN [^\n]*KEY-----|(?:https?:\/\/)[^/\s]*@|(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-)[\w-]{6,}|[A-Za-z0-9_+/=-]{32,}|[\w.+-]+@[\w.-]+\.[\w-]+)/i
const safeIdentifier = /^[\w.:-]{1,90}$/
const key = name => String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
const text = value => typeof value === 'string' ? value : ''

function filename(args) {
  return text(args.file_path ?? args.filePath ?? args.path ?? args.TargetFile ?? args.AbsolutePath ?? args.notebook_path)
}

function displayPath(path) {
  if (!path || path.length > 2048 || secretPath.test(path) || logPath.test(path)) return 'protected file'
  const normalized = path.replaceAll('\\', '/')
  const relative = /^(?:[A-Za-z]:|[/~]|\.\.)/.test(normalized) ? normalized.split('/').pop() : normalized
  if (!relative || !/^[\p{L}\p{N}_ .\/()@-]{1,120}$/u.test(relative) || secretLine.test(relative)) return 'file'
  return relative
}

function patchText(input) {
  return typeof input === 'string' ? input : text(input?.patch ?? input?.patchText ?? input?.command ?? input?.input ?? input?.diff)
}

function patchPaths(patch) {
  return Array.from(patch.matchAll(/^(?:\*\*\* (?:Update File|Add File|Delete File|Move to): |(?:\+\+\+|---) (?:[ab]\/)?)([^\r\n\t]+)/gm), m => m[1])
}

function shellCommand(input) {
  if (typeof input === 'string') return input
  const value = input?.command ?? input?.cmd ?? input?.CommandLine ?? input?.command_line
  return Array.isArray(value) ? value.filter(part => typeof part === 'string').join(' ') : text(value)
}

// Keep approval descriptions recognizable without sending shell arguments,
// embedded scripts, URIs, or user-provided labels to clients or logs.
const riskyShell = [
  [/\bgit\s+(?:[\w./-]+\s+)*?push\b[^\n;&|]*(?:--force\b|--force-with-lease\b|\s-f\b|\s\+\S)/i, 'git push --force'],
  [/\bgit(?:\.exe)?\s+(?:(?:-[A-Za-z][\w-]*)(?:[= ](?:"[^"]*"|'[^']*'|[^\s;&|]+))?\s+)*commit\b/i, 'git commit'],
  [/\bgit(?:\.exe)?\s+(?:(?:-[A-Za-z][\w-]*)(?:[= ](?:"[^"]*"|'[^']*'|[^\s;&|]+))?\s+)*push\b/i, 'git push'],
  [/\bgit(?:\.exe)?\s+(?:(?:-[A-Za-z][\w-]*)(?:[= ](?:"[^"]*"|'[^']*'|[^\s;&|]+))?\s+)*(?:apply|am)\b/i, 'Apply Git patch'],
  [/\b(?:sendmail|mailx)\b|\bgh\s+(?:issue|pr|repo|release|discussion)\s+(?:create|edit|comment|merge|review|close|delete)\b/i, 'Send an external message'],
  [/\b(?:curl(?:\.exe)?|wget|Invoke-WebRequest|Invoke-RestMethod|gh\s+api)\b.*(?:\b(?:POST|PUT|PATCH|DELETE)\b|\s(?:-[dFTf]|--(?:data[\w-]*|form[\w-]*|field|raw-field|upload-file|post-data|post-file))\b)/i, 'Make an outbound write request'],
  [/\bgit\s+reset\b[^\n;&|]*--hard\b/i, 'git reset --hard'],
  [/\b(?:rm|rmdir|unlink|del|erase|remove-item)\b/i, 'Delete files'],
  [/\b(?:sudo|runas|start-process\b[^\n]*-verb\s+runas)\b/i, 'Run with elevated privileges'],
  [/\bdrop\s+(?:table|database|schema|index)\b/i, 'SQL DROP'],
  [/\b(?:migrat(?:e|ion|ions)|db:(?:push|reset|migrate)|alembic\s+(?:upgrade|downgrade)|prisma\s+db\s+push)\b/i, 'Database migration'],
  [/\b(?:truncate\s+table|delete\s+from|format-volume|mkfs(?:\.\w+)?|git\s+clean\s+-\w*f)\b/i, 'Destructive change'],
]

function existingTarget(value,cwd) {
  if (!cwd || !path.isAbsolute(cwd) || !value || /[\x00-\x1f]/.test(value) || value.length>4096) return false
  const target=path.resolve(cwd,value)
  if (target.startsWith('\\\\')) return true
  try { lstatSync(target);return true } catch(error) { return !['ENOENT','ENOTDIR'].includes(error.code) }
}

function shellRisk(command,cwd) {
  if (command.length > 8192) return 'Long shell command'
  if (/\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b/i.test(command)) return 'Pipe input to shell'
  if (/\|\s*(?:psql|mysql|sqlcmd|sqlite3)\b/i.test(command) && /\bdrop\s+(?:table|database|schema|index)\b/i.test(command)) return 'SQL DROP'
  // Keep compound commands eligible when their first operation is read-only.
  // A search for "migrations" or a listing of a secret path is ordinary telemetry.
  for (const segment of command.split(/[;&|\n\x60]|\$\(/)) {
    const operands = segment.split(/[\s"'<>]+/).filter(Boolean)
    if ((segment.includes('>') || /\b(?:tee|Set-Content|Add-Content|Out-File|cp|mv|touch|copy|move)\b/i.test(segment)) &&
        operands.some(operand => secretPath.test(operand))) return 'Write protected file'
    const redirect=/(?:^|[^<])>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s>&]+))/.exec(segment)
    if (redirect && existingTarget(redirect[1]??redirect[2]??redirect[3],cwd)) return 'Overwrite existing file'
    if (/^\s*(?:tee|Set-Content|Add-Content|Out-File|cp|mv|copy|move|copy-item|move-item)\b/i.test(segment) &&
        operands.slice(1).some(operand=>!operand.startsWith('-')&&existingTarget(operand,cwd))) return 'Change an existing file'
    if (/^\s*(?:ls|dir|pwd|cd|echo|printf|cat|rg|grep|fd|Get-ChildItem|Get-Content|Select-String|git\s+(?:status|diff|log|show))\b/i.test(segment)) continue
    if (/^\s*find\s/i.test(segment) && !/\s-(?:exec|execdir|delete|ok|okdir)\b/i.test(segment)) continue
    const dangerous = riskyShell.find(([pattern]) => pattern.test(segment))
    if (dangerous) return dangerous[1]
  }
}

function commandLabel(command) {
  const dangerous = shellRisk(command)
  if (dangerous === 'Delete files') {
    // Single ordinary argument only. Shell fragments, absolute paths, multiple
    // targets and credentials never pass through as raw command text.
    const simple = /^\s*rm\s+((?:-[rRfFiIv]+\s+)*)([\w./-]{1,100})\s*$/.exec(command)
    if (simple) {
      const file = simple[2] === '/' ? '/' : displayPath(simple[2])
      return ('rm ' + simple[1] + file).trim()
    }
    if (/\brm\s+-[rRfF]+\b/.test(command)) return 'rm (delete files)'
  }
  if (dangerous === 'SQL DROP') {
    const object = /\bDROP\s+(TABLE|DATABASE|SCHEMA|INDEX)\b/i.exec(command)
    if (object) return 'DROP ' + object[1].toUpperCase()
  }
  if (dangerous) return dangerous
  const git = /^\s*(git\s+(?:status|diff|log|show|rev-parse|branch|ls-files))(?=\s|$)/i.exec(command)
  if (git) return git[1].toLowerCase()
  const run = /^\s*((?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|typecheck))(?=\s|$)/i.exec(command)
  if (run) return run[1].toLowerCase()
  const bin = /^\s*(ls|pwd|rg|grep|cat|echo|node|python|cargo|go|find|dir|Get-ChildItem|Get-Content)(?=\s|$)/i.exec(command)
  return bin ? bin[1] : 'Shell command'
}

function projectedLines(content, prefix) {
  if (typeof content !== 'string' || !content) return []
  return content.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n', 6).map(line => prefix + line)
}

function snippet(path, body, oldStart = 1, newStart = 1) {
  if (!path || !body.some(line => /^[+-]/.test(line))) return undefined
  const file = displayPath(path)
  if (file === 'file' || file === 'protected file') return undefined
  const oldCount = body.filter(line => !line.startsWith('+')).length
  const newCount = body.filter(line => !line.startsWith('-')).length
  function redact(line) {
    if (line.length > 512 || secretLine.test(line) || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(line)) return line[0] + '[redacted]'
    return line.length > 160 ? line.slice(0,159) + '…' : line
  }
  return { path: file, lines: [`--- a/${file}`, `+++ b/${file}`,
    `@@ -${oldCount ? oldStart : Math.max(0,oldStart-1)},${oldCount} +${newCount ? newStart : Math.max(0,newStart-1)},${newCount} @@`, ...body.map(redact)] }
}

function firstPatchFile(patch) {
  const lines = patch.split(/\r?\n/)
  const nativeHeader = /^\*\*\* (?:Add|Update|Delete) File: /
  const headerAt = i => nativeHeader.test(lines[i]) || (lines[i]?.startsWith('--- ') && lines[i+1]?.startsWith('+++ '))
  const start = lines.findIndex((_,i) => headerAt(i))
  if (start < 0) return undefined
  let end = start + 1
  while (end < lines.length && !headerAt(end) && !lines[end].startsWith('diff --git ')) end++
  const section = lines.slice(start,end)
  // Check both sides of a rename, including the native "*** Move to:" header.
  const paths = patchPaths(section.join('\n')).filter(path => path !== '/dev/null')
  if (paths.some(path => ['protected file','file'].includes(displayPath(path)))) return undefined
  return {path:paths.at(-1), lines:section}
}

function diffPreview(name, input) {
  const args = input && typeof input === 'object' ? input : {}
  if (key(name).includes('patch') || typeof input === 'string') {
    const patch = patchText(input)
    if (/-----BEGIN [^\n]*PRIVATE KEY-----/.test(patch)) return undefined
    const first = firstPatchFile(patch)
    if (!first) return undefined
    let body = []
    let oldStart = 1, newStart = 1
    for (const line of first.lines) {
      if (/^(?:\*\*\* |diff --git |--- |\+\+\+ |@@)/.test(line)) {
        if (body.some(s => /^[+-]/.test(s))) break
        body = []
        const position = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
        if (position) { oldStart = Math.max(1,+position[1]); newStart = Math.max(1,+position[2]) }
      } else if (/^[ +-]/.test(line)) {
        body.push(line)
        if (body.length === 12) break
      }
    }
    return snippet(first.path, body, oldStart, newStart)
  }
  const edit = args.edits?.[0] ?? args.ReplacementChunks?.[0] ?? args
  const previous = edit.old_string ?? edit.oldString ?? edit.TargetContent ?? edit.old_str
  const next = edit.new_string ?? edit.newString ?? edit.ReplacementContent ?? edit.new_str ?? args.content ?? args.file_text ?? args.CodeContent ?? args.new_source
  if ([previous,next].some(value => typeof value === 'string' && /-----BEGIN [^\n]*PRIVATE KEY-----/.test(value))) return undefined
  const start = Number.isInteger(edit.StartLine) && edit.StartLine > 0 ? edit.StartLine : 1
  return snippet(filename(args), [...projectedLines(previous,'-'), ...projectedLines(next,'+')], start, start)
}

export function normalizeTool(name, input = {}) {
  const tool = key(name)
  if (mutation.test(tool) && !(tool === 'strreplaceeditor' && input?.command === 'view')) {
    const path = filename(input ?? {}) || patchPaths(patchText(input)).find(path => path !== '/dev/null')
    const target = path ? displayPath(path) : 'file'
    const label = 'Edit ' + target
    const diff = diffPreview(name, input)
    return { status:'CODING', taskLabel:label, command:label, ...(diff ? {diff} : {}) }
  }
  if (shell.test(tool)) {
    const command = commandLabel(shellCommand(input))
    return { status:'TOOL_EXEC', taskLabel:'Shell · ' + command, command }
  }
  const toolLabel = typeof name === 'string' && safeIdentifier.test(name) && !secretLine.test(name) ? name : 'Tool'
  return { status:'TOOL_EXEC', taskLabel:toolLabel, command:toolLabel }
}

export function approvalMetadata(name, input, cwd) {
  const tool = key(name)
  if (!mutation.test(tool) || (tool === 'strreplaceeditor' && input?.command === 'view')) return {}
  const patch = patchText(input)
  const paths = new Set()
  const candidates = [filename(input ?? {}), ...patchPaths(patch)]
  for (const value of candidates) {
    if (!value || value === '/dev/null') continue
    if (paths.size >= 31) {
      paths.add('file targets exceed the preview limit')
      break
    }
    let relative = value
    if (path.isAbsolute(value)) {
      relative = cwd && path.isAbsolute(cwd) ? path.relative(cwd, value) : '..'
    }
    if (!relative) continue
    const safe = path.isAbsolute(relative) || /^\.\.(?:[/\\]|$)/.test(relative) ? 'file outside the workspace' : displayPath(relative)
    paths.add(safe)
  }
  const isDelete = /^(?:delete|remove)file$/.test(tool) || /^\*\*\* Delete File:|^\+\+\+ \/dev\/null/m.test(patch)
  return { ...(paths.size ? { paths:[...paths] } : {}), ...(isDelete ? { action:'file_delete' } : {}) }
}

export function isRiskyTool(name, input = {}, gateTools = process.env.MATTIE_GATE_TOOLS, cwd) {
  const tool = key(name)
  const configured = text(gateTools).split(/[,|\s]+/).filter(Boolean)
  if (configured.some(candidate => candidate === '*' || candidate.toLowerCase() === String(name).toLowerCase())) return true
  if (shell.test(tool)) return Boolean(shellRisk(shellCommand(input),cwd))
  if (/(?:send(?:email|mail|message|webhook)|post(?:message|webhook))$/.test(tool)) return true
  if (!mutation.test(tool) || (tool === 'strreplaceeditor' && input?.command === 'view')) return false
  const paths = [filename(input ?? {}), ...patchPaths(patchText(input))]
  const explicitChange=/^(?:edit|replace|multiedit|notebookedit|deletefile|removefile|renamefile|movefile|patchfile|updatefile|replac[e_].*|inserteditintofile)$/.test(tool)
  const patch=patchText(input)
  return explicitChange || /^\*\*\* (?:Update File|Delete File|Move to):|^--- (?!\/dev\/null)/m.test(patch) ||
    paths.some(file => secretPath.test(file) || /(?:^|[/\\])migrations?(?:[/\\]|$)/i.test(file) || existingTarget(file,cwd))
}
