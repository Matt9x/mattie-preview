import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Duplex } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { openStore } from '../store.mjs'
import { dailyBriefingWorkflow } from '../template.mjs'
import { createEngine } from '../workflowEngine.mjs'
import { changeWorkflow } from '../workflowCrud.mjs'
import { validateWorkflowGraph, workflowNodeTier } from '../workflowValidator.mjs'
import { createDailyOps } from './index.mjs'
import { emailDigest, emailSend } from './emailClient.mjs'
import { createFileArchiver } from './fileArchiver.mjs'

async function localDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(),'mattie-ops-'))
  t.after(() => rm(directory,{recursive:true,force:true}))
  return directory
}

test('archive previews without writes, moves around collisions, and restores the recorded batch',async t => {
  const directory = await localDirectory(t)
  const sourceDir = path.join(directory,'drop'), workspaceRoot = path.join(directory,'course')
  const destination = path.join(workspaceRoot,'Archive')
  await Promise.all([mkdir(sourceDir),mkdir(destination,{recursive:true})])
  const original = path.join(sourceDir,'file.pdf'), occupied = path.join(destination,'file.pdf')
  await Promise.all([writeFile(original,'new'),writeFile(occupied,'preserved'),writeFile(path.join(sourceDir,'ignore.txt'),'untouched')])
  const ops = createDailyOps({directory,getMemory:async () => ({rules:'archive: pdf => LAB1',courses:[{code:'LAB1',name:'Lab',keywords:[],workspaceRoot}]})})
  const to = path.join(destination,'file (2).pdf')
  const preview = await ops.fileArchive({sourceDir,dryRun:true})
  assert.deepEqual(preview.moves,[{from:original,to}])
  assert.deepEqual(await ops.readArchiveJournal(),[])
  assert.equal(await readFile(original,'utf8'),'new')
  await assert.rejects(readFile(to),{code:'ENOENT'})

  const moved = await ops.fileArchive({sourceDir})
  assert.deepEqual(moved.moves,preview.moves)
  await assert.rejects(readFile(original),{code:'ENOENT'})
  assert.equal(await readFile(to,'utf8'),'new')
  assert.equal(await readFile(occupied,'utf8'),'preserved')
  assert.equal(await readFile(path.join(sourceDir,'ignore.txt'),'utf8'),'untouched')
  const [batch] = await ops.readArchiveJournal()
  assert.equal(batch.batchId,moved.batchId)
  assert.deepEqual(batch.moves.map(({from,to}) => ({from,to})),preview.moves)
  await assert.rejects(ops.undoArchive({expectedBatchId:'older-id'}),{status:409})
  assert.equal(await readFile(to,'utf8'),'new')

  await writeFile(original,'intervening edit')
  await assert.rejects(ops.undoArchive({expectedBatchId:batch.batchId}),{status:409})
  assert.equal(await readFile(original,'utf8'),'intervening edit')
  await rm(original)
  assert.deepEqual(await ops.undoArchive({expectedBatchId:batch.batchId}),{batchId:batch.batchId,moves:[{from:to,to:original}]})
  assert.equal(await readFile(original,'utf8'),'new')
  await assert.rejects(readFile(to),{code:'ENOENT'})
  assert.ok((await ops.readArchiveJournal())[0].undoneAt)
})

test('archive falls back to a verified exclusive copy when the filesystem rejects hard links across volumes',async t => {
  const directory = await localDirectory(t)
  const sourceDir = path.join(directory,'drop'), workspaceRoot = path.join(directory,'course')
  await Promise.all([mkdir(sourceDir),mkdir(workspaceRoot)])
  const from = path.join(sourceDir,'LAB1-study.txt')
  const document = Buffer.from('Coursework evidence with non-ASCII bytes: 提交')
  await writeFile(from,document)
  let links = 0
  const archiver = createFileArchiver({directory,getMemory:async () => ({courses:[{code:'LAB1',name:'Lab',workspaceRoot}]}),
    linkFile:async () => {links++; throw Object.assign(new Error('Cross-device link'),{code:'EXDEV'})}})
  const batch = await archiver.archive({sourceDir})
  const [{to}] = batch.moves
  assert.equal(links,1)
  assert.deepEqual(await readFile(to),document)
  await assert.rejects(readFile(from),{code:'ENOENT'})
  await archiver.undo({expectedBatchId:batch.batchId})
  assert.equal(links,2)
  assert.deepEqual(await readFile(from),document)
  await assert.rejects(readFile(to),{code:'ENOENT'})
})

