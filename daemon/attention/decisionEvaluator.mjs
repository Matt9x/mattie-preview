export const defaultIntentScope = Object.freeze({
  summary: 'Continue the current task within its workspace',
  allowSchemaChange: false,
  allowExternalSend: false,
  allowGitPush: false,
})

const schemaPathPattern = /(?:^|\/)(?:migrations?(?:\/|$)|schema\.(?:sql|prisma|rb|graphql)$|(?:prisma|db|database)\/schema(?:\/|\.|$))/i
const gitPushPattern = /^(?:git(?:\.exe)?\s+(?:(?:--?[a-z][\w-]*(?:[= ](?:"[^"]*"|'[^']*'|[^\s;&|]+))?)\s+)*push|push\s+(?:code|branch|commits))\b/i
const gitForcePattern = /(?:^|\s)(?:-f|--force(?:-with-lease)?(?:=\S+)?|\+\S+)(?=\s|$)/i
const emailPattern = /^(?:(?:send|forward|dispatch)\b.{0,100}\be-?mail\b|e-?mail\s+|sendmail\b|mailx\b|[\w:.]*send[-_]?e?-?mail\b)/i
const externalPattern = /^(?:make an outbound write request|send an external message|send(?:_|\s+)message|post(?:_|\s+)(?:message|webhook)|[\w:.]*(?:send|post)[-_]?(?:message|webhook))\b/i
const destructivePattern = /^(?:(?:rm|rmdir|unlink|del|erase|remove-item)(?:\.exe)?|delete(?:_|\s+)(?:files?|folders?|directories|records?)|destructive change|(?:SQL\s+)?drop\s+(?:table|database|schema|index)|truncate\s+table|delete\s+from|git\s+reset\s+--hard|git\s+clean\s+(?:--force|-\w*f\w*))\b/i
const schemaCommandPattern = /^(?:apply\s+(?:a\s+)?migration|database migration|(?:alter|create)\s+(?:table|schema)|(?:[\w-]+\s+){0,3}(?:db:(?:push|reset|migrate)|prisma\s+db\s+push|prisma\s+migrate|alembic\s+(?:upgrade|downgrade)))\b/i
const fileTargetPattern = /^(?:Edit|Write|Delete|Remove|Move|Rename)\s+(.+?)\s*$/i
const editCommandPattern = /^(?:edit|write|move|rename|apply[_ -]?patch|apply git patch|change an existing file|overwrite existing file)\b/i
const readTargetPattern = /^git\s+(?:status|diff|log)\s+--\s+(.+?)\s*$/i
const opaqueCommandPattern = /[|;&<>\r\n\x60]|\$\(|\$\{|\[redacted\]|…|\.\.\.$|\b(?:eval|exec|iex|invoke-expression|encodedcommand|base64)\b|^(?:pipe input to shell|long shell command|(?:bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?\b|(?:node|python[23]?|perl|ruby)\s+(?:-e|-c|-m)\b)/i
const pathHeaderPattern = /^(?:\*\*\* (?:Add File|Update File|Delete File|Move to): |--- a\/|\+\+\+ b\/)([^\t]+)/
const incompleteTargets = new Set(['file', 'file targets exceed the preview limit', '[redacted]'])

function compact(value, limit) {
  return (value ?? '').replace(/[\x00-\x20\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, limit)
}

function normalizePath(value) {
  const raw = value.trim().replaceAll('\\', '/')
  if (!raw || raw === '/dev/null') return undefined
  if (/^(?:\/|~|[a-z]:)/i.test(raw) || raw === 'file outside the workspace') return 'file outside the workspace'
  const parts = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) return 'file outside the workspace'
      parts.pop()
    } else parts.push(part)
  }
  return parts.join('/') || undefined
}

function segmentMatches(pattern, value) {
  if (!pattern.includes('*') && !pattern.includes('?')) return pattern === value
  let patternIndex = 0, valueIndex = 0, starIndex = -1, checkpoint = 0
  while (valueIndex < value.length) {
    if (pattern[patternIndex] === '*') {
      starIndex = patternIndex++
      checkpoint = valueIndex
    } else if (pattern[patternIndex] === '?' || pattern[patternIndex] === value[valueIndex]) {
      patternIndex++
      valueIndex++
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1
      valueIndex = ++checkpoint
    } else return false
  }
  while (pattern[patternIndex] === '*') patternIndex++
  return patternIndex === pattern.length
}

function globMatches(pattern, path) {
  if (!pattern.includes('*') && !pattern.includes('?')) return pattern === path
  if (pattern === '**') return true
  if (pattern.endsWith('/**') && !/[?*]/.test(pattern.slice(0, -3))) {
    const prefix = pattern.slice(0, -3)
    return path === prefix || path.startsWith(prefix + '/')
  }
  const pieces = pattern.split('/')
  const segments = path.split('/')
  let pieceIndex = 0, segmentIndex = 0, wildcardIndex = -1, checkpoint = 0
  while (segmentIndex < segments.length) {
    const piece = pieces[pieceIndex]
    if (piece === '**') {
      wildcardIndex = pieceIndex++
      checkpoint = segmentIndex
    } else if (piece !== undefined && segmentMatches(piece, segments[segmentIndex])) {
      pieceIndex++
      segmentIndex++
    } else if (wildcardIndex >= 0) {
      pieceIndex = wildcardIndex + 1
      segmentIndex = ++checkpoint
    } else return false
  }
  while (pieces[pieceIndex] === '**') pieceIndex++
  return pieceIndex === pieces.length
}

function targetPaths(approval, diff, command) {
  const projectPaths = (approval.paths ?? []).map(normalizePath).filter(Boolean)
  const commandText = command.replace(/^Shell\s*·\s*/i, '')
  const rawTarget = (fileTargetPattern.exec(commandText) ?? readTargetPattern.exec(commandText))?.[1]
  const target = rawTarget?.replace(/^(['"])(.*)\1$/, '$2')
  const literalTarget = target && (target === 'protected file' || target === 'file outside the workspace' ||
    /^[\w.@%+()/\\:-]+$/u.test(target) && /[/.\\]/.test(target)) ? target : undefined
  const previews = [
    diff?.path, ...(diff?.lines ?? []).slice(0,128).map(line => pathHeaderPattern.exec(line)?.[1]), literalTarget,
  ].filter(Boolean).map(normalizePath).filter(path => path && (
    path.includes('/') || projectPaths.includes(path) || !projectPaths.some(file => file.endsWith('/' + path))
  ))
  return [...new Set([...projectPaths, ...previews])]
}

export function compileIntentPathRules(scope) {
  return {
    allowed: scope.allowedPaths?.map(normalizePath).filter(Boolean) ?? [],
    forbidden: scope.forbiddenPaths?.map(normalizePath).filter(Boolean) ?? [],
  }
}

function checkNormalizedIntentPath(path, { allowed, forbidden }) {
  if (path === 'file outside the workspace') return 'outside_workspace'
  if (path === 'protected file') return 'protected_file'
  if (!path || incompleteTargets.has(path)) return undefined
  if (forbidden.some(pattern => globMatches(pattern, path))) return 'forbidden'
  if (allowed.length && !allowed.some(pattern => globMatches(pattern, path))) return 'outside_scope'
}

export const readIntentPathViolation = (path, rules) => checkNormalizedIntentPath(normalizePath(path), rules)
export const isSchemaPath = path => schemaPathPattern.test(normalizePath(path) ?? '')

function pathMismatch(paths, scope) {
  const rules = compileIntentPathRules(scope)
  for (const path of paths) {
    switch (checkNormalizedIntentPath(path, rules)) {
      case 'outside_workspace': return 'Touches a file outside the workspace.'
      case 'protected_file': return 'Touches a protected file whose path is withheld.'
      case 'forbidden': return 'Touches ' + path + ', which the declared scope forbids.'
      case 'outside_scope': return 'Touches ' + path + ' outside the declared path scope.'
    }
  }
  return ''
}

function collectDetails(approval, scope, command, paths) {
  const commandText = command.replace(/^Shell\s*·\s*/i, '')
  const commands = commandText.split(/[|;&\r\n]+/).map(part => part.trim())
  const likely = pattern => commands.some(part => pattern.test(part))
  const action = approval.action
  const isDelete = action === 'file_delete' || likely(destructivePattern)
  const isEmail = action === 'email_send' || likely(emailPattern)
  const isExternal = action === 'external_send' || isEmail || likely(externalPattern)
  const isPush = action === 'git_push' || likely(gitPushPattern)
  const isForced = commands.some(part => gitPushPattern.test(part) && gitForcePattern.test(part))
  const isSchema = action === 'schema_change' || paths.some(isSchemaPath) || likely(schemaCommandPattern)
  const pathReason = pathMismatch(paths, scope)
  const schemaReason = isSchema && !scope.allowSchemaChange ? 'Database schema changes are disabled.' : ''
  if (isDelete) return {
    headline: 'Allow this destructive change?', intentStatus: 'high_risk', intentReason: 'This action deletes data or discards existing changes.',
    recommendedAction: 'abort', recommendation: 'Abort this step and ask the agent to identify a reversible alternative.', action: 'delete',
  }
  if (isForced || (isPush && !scope.allowGitPush)) return {
    headline: isForced ? 'Allow rewriting a remote Git branch?' : 'Push commits to a remote repository?',
    intentStatus: 'high_risk', intentReason: isForced ? 'A force push can overwrite remote history.' : 'The declared scope does not authorize Git pushes.',
    recommendedAction: 'adjust', recommendation: 'Keep the changes local and ask for a separate push decision.', action: 'push',
  }
  if (isExternal && !scope.allowExternalSend) return {
    headline: isEmail ? 'Send this outbound email?' : 'Send information outside the workspace?',
    intentStatus: 'high_risk', intentReason: 'The declared scope does not authorize sending information externally.',
    recommendedAction: 'adjust', recommendation: 'Prepare a draft and review the recipient before sending.', action: isEmail ? 'email' : 'external',
  }
  const actionLabel = isSchema ? 'schema' : isEmail ? 'email' : isExternal ? 'external' : isPush ? 'push' : 'edit'
  if (pathReason || schemaReason) return {
    headline: isSchema ? 'Allow modifying database schema?' : 'Apply this change outside the declared scope?',
    intentStatus: 'scope_conflict', intentReason: [pathReason, schemaReason].filter(Boolean).join(' '),
    recommendedAction: 'adjust',
    recommendation: isSchema && schemaReason
      ? /\b(?:duplicat\w*|deduplicat\w*)\b/i.test(scope.summary + ' ' + approval.summary)
        ? 'Keep the existing schema and solve deduplication in the application layer first.'
        : 'Keep the existing schema and ask the agent for an application-layer solution.'
      : 'Ask the agent to revise the change to stay within the declared paths.',
    action: actionLabel,
  }
  const opaque = opaqueCommandPattern.test(commandText)
  const trustedTargets = paths.length > 0 && !paths.some(path => incompleteTargets.has(path))
  const recognizedAction = action === 'edit' || isSchema || isPush || isExternal ||
    editCommandPattern.test(commandText) || readTargetPattern.test(commandText)
  if (opaque || !(trustedTargets && (recognizedAction || approval.diff))) return {
    headline: 'Review this unverified action?', intentStatus: 'uncertain',
    intentReason: opaque ? 'The command contains shell operations that could not be verified.' :
      'Insufficient path/diff evidence to verify scope alignment.',
    recommendedAction: 'inspect', recommendation: 'Inspect the evidence or ask for a scoped change with explicit targets.',
    action: actionLabel,
  }
  const questions = {
    schema: 'Allow modifying database schema?',
    email: 'Send this outbound email?',
    external: 'Send information outside the workspace?',
    push: 'Push commits to a remote repository?',
    edit: paths.length ? 'Apply this proposed change?' : 'Allow this tool action?',
  }
  return {
    headline: questions[actionLabel], intentStatus: 'aligned',
    intentReason: 'The listed targets and action fit the declared scope.',
    recommendedAction: 'approve', recommendation: 'Review the evidence and approve if it matches the task.', action: actionLabel,
  }
}

function impactReadout(action, paths, diff, schemaTables) {
  if (action === 'email') return '1 outbound email'
  if (action === 'external') return '1 outbound action'
  if (action === 'push') return 'Remote Git branch'
  if (action === 'schema' && schemaTables > 0) return schemaTables + ' schema ' + (schemaTables === 1 ? 'table' : 'tables')
  if (!diff?.lines.length && !paths.length) return action === 'delete' ? 'Potential data loss' : '1 tool action'
  const count = paths.length || 1
  const files = count + (count === 1 ? ' file' : ' files')
  if (!diff?.lines.length) return files
  let additions = 0, deletions = 0
  for (const line of diff.lines) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) additions++
    if (line.startsWith('-') && !line.startsWith('--- ')) deletions++
  }
  return files + ' · +' + additions + ' / -' + deletions
}

function evidenceReadout({ testsPassed, testsTotal, diffInspected }) {
  if (Number.isInteger(testsPassed) && Number.isInteger(testsTotal) && testsTotal > 0 && testsPassed >= 0 && testsPassed <= testsTotal) {
    return testsPassed + '/' + testsTotal + ' tests passing'
  }
  return diffInspected ? 'Diff inspected' : 'No tests run yet'
}

function rationaleReadout(approval, command) {
  const actionLabel = text => compact(text, 2048).replace(/^approve\s+/i, '').replace(/^shell\s*·\s*/i, '').replace(/\?$/, '').toLowerCase()
  const description = approval.rationale || approval.summary
  if (description && actionLabel(description) !== actionLabel(command)) return compact(description, 200)
  return 'The agent requested approval for this step.'
}

export function evaluateDecisionCard(approval, scope = defaultIntentScope, telemetry = {}) {
  const diffPreview = telemetry.diffPreview ?? approval.diff
  const command = (approval.command ?? '').slice(0, 2048)
  const paths = targetPaths(approval, diffPreview, command)
  const { action, ...intent } = collectDetails({ ...approval, diff: diffPreview }, scope, command, paths)
  return {
    id: approval.id,
    slotIndex: telemetry.slotIndex ?? 0,
    provider: compact(telemetry.provider, 70) || 'Local',
    source: telemetry.source ?? 'mock',
    projectLabel: compact(telemetry.projectLabel, 90) || 'Desk request',
    timestamp: telemetry.timestamp ?? 0,
    ...(telemetry.expiresAt === undefined ? {} : { expiresAt: telemetry.expiresAt }),
    contractVersion: scope.version ?? 1,
    ...(telemetry.reevaluatedFromVersion === undefined ? {} : { reevaluatedFromVersion: telemetry.reevaluatedFromVersion }),
    ...intent,
    rationale: rationaleReadout(approval, command),
    impact: impactReadout(action, paths, diffPreview, approval.schemaTableCount),
    evidence: evidenceReadout(telemetry),
    ...(diffPreview ? { diffPreview } : {}),
    rawCommand: command,
  }
}
