import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { on, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { startBridge } from './mattie-bridge.mjs'
import * as hookModule from './mattie-hook.mjs'
import { normalizeTool, isRiskyTool } from './providers/normalize.mjs'

const hook = fileURLToPath(new URL('./mattie-hook.mjs', import.meta.url))
const privateText = 'private-fixture-value'
const sample = { claude:'Claude Code', codex:'Codex', antigravity:'Antigravity', zcode:'ZCode' }

function payload(agent, event, tool = 'Bash', input = {command:'rm -rf ./generated'}) {
  if (agent === 'antigravity') {
    return {hookEventName:event, conversationId:'session-'+agent, lastUserInput:privateText,
      toolCall:{name:tool === 'Bash' ? 'run_command' : tool, args:tool === 'Bash' ? {CommandLine:input.command} : input}}
  }
  if (agent === 'zcode') return {hookEventName:event, sessionId:'session-'+agent, toolName:tool, toolInput:input, prompt:privateText}
  return {hook_event_name:event, session_id:'session-'+agent, tool_name:tool, tool_input:input, prompt:privateText}
}

function launch(agent, raw, options = {}) {
  const start = performance.now()
  const args = [hook,'--agent',agent]
  if (options.mode !== 'omit') args.push('--mode',options.mode ?? 'gate')
  if (options.event) args.push('--event', options.event)
  if (options.policy) args.push('--policy', options.policy)
  const child = spawn(process.execPath, args, {windowsHide:true, stdio:['pipe','pipe','pipe'],
    env:{...process.env,MATTIE_BRIDGE_URL:options.url, MATTIE_APPROVAL_POLICY:'risky',
      MATTIE_APPROVAL_TIMEOUT_MS:String(options.timeoutMs ?? 2500), MATTIE_GATE_TOOLS:options.tools ?? ''}})
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.on('error', () => {}) // Oversized input may close the reader early.
  const done = once(child,'close').then(([exit,signal]) => ({exit,signal,stdout,stderr,ms:performance.now()-start}))
  const data = typeof raw === 'string' ? raw : JSON.stringify(raw)
  if (options.keepOpen) child.stdin.write(data)
  else child.stdin.end(data)
  return done
}

async function testBridge(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mattie-hook-'))
  const bridge = await startBridge({ port:0, dataDir })
  t.after(async () => {
    await bridge.close()
    await rm(dataDir, { recursive:true, force:true })
  })
  return bridge
}

async function desk(t) {
  const bridge = await testBridge(t)
  const url = 'http://127.0.0.1:' + bridge.port
  const ws = new WebSocket('ws://127.0.0.1:'+bridge.port+'/ws')
  const stream = on(ws,'message')
  await once(ws,'open')
  t.after(async () => { await stream.return(); ws.terminate(); await bridge.close() })
  const read = async () => JSON.parse((await stream.next()).value[0].toString())
  assert.equal((await read()).type,'snapshot')
  async function next() {
    let frame
    do { frame = await read() } while (frame.type === 'leases')
    return frame
  }
  return {url,next,answer:(type,id,extra) => ws.send(JSON.stringify({type,approvalId:id,...extra}))}
}

function noDecision(result) {
  assert.equal(result.exit,0)
  assert.equal(result.signal,null)
  assert.equal(result.stdout,'')
  assert.equal(result.stderr,'')
}

function assertDecision(agent,event,action,stdout) {
  const response = JSON.parse(stdout)
  const allow = action === 'approve'
  const reason = allow ? 'Approved at the Mattie desk.' : 'Aborted at the Mattie desk.'
  if (agent === 'antigravity') assert.deepEqual(response, allow ? {decision:'allow'} : {decision:'deny',reason})
  else if (event === 'PermissionRequest') {
    assert.deepEqual(response,{hookSpecificOutput:{hookEventName:event,
      decision:allow ? {behavior:'allow'} : {behavior:'deny',message:reason}}})
  } else if (agent === 'codex' && allow) assert.deepEqual(response,{continue:true})
  else {
    assert.deepEqual(response,{hookSpecificOutput:{hookEventName:event,
      permissionDecision:allow ? 'allow' : 'deny',permissionDecisionReason:reason}})
  }
  assert.doesNotMatch(stdout,/updatedInput|updatedPermissions|auto_approve|private-fixture/)
}

test('each host translates a native edit payload into a four-slot unified diff', {timeout:12000}, async t => {
  const client = await desk(t)
  const edits = [
    ['claude','MultiEdit',{file_path:'src/sample.ts',edits:[{old_string:'before',new_string:'after'}]}],
    ['codex','apply_patch',{patch:'*** Begin Patch\n*** Update File: src/sample.ts\n@@\n-before\n+after\n*** End Patch'}],
    ['antigravity','replace_file_content',{TargetFile:'src/sample.ts',TargetContent:'before',ReplacementContent:'after'}],
    ['zcode','Replace',{filePath:'src/sample.ts',oldString:'before',newString:'after'}],
  ]
  for (const [agent,tool,input] of edits) {
    const result = launch(agent,payload(agent,'PreToolUse',tool,input),{url:client.url,mode:'status'})
    const {slot} = await client.next()
    assert.equal(slot.status,'CODING')
    assert.equal(slot.provider,sample[agent])
    assert.equal(slot.diff.path,'src/sample.ts')
    assert.deepEqual(slot.diff.lines,['--- a/src/sample.ts','+++ b/src/sample.ts','@@ -1,1 +1,1 @@','-before','+after'])
    noDecision(await result)
  }
})

test('successful PostToolUse returns an editing slot to thinking and clears its diff', {timeout:6000}, async t => {
  const client = await desk(t)
  const edit = {file_path:'src/sample.ts',old_string:'before',new_string:'after'}
  const before = launch('claude',payload('claude','PreToolUse','Edit',edit),{url:client.url,mode:'status'})
  assert.ok((await client.next()).slot.diff)
  noDecision(await before)
  const after = launch('claude',payload('claude','PostToolUse','Edit',edit),{url:client.url,mode:'status'})
  const {slot} = await client.next()
  assert.equal(slot.status,'THINKING')
  assert.equal(slot.taskLabel,'Reviewing tool output')
  assert.equal(slot.diff,undefined)
  assert.equal(slot.lastLog,'Tool completed.')
  noDecision(await after)
})

test('status telemetry reserves at least 120 ms inside the 450 ms process budget', () => {
  assert.equal(hookModule.statusTimeoutMs(0),450)
  assert.equal(hookModule.statusTimeoutMs(240),210)
  assert.equal(hookModule.statusTimeoutMs(330),120)
  assert.equal(hookModule.statusTimeoutMs(330.5),0)
})

for (const [agent,name] of Object.entries(sample)) {
  test(agent+' handles verified native gate formats through a real desk connection', {timeout:20000}, async t => {
    const client = await desk(t)
    const gateEvents = agent === 'antigravity' ? ['PreToolUse'] : ['PreToolUse','PermissionRequest']
    for (const event of gateEvents) {
      for (const action of ['approve','abort']) {
        const raw = payload(agent,event,'Bash',{command:'rm -rf ./generated --token '+privateText})
        const result = launch(agent,raw,{url:client.url,
          mode:event === 'PermissionRequest' ? (action === 'approve' ? 'omit' : 'status') : 'gate',
          policy:event === 'PermissionRequest' ? 'permission-only' : 'risky'})
        const frame = await client.next()
        assert.equal(frame.slot.status,'NEEDS_APPROVAL')
        assert.equal(frame.slot.provider,name)
        assert.equal(frame.slot.id,'session-'+agent)
        assert.doesNotMatch(JSON.stringify(frame),new RegExp(privateText))
        client.answer(action,frame.slot.pendingApproval.id)
        const final = await result
        assert.equal(final.exit,0)
        assert.equal(final.stderr,'')
        assertDecision(agent,event,action,final.stdout)
        await client.next()
      }
    }
  })
}

test('policy boundaries, override, edits and terminal events use redacted desk telemetry', {timeout:20000}, async t => {
  const client = await desk(t)
  const lifecycle = [
    ['claude',payload('claude','SessionStart'),'THINKING'],
    ['claude',{...payload('claude','Notification'),notification_type:'permission_prompt',message:privateText},'THINKING'],
    ['claude',{...payload('claude','Notification'),notification_type:'idle_prompt'},'IDLE'],
    ['codex',payload('codex','UserPromptSubmit'),'THINKING'],
    ['antigravity',payload('antigravity','PreInvocation'),'THINKING'],
    ['zcode',payload('zcode','PreToolUse','Edit',{filePath:'src/app.ts',oldString:'let age = 1',newString:'let age = 2'}),'CODING'],
    ['codex',payload('codex','PreToolUse','Bash',{command:'git status'}),'TOOL_EXEC'],
    ['zcode',payload('zcode','PreToolUse','mcp__docs__search',{query:privateText}),'TOOL_EXEC'],
    ['claude',{...payload('claude','PostToolUseFailure'),error:privateText},'THINKING'],
    ['antigravity',{...payload('antigravity','PostToolUse'),error:privateText},'THINKING'],
    ['codex',{...payload('codex','PostToolUse'),tool_response:{exit_code:2,output:privateText}},'THINKING'],
    ['antigravity',payload('antigravity','PostInvocation'),'COMPLETED'],
    ['claude',payload('claude','Stop'),'COMPLETED'],
  ]
  for (const [agent,raw,status] of lifecycle) {
    const result = launch(agent,raw,{url:client.url,mode:'status'})
    const frame = await client.next()
    assert.equal(frame.slot.status,status)
    assert.doesNotMatch(JSON.stringify(frame),new RegExp(privateText))
    if (status === 'CODING') assert.ok(frame.slot.diff.lines.includes('+let age = 2'))
    noDecision(await result)
  }
  for (const [policy,command] of [['permission-only','rm -rf ./generated'],['risky','git status']]) {
    const result = launch('claude',payload('claude','PreToolUse','Bash',{command}),{url:client.url,policy})
    assert.equal((await client.next()).slot.status,'TOOL_EXEC')
    noDecision(await result)
  }
  const forced = launch('zcode',payload('zcode','PreToolUse','Grep',{}),{url:client.url,policy:'all'})
  const pending = await client.next()
  client.answer('abort',pending.slot.pendingApproval.id)
  assertDecision('zcode','PreToolUse','abort',(await forced).stdout)
  await client.next()
  const stop = launch('codex',payload('codex','PreToolUse'),{url:client.url,mode:'status',event:'Stop'})
  assert.equal((await client.next()).slot.status,'COMPLETED')
  noDecision(await stop)
})

test('offline, absent desk and expired approvals leave the native decision untouched', {timeout:12000}, async t => {
  const unused = createServer()
  unused.listen(0,'127.0.0.1')
  await once(unused,'listening')
  const url = 'http://127.0.0.1:'+unused.address().port
  await new Promise(resolve => unused.close(resolve))
  const timings = []
  for (const agent of Object.keys(sample)) {
    const result = await launch(agent,payload(agent,'PreToolUse'),{url})
    noDecision(result)
    timings.push(agent+' '+Math.round(result.ms)+' ms')
    assert.ok(result.ms < 600, agent+' offline hook took '+Math.round(result.ms)+' ms')
  }
  t.diagnostic('Offline wall time, including process launch: '+timings.join(', '))
  const bridge = await testBridge(t)
  const noDesk = await launch('claude',payload('claude','PermissionRequest'),{url:'http://127.0.0.1:'+bridge.port})
  noDecision(noDesk)
  assert.ok(noDesk.ms < 600)
  const client = await desk(t)
  noDecision(await launch('zcode',payload('zcode','PermissionRequest'),{url:client.url,mode:'omit',timeoutMs:180}))
  const pending = await client.next()
  assert.equal(pending.slot.status,'NEEDS_APPROVAL')
  assert.equal((await client.next()).slot.pendingApproval,undefined)
})

test('status exits within 600 ms on slow HTTP, malformed input, oversized or unclosed pipes', {timeout:10000}, async t => {
  const server = createServer((_req,_res) => {}) // Accept connection, never produce headers.
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => {server.closeAllConnections(); return new Promise(resolve => server.close(resolve))})
  const opts = {mode:'status',url:'http://127.0.0.1:'+server.address().port}
  let slowest = 0
  for (const [raw,keepOpen] of [[payload('claude','SessionStart'),false],[payload('claude','SessionStart'),true],['{',false],['{',true],['x'.repeat(600*1024),true]]) {
    const result = await launch('claude',raw,{...opts,keepOpen})
    noDecision(result)
    slowest = Math.max(slowest,result.ms)
    assert.ok(result.ms < 600, 'status elapsed '+Math.round(result.ms)+' ms')
  }
  t.diagnostic('Slowest status case including process launch: '+Math.round(slowest)+' ms')
})