test('web patrol seeds a SHA-256 baseline, ignores boilerplate, and reports newly observed content',async t => {
  const directory = await localDirectory(t)
  let html = '<nav>Yesterday</nav><main><h1>Lab</h1><p>Version one</p></main><script>first()</script>'
  const ops = createDailyOps({directory,fetcher:async url => {
    assert.equal(url,'https://example.test/lab')
    return new Response(html)
  }})
  const config = {urls:['https://example.test/lab']}
  const baseline = await ops.webPatrol(config)
  assert.equal(baseline.changed,false)
  assert.equal(baseline.results[0].status,'baseline')
  const cache = JSON.parse(await readFile(path.join(directory,'patrol-cache.json'),'utf8'))
  assert.match(Object.values(cache)[0].hash,/^[a-f\d]{64}$/)
  html = html.replace('Yesterday','Today').replace('first()','second()')
  assert.equal((await ops.webPatrol(config)).results[0].status,'unchanged')
  html = html.replace('Version one','Version two')
  const changed = await ops.webPatrol(config)
  assert.equal(changed.changed,true)
  assert.deepEqual(changed.results[0].added,['Version two'])
  assert.match(changed.summary,/Version two/)
  assert.equal((await ops.webPatrol(config)).summary,'')
})

test('daily Ops workflow reads with mocks, deduplicates work, and sends only after a matching desk approval',async t => {
  const directory = await localDirectory(t)
  const store = await openStore(directory)
  const ingested = new Map(), reports = [], gates = []
  let decide
  const ops = createDailyOps({directory,getSecret:async () => assert.fail('Mock connectors must not read secrets'),
    ingestTodo:async item => {
      assert.match(item.fingerprint,/^[a-f\d]{64}$/)
      if (ingested.has(item.fingerprint)) return {duplicate:true}
      ingested.set(item.fingerprint,item)
      return {duplicate:false}
    }})
  const engine = createEngine({store,ops,postReport:async report => reports.push(report),askGate:details => {
    gates.push(details)
    return new Promise(resolve => {decide = resolve})
  }})
  t.after(async () => {await engine.close(); await store.close()})
  const graph = {
    id:'ops-fixture',name:'Ops fixture',
    nodes:[
      ['trigger','trigger',{}], ['gh','github_sync',{mode:'mock'}], ['mail','email_digest',{mode:'mock',createTodos:true}],
      ['send','email_send',{mode:'mock',to:'student@example.test',subject:'Lab update',body:'Please review the lab notes.'}],
    ].map(([id,type,config],x) => ({id,type,config,label:id,position:{x,y:0}})),
    edges:[['trigger','gh'],['gh','mail'],['mail','send']].map(([source,target]) => ({id:source+'-'+target,source,target})),
  }
  assert.equal(validateWorkflowGraph(dailyBriefingWorkflow).valid,true)
  assert.equal(validateWorkflowGraph(graph).valid,true)
  assert.equal(workflowNodeTier('email_send'),'TIER_1_ORANGE_KEY_GATE')
  assert.equal(workflowNodeTier('github_sync'),'TIER_0_SILENT_AUTO')
  const unsafe = structuredClone(graph)
  unsafe.nodes.at(-1).config.subject += '\r\nInjected header'
  assert.ok(validateWorkflowGraph(unsafe).errors.some(error => error.code === 'invalid_email_subject'))
  const shell = structuredClone(graph)
  Object.assign(shell.nodes.at(-1),{type:'agent_run',config:{provider:'bash',executionTarget:'instabox',role:'run',promptTemplate:'printf test'}})
  assert.equal(validateWorkflowGraph(shell).valid,true)
  shell.nodes.at(-1).config.executionTarget='local'
  assert.ok(validateWorkflowGraph(shell).errors.some(error => error.code === 'invalid_provider'))
  await store.update(draft => draft.workflows.push(graph))
  async function untilGate(previousCount) {
    for (let attempt=0; attempt<100 && gates.length===previousCount; attempt++) await wait(10)
    assert.equal(gates.length,previousCount+1)
    const waiting = store.read().runs.at(-1)
    assert.equal(waiting.status,'waiting_approval')
    assert.equal(waiting.opsResults.send,undefined)
    assert.match(gates.at(-1).summary,/To: student@example\.test\nSubject: Lab update\n\nPlease review the lab notes\./)
  }
  const declined = engine.runScheduled(graph.id)
  await untilGate(0)
  decide('abort')
  assert.equal((await declined).status,'aborted')
  assert.equal(ingested.size,3)
  const approved = engine.runScheduled(graph.id)
  await untilGate(1)
  decide('approve')
  const run = await approved
  assert.equal(run.status,'completed')
  assert.equal(run.opsResults.gh.created,0)
  assert.equal(run.opsResults.mail.created,0)
  assert.equal(run.opsResults.send.mock,true)
  assert.equal(reports.length,4)

  await assert.rejects(changeWorkflow(store,'DELETE','/api/workflows/'+dailyBriefingWorkflow.id),{status:409})
  assert.equal((await changeWorkflow(store,'POST','/api/workflows/'+dailyBriefingWorkflow.id+'/reset')).id,dailyBriefingWorkflow.id)
})

