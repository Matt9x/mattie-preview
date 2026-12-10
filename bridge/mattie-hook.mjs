#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { approvalTimeoutMs, postEvent, requestApproval } from '../connectors/shared/bridgeClient.mjs'
import * as claude from './providers/claude.mjs'
import * as codex from './providers/codex.mjs'
import * as antigravity from './providers/antigravity.mjs'
import * as zcode from './providers/zcode.mjs'
import { approvalMetadata, normalizeTool, isRiskyTool } from './providers/normalize.mjs'

const providers = new Map([
  ['claude', ['Claude Code', claude]], ['codex', ['Codex', codex]],
  ['antigravity', ['Antigravity', antigravity]], ['zcode', ['ZCode', zcode]],
])
const options = Object.fromEntries(['agent','event','mode','policy','bridge-url'].map(name => [name, {type:'string'}]))
const policies = new Set(['risky','permission-only','all'])
const statusBudgetMs = 450
const minStatusNetworkMs = 120

export function statusTimeoutMs(elapsedMs) {
  const remaining = Math.floor(statusBudgetMs - elapsedMs)
  return remaining >= minStatusNetworkMs ? remaining : 0
}

// A host may keep its pipe open or send a long prompt. Bound bytes AND elapsed
// time. Never read a path from stdin as a fallback for oversized input.
function readInput(stream, waitMs) {
  return new Promise(resolve => {
    let length = 0
    const chunks = []
    const timer = setTimeout(finish, waitMs)
    function finish() {
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('end', finish)
      stream.off('error', fail)
      stream.pause()
      stream.unref?.()
      try { resolve(JSON.parse(Buffer.concat(chunks).toString().trim())) }
      catch { resolve(undefined) }
    }
    function fail() {
      chunks.length = 0
      finish()
    }
    function onData(chunk) {
      length += chunk.length
      if (length > 512 * 1024) return fail()
      chunks.push(chunk)
    }
    stream.on('data', onData)
    stream.once('end', finish)
    stream.once('error', fail)
  })
}

function identity(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return undefined
  // A session ID is opaque. Never echo free text or a path as an identifier.
  if (/^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(sessionId) && !/^(sk-|gh[pousr]_|github_pat_|AIza|AKIA|xox[baprs]-)/i.test(sessionId)) return sessionId
  return 'session-' + createHash('sha256').update(sessionId).digest('hex').slice(0,24)
}

function telemetry(event, details, tool) {
  if (event === 'Notification') {
    const idle = details.notificationType === 'idle_prompt'
    return { status: idle ? 'IDLE' : 'THINKING', taskLabel: idle ? 'Standby' : 'Native notification',
      log: idle ? 'Waiting for a new prompt.' : 'The host requested attention.' }
  }
  if (event === 'Stop' || event === 'StopFailure' || event === 'PostInvocation' || event === 'SessionEnd') {
    return { status:'COMPLETED', taskLabel:details.failed ? 'Finished with an error' : 'Finished', progress:1,
      log:details.failed ? 'Session ended with an error.' : 'Agent finished.' }
  }
  if (event === 'PostToolUseFailure' || (event === 'PostToolUse' && details.failed)) {
    return { status:'THINKING', taskLabel:'Reviewing tool failure', log:'Tool execution failed.' }
  }
  if (event === 'PostToolUse') {
    return { status:'THINKING', taskLabel:'Reviewing tool output', diff:null, log:'Tool completed.' }
  }
  if (event === 'SessionStart') return { status:'THINKING', taskLabel:'Starting session', log:'Session started.', progress:0 }
  if (event === 'UserPromptSubmit' || event === 'PreInvocation') {
    return { status:'THINKING', taskLabel:'Thinking', log:'Agent is processing a request.' }
  }
  if (['PreToolUse','PermissionRequest'].includes(event) && details.tool) {
    return { ...tool, diff:tool.diff ?? null, log:tool.taskLabel }
  }
}

export async function runHook(args, stream = process.stdin) {
  const {values} = parseArgs({args,options})
  const provider = providers.get(values.agent)
  const mode = values.mode ?? 'status'
  const policy = values.policy ?? process.env.MATTIE_APPROVAL_POLICY ?? 'risky'
  if (!provider || !['status','gate'].includes(mode) || !policies.has(policy)) return
  const raw = await readInput(stream, 130)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const [name, adapter] = provider
  const details = adapter.readEvent(raw)
  const event = values.event ?? details.event
  const commsSession = /^mattie-comms:[a-f0-9-]{36}$/.test(process.env.MATTIE_COMMS_SESSION_ID ?? '') ? process.env.MATTIE_COMMS_SESSION_ID : undefined
  const sessionId = commsSession ?? identity(details.sessionId)
  if (!sessionId || !event) return
  const base = {provider:name, name, sessionId}
  const tool = normalizeTool(details.tool, details.input)
  const wantsGate = typeof details.tool === 'string' && (
    (event === 'PermissionRequest' && values.agent !== 'antigravity') ||
    (mode === 'gate' && event === 'PreToolUse' && (policy === 'all' ||
      (policy === 'risky' && isRiskyTool(details.tool,details.input,undefined,typeof raw.cwd==='string'?raw.cwd:process.cwd())))))
  const bridgeUrl = commsSession ? process.env.MATTIE_BRIDGE_URL : values['bridge-url']
  if (wantsGate) {
    const scopeEvidence = approvalMetadata(details.tool, details.input, typeof raw.cwd === 'string' ? raw.cwd : process.cwd())
    let guidance
    const answer = await requestApproval({...base, ...scopeEvidence, command:tool.command,
      summary:'Approve ' + tool.taskLabel + '?', diff:tool.diff ?? null}, {
      bridgeUrl, timeoutMs:approvalTimeoutMs(), onAdjustment:value=>{guidance=value},
    })
    return adapter.decision(event, answer, guidance)
  }
  const payload = telemetry(event, details, tool)
  if (payload) {
    // Leave enough time for a network attempt without extending the process budget.
    const remaining = statusTimeoutMs(performance.now())
    if (remaining > 0) await postEvent({...base, ...payload}, {bridgeUrl, signal:AbortSignal.timeout(remaining)})
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const out = await runHook(process.argv.slice(2))
    if (out) process.stdout.write(JSON.stringify(out) + '\n', () => process.exit(0))
    else process.exit(0)
  } catch {
    // No decision leaves the provider's own prompt and policy in control.
  }
}
