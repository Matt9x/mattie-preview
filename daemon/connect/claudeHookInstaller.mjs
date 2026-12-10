import { readFile, stat } from 'node:fs/promises'
import { claudeSettingsFile, editHookConfig, isMattieHook, mergeMattieHookEvent, renderConfig } from '../../connectors/mattie-connect.mjs'

function ownedHooks(groups, event) {
  return (groups ?? []).flatMap(group =>
    Array.isArray(group?.hooks) ? group.hooks.filter(hook => isMattieHook(hook, 'claude', event)) : [])
}

const ownedCount = (groups, event) => ownedHooks(groups, event).length

async function readSettings(file) {
  if ((await stat(file)).size > 1024 * 1024) throw new Error('Claude settings exceed the inspection limit.')
  const config = JSON.parse((await readFile(file, 'utf8')).replace(/^\ufeff/, ''))
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid Claude settings.')
  return config
}

export async function inspectClaudeHooks({ env = process.env, file = claudeSettingsFile(env) } = {}) {
  try {
    const config = await readSettings(file)
    if (config.disableAllHooks === true || config.hooks?.enabled === false) return 'disabled'
    const { hooks } = await renderConfig('claude', 'risky')
    const events = Object.entries(hooks)
    let current = 0
    let found = false
    for (const [event, [wanted]] of events) {
      const groups = config.hooks?.[event]
      if (!Array.isArray(groups)) continue
      const installed = ownedHooks(groups, event)
      if (!installed.length) continue
      found = true
      if (installed.every(hook => hook.args?.[0] === wanted.hooks[0].args[0])) current++
    }
    return current === events.length ? 'installed' : found ? 'outdated' : 'missing'
  } catch (error) { return error.code === 'ENOENT' ? 'missing' : 'unreadable' }
}

function configHooks(config, create) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected a Claude settings object.')
  if (config.hooks === undefined && !create) return undefined
  if (config.hooks === undefined) config.hooks = {}
  if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) throw new Error('Expected a hooks object.')
  return config.hooks
}

function safeResult({ changed, changes, backup, disabled }) {
  return { changed, changes: changes ?? [], backup, disabled }
}

export async function installClaudeHooks({ env = process.env, file = claudeSettingsFile(env), dryRun = false } = {}) {
  const { hooks: template } = await renderConfig('claude', 'risky')
  const result = await editHookConfig(file, config => {
    const hooks = configHooks(config, true)
    const changes = []
    for (const [event, wanted] of Object.entries(template)) {
      const previous = Object.hasOwn(hooks, event) ? hooks[event] : []
      const next = mergeMattieHookEvent(previous, wanted, 'claude', event)
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        const before = ownedCount(previous, event)
        changes.push({ event, before, after: ownedCount(next, event), action: before ? 'replace' : 'add' })
      }
      hooks[event] = next
    }
    return changes
  }, { dryRun, keepFirstBackup: true })
  return safeResult(result)
}

export async function uninstallClaudeHooks({ env = process.env, file = claudeSettingsFile(env), dryRun = false } = {}) {
  const { hooks: template } = await renderConfig('claude', 'risky')
  const result = await editHookConfig(file, async (config, resolvedFile) => {
    const hooks = configHooks(config, false)
    if (!hooks) return []
    let original
    try { original = await readSettings(resolvedFile + '.mattie-backup') }
    catch { /* Without the backup, preserve empty shells whose origin is unknown. */ }
    const changes = []
    for (const event of Object.keys(template)) {
      const groups = hooks[event]
      if (!Array.isArray(groups)) continue
      const before = ownedCount(groups, event)
      if (!before) continue
      const next = groups.flatMap(group => {
        if (!Array.isArray(group?.hooks)) return [group]
        const remaining = group.hooks.filter(hook => !isMattieHook(hook, 'claude', event))
        if (remaining.length === group.hooks.length) return [group]
        const otherKeys = Object.keys(group).some(key => key !== 'hooks' && key !== 'matcher')
        return remaining.length || otherKeys ? [{ ...group, hooks: remaining }] : []
      })
      if (next.length || (original?.hooks && Object.hasOwn(original.hooks, event))) hooks[event] = next
      else delete hooks[event]
      changes.push({ event, before, after: 0, action: 'remove' })
    }
    if (changes.length && original && !Object.hasOwn(original, 'hooks') && Object.keys(hooks).length === 0) delete config.hooks
    return changes
  }, { dryRun, keepFirstBackup: true })
  return safeResult(result)
}