test('risk selection and bounded diff projections protect secret paths and source lines', () => {
  for (const command of ['rm -rf build','git push origin main --force','git reset --hard HEAD','DROP TABLE t',
    'sudo node build.js','prisma migrate deploy']) assert.equal(isRiskyTool('Bash',{command}),true)
  for (const command of ['ls','git status','ls .env','grep migrations src/app.ts','rg "DROP TABLE" migrations']) {
    assert.equal(isRiskyTool('Bash',{command}),false)
  }
  for (const command of ['ls .env && rm -rf cache','ls | tee .env.production','echo x > .envrc','Set-Content .env.local data','echo "DROP TABLE items" | psql']) {
    assert.equal(isRiskyTool('Bash',{command}),true)
  }
  assert.ok(isRiskyTool('mcp__team__publish',{},'Write,mcp__team__publish'))
  assert.ok(isRiskyTool('Write',{file_path:'.env.local'}))
  for (const file_path of ['.envrc','.ssh/config','.aws/config','.docker/config.json','.kube/config','id_ed25519','.git-credentials']) {
    assert.ok(isRiskyTool('Write',{file_path}),file_path)
    assert.equal(normalizeTool('Write',{file_path,content:privateText}).diff,undefined)
  }
  const secret = normalizeTool('Write',{file_path:'.env.local',content:privateText})
  assert.equal(secret.diff,undefined)
  const patch = {command:'*** Begin Patch\n*** Update File: src/main.ts\n@@\n-old\n+new\n+const apiKey = "'+privateText+'"\n*** Update File: .env\n@@\n+'+privateText+'\n*** End Patch'}
  assert.ok(isRiskyTool('apply_patch',patch))
  const edit = normalizeTool('apply_patch',patch)
  assert.equal(edit.status,'CODING')
  assert.deepEqual(edit.diff.lines,['--- a/src/main.ts','+++ b/src/main.ts','@@ -1,1 +1,2 @@','-old','+new','+[redacted]'])
  assert.doesNotMatch(JSON.stringify(edit),new RegExp(privateText))
  const google = normalizeTool('replace_file_content',{TargetFile:'src/app.ts',TargetContent:'old',ReplacementContent:'new',StartLine:4})
  assert.ok(google.diff.lines.includes('@@ -4,1 +4,1 @@'))
  const replace = normalizeTool('Replace',{path:'src/hello.ts',old_string:'a',new_string:'b'})
  assert.equal(replace.status,'CODING')
  assert.ok(replace.diff.lines.includes('+b'))
  assert.equal(normalizeTool('str_replace_editor',{command:'view',path:'.env'}).status,'TOOL_EXEC')
  assert.equal(normalizeTool('str_replace_editor',{command:'create',path:'src/hello.ts',file_text:'hello'}).status,'CODING')
  const secondFile = '--- a/empty\n+++ b/empty\n--- a/.env\n+++ b/.env\n@@ -1,1 +1,1 @@\n-old\n+'+privateText
  assert.equal(normalizeTool('Patch',secondFile).diff,undefined)
  assert.equal(normalizeTool('Write',{file_path:'logs/debug.log',content:privateText}).diff,undefined)
  const large = normalizeTool('Write',{file_path:'a.ts',content:('x'.repeat(400)+'\n').repeat(1000)})
  assert.ok(large.diff.lines.length < 12 && large.diff.lines.every(line => line.length <= 160))
})

test('native gate includes secondary patch files and attaches adjustment guidance to the denial', { timeout:6000 }, async t => {
  const client = await desk(t)
  const raw = payload('claude', 'PreToolUse', 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: src/main.ts\n@@\n-before\n+after\n*** Update File: migrations/007_ticket.sql\n@@\n-before\n+after\n*** End Patch',
  })
  const result = launch('claude', raw, { url:client.url, policy:'all' })
  const { slot } = await client.next()
  assert.match(slot.pendingApproval.decisionCard.intentReason, /Database schema changes are disabled/)
  const guidance = 'Keep the schema unchanged and adjust the application.'
  client.answer('abort', slot.pendingApproval.id, { slotId:slot.id, guidance })
  const response = JSON.parse((await result).stdout)
  assert.equal(response.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(response.hookSpecificOutput.permissionDecisionReason, /Keep the schema unchanged/)
})
