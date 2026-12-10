import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { postIntakeEvent } from '../connectors/shared/bridgeClient.mjs'
import { installClaudeHooks, uninstallClaudeHooks } from '../daemon/connect/claudeHookInstaller.mjs'
import { detectEnvironment, localBridgeUrl } from '../daemon/connect/detector.mjs'
import { defaultDataDir } from '../daemon/secrets.mjs'

const usage = `Mattie Connect
  npm run mattie:connect                            Detect tools and offer setup in an interactive terminal
  npm run mattie:connect -- --detect [--json]        Show local readiness
  npm run mattie:connect -- --dry-run                Preview Claude hook changes
  npm run mattie:connect -- --apply claude           Add Claude hooks and retain the first backup
  npm run mattie:connect -- --uninstall claude       Remove Mattie Claude hooks
  npm run mattie:connect -- --verify [--json]        Confirm intake with a local test event`

const labels = { bridge: 'Local Bridge', claudeCode: 'Claude Code hooks', t3Serve: 'T3 Serve',
  codexCli: 'Codex CLI', eventApi: 'Universal Event API' }

async function verify() {
  const deadline = performance.now() + 1900
  const bridge = localBridgeUrl(process.env.MATTIE_BRIDGE_URL)
  if (!bridge) throw new Error('Use an HTTP(S) Bridge URL on 127.0.0.1.')
  let token = process.env.MATTIE_INGEST_TOKEN?.trim()
  if (!token) {
    try { token = (await readFile(join(defaultDataDir(), 'ingest-token'), 'utf8')).trim() }
    catch { throw new Error('Start the Local Bridge or provide its pairing token via MATTIE_INGEST_TOKEN.') }
  }
  if (!token) throw new Error('Set the local pairing token before running verification.')
  const event = { source: 'connect', sessionId: 'verify-' + randomUUID(), project: 'Mattie connection test', provider: 'Local' }
  const receipt = await postIntakeEvent({ ...event, type: 'progress', summary: 'Received a connection test event.' }, {
    bridgeUrl: bridge.href, token, timeoutMs: Math.max(1, Math.floor(deadline - performance.now())),
  })
  if (receipt?.ok !== true || receipt.sessionId !== event.sessionId || typeof receipt.eventId !== 'string') {
    throw new Error('The Local Bridge did not confirm the test event. Check that it is running and the pairing token matches.')
  }
  // Release the temporary logical lease with a terminal event using the remaining verification budget.
  const remaining = Math.floor(deadline - performance.now())
  if (remaining > 100) await postIntakeEvent({ ...event, type: 'completed', summary: 'Connection test complete.' }, {
    bridgeUrl: bridge.href, token, timeoutMs: Math.min(remaining, 450),
  })
  return { verified: true, eventId: receipt.eventId, queued: receipt.queued === true,
    elapsedMs: Math.round(1900 - (deadline - performance.now())) }
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) return console.log(usage)
  const json = args.includes('--json')
  const dryRun = args.includes('--dry-run')
  const [action, target, ...remaining] = args.filter(arg => arg !== '--json' && arg !== '--dry-run')
  const hookChange = action === '--apply' || action === '--uninstall'
  if (remaining.length || (hookChange ? target !== 'claude' : target !== undefined || ![undefined, '--detect', '--verify'].includes(action)) ||
      (dryRun && (action === '--verify' || action === '--detect'))) throw new Error(usage)

  if (action === '--verify') {
    const result = await verify()
    console.log(json ? JSON.stringify(result) : `Bridge confirmed the test event in ${result.elapsedMs} ms.`)
    return
  }
  if (hookChange || dryRun) {
    const result = action === '--uninstall' ? await uninstallClaudeHooks({ dryRun }) : await installClaudeHooks({ dryRun })
    if (json) console.log(JSON.stringify({ ...result, backup: Boolean(result.backup), dryRun }))
    else {
      console.log(result.changed ? dryRun ? 'Planned Claude hook changes:' : 'Updated Claude hooks:' : 'Claude hooks already match the request.')
      for (const change of result.changes) console.log(`  ${change.event}  ${change.action}  (${change.before} → ${change.after})`)
      if (result.backup) console.log('Saved the first settings backup beside settings.json.')
      if (result.disabled && action !== '--uninstall') console.log('Claude settings keep hooks disabled.')
    }
    return
  }

  const report = await detectEnvironment()
  if (json) { console.log(JSON.stringify(report)); return }
  for (const [key, label] of Object.entries(labels)) console.log(`${label.padEnd(21)} ${report[key]}`)
  if (action === '--detect') return
  const outdated = report.claudeCode === 'outdated'
  if (process.stdin.isTTY && process.stdout.isTTY && (outdated || report.claudeCode === 'missing')) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const action = outdated ? 'Update' : 'Install'
      if (/^y(?:es)?$/i.test((await terminal.question(action + ' Mattie Claude Code hooks? [y/N] ')).trim())) {
        const installed = await installClaudeHooks()
        console.log(installed.changed ? 'Claude hooks are ready. The first settings backup is retained.' : 'Claude hooks are already installed.')
      }
    } finally { terminal.close() }
  }
  console.log('Verify with npm run mattie:connect -- --verify')
}

const args = process.argv.slice(2)
main(args).catch(error => {
  const message = error instanceof Error ? error.message : 'Mattie Connect could not complete the request.'
  if (args.includes('--json')) console.log(JSON.stringify({ error: message }))
  else console.error(message)
  process.exitCode = 1
})