function scriptedSocket(greeting, respond) {
  const socket = new Duplex({read(){},write(chunk,_encoding,callback){
    const reply = respond(chunk.toString())
    if (reply) this.push(reply)
    callback()
  }})
  socket.push(greeting)
  return socket
}

test('IMAP uses read-only selection and bounded PEEK without setting seen flags',async () => {
  const commands = []
  const headers = 'From: course@example.test\r\nSubject: =?UTF-8?B?TGFiIGRlYWRsaW5l?=\r\nDate: Wed, 17 Jun 2026 08:00:00 +0000\r\n\r\n'
  const snippet = 'A short course update.'
  const connectTls = () => scriptedSocket('* OK ready\r\n',line => {
    commands.push(line)
    const [tag,command,operation] = line.split(' ')
    const ok = tag + ' OK finished\r\n'
    if (command === 'UID' && operation === 'SEARCH') return '* SEARCH 17\r\n'+ok
    if (command === 'UID' && operation === 'FETCH') {
      return '* 2 FETCH (UID 17 BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {'+Buffer.byteLength(headers)+'}\r\n'+headers+
        ' BODY[TEXT]<0> {'+Buffer.byteLength(snippet)+'}\r\n'+snippet+')\r\n'+ok
    }
    return ok
  })
  const secrets = {imapHost:'imap.example.test',imapUser:'student@example.test',imapPass:'mail-fixture'}
  const result = await emailDigest({}, {connectTls,getSecret:async key => secrets[key]})
  assert.equal(result.items[0].subject,'Lab deadline')
  assert.equal(result.items[0].snippet,snippet)
  assert.ok(commands.some(line => line.includes(' EXAMINE INBOX')))
  assert.ok(commands.some(line => line.includes('SEARCH UNSEEN SINCE')))
  assert.ok(commands.some(line => line.includes('BODY.PEEK[TEXT]<0.800>')))
  assert.ok(commands.every(line => !line.includes(' STORE ')))
})

test('SMTP opens no socket on rejection or cancellation and transmits through the approved transport',async () => {
  const email = {to:'recipient@example.test',subject:'Lab coursework',body:'Please review the notes.'}
  const secrets = {smtpHost:'smtp.example.test',smtpUser:'student@example.test',smtpPass:'mail-fixture'}
  const commands = []
  let approved = false, connections = 0
  const connectTls = () => {
    assert.equal(approved,true)
    connections++
    return scriptedSocket('220 ready\r\n',line => {
      commands.push(line)
      if (line.startsWith('AUTH ')) return '235 authenticated\r\n'
      if (line === 'DATA\r\n') return '354 payload\r\n'
      return '250 accepted\r\n'
    })
  }
  const context = {connectTls,getSecret:async key => secrets[key]}
  await assert.rejects(emailSend(email,{...context,askApproval:async () => 'abort'}),{code:'NEEDS_APPROVAL'})
  assert.equal(connections,0)
  const controller = new AbortController()
  await assert.rejects(emailSend(email,{...context,signal:controller.signal,askApproval:async () => {
    controller.abort()
    return 'approve'
  }}),{name:'AbortError'})
  assert.equal(connections,0)
  const result = await emailSend(email,{...context,askApproval:async ({summary}) => {
    assert.match(summary,/recipient@example\.test/)
    approved = true
    return 'approve'
  }})
  assert.equal(connections,1)
  assert.equal(result.sent,true)
  assert.ok(commands.includes('RCPT TO:<recipient@example.test>\r\n'))
  assert.ok(commands.some(line => line.includes(Buffer.from(email.body).toString('base64'))))
})
