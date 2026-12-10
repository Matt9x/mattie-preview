import { mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { connect, createServer } from 'node:net'
import { builtInWorkflows } from './template.mjs'
import { upgradeLegacyWorkflow } from './workflowValidator.mjs'

export const defaultSettings = {
  plannerMode: 'heuristic', apiBaseUrl: 'https://api.openai.com/v1', apiModel: '',
  cliProvider: 'claude', defaultAgents: { spec: 'claude', scaffold: 'codex', repair: 'codex' },
  notificationFilters: { apps: [], keywords: ['assignment', 'coursework', 'deadline', 'due', '作业', '实验', '截止'] },
  defaultWorkspaceRoot: '', instaboxCommand: '', instaboxAutoSnapshot: false, instaboxMode: 'real',
  voice: {}, environment: {},
}

export async function writeAtomic(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  const handle = await open(tmp, 'wx', 0o600)
  try {
    try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
    await rename(tmp, file)
  } finally { await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e }) }
}

export async function writerLock(directory, namespace = 'workbench') {
  const windows=process.platform==='win32'
  const key=createHash('sha256').update(windows?directory.toLowerCase():directory)
    .update(namespace==='workbench'?'':':' + namespace).digest('hex').slice(0,32)
  const address=windows?'\\\\.\\pipe\\mattie-'+namespace+'-'+key:path.join(tmpdir(),'mattie-'+process.getuid()+'-'+key+'.sock')
  const lock=createServer(connection=>connection.destroy())
  const listen=()=>new Promise((resolve,reject)=>{
    lock.once('error',reject);lock.listen(address,()=>{lock.off('error',reject);resolve()})
  })
  try { await listen() } catch(e) {
    if(windows||e.code!=='EADDRINUSE')throw e
    // A Unix socket pathname can survive a crash. Serialize stale-socket
    // recovery itself before testing for an existing owner and unlinking.
    const guard=await open(address+'.recover','wx',0o600)
    try {
      const stale=await new Promise(resolve=>{
        const probe=connect(address)
        probe.once('connect',()=>{probe.destroy();resolve(false)})
        probe.once('error',err=>resolve(err.code==='ECONNREFUSED'||err.code==='ENOENT'))
      })
      if(!stale)throw e
      await unlink(address).catch(err=>{if(err.code!=='ENOENT')throw err})
      await listen()
    } finally {await guard.close();await unlink(address+'.recover')}
  }
  lock.unref()
  return lock
}

export async function openStore(directory = process.env.MATTIE_DATA_DIR || path.join(homedir(), '.mattie'), {redactValue = value=>value} = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  directory = await realpath(directory)
  const file = path.join(directory, 'workbench.json')
  // An OS-owned listener excludes other writers and releases automatically on exit.
  const lock=await writerLock(directory)
  try {
    let state
    try { state = JSON.parse(await readFile(file,'utf8')) }
    catch (e) {
      if (e.code !== 'ENOENT') throw new Error('Cannot read workbench.json. The original file was preserved.', { cause:e })
      state = { inbox:[], todos:[], workflows:[], runs:[], settings:structuredClone(defaultSettings) }
    }
    if (!['inbox','todos','workflows','runs'].every(k=>Array.isArray(state[k])) || !state.settings) throw new Error('Invalid workbench file')
    state.workflows = state.workflows.map(workflow => ({revision:0,...upgradeLegacyWorkflow(workflow)}))
    for (const workflow of builtInWorkflows) {
      if (!state.workflows.some(graph=>graph.id===workflow.id)) state.workflows.push({revision:0,...structuredClone(workflow)})
    }
    state.settings={...structuredClone(defaultSettings),...state.settings}
    for (const run of state.runs) {
      if (!run.workflowSnapshot) {
        const original=state.workflows.find(graph=>graph.id===run.workflowId)
        if(original) run.workflowSnapshot=structuredClone(original)
      }
    }
    // A restarted daemon cannot own the previous child process or approval request.
    for (const run of state.runs) if (['running','waiting_approval'].includes(run.status)) {
      run.status='failed'; run.finishedAt=new Date().toISOString()
      const todo=state.todos.find(t=>t.id===run.todoId && t.activeRunId===run.id)
      if (todo) Object.assign(todo,{status:'failed',activeRunId:null,updatedAt:run.finishedAt})
      ;(run.nodeLogs[run.currentNodeId] ??= []).push('Daemon restarted; interrupted run was not resumed.')
    }
    state=redactValue(state)
    await writeAtomic(file,JSON.stringify(state))
    const tokenPath=path.join(directory,'ingest-token')
    let token=process.env.MATTIE_INGEST_TOKEN, generatedToken=false
    if (!token) {
      try { token=(await readFile(tokenPath,'utf8')).trim() }
      catch (e) { if(e.code!=='ENOENT')throw e }
      if (!token) { token=randomBytes(32).toString('base64url'); await writeAtomic(tokenPath,token+'\n'); generatedToken=true }
    }
    let tail=Promise.resolve(), closing=false
    const listeners=new Set()
    return {directory,token,generatedToken,read:()=>structuredClone(state), select:fn=>structuredClone(fn(state)),
      subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
      update(fn){
        if(closing)return Promise.reject(new Error('Workbench store closed'))
        const result=tail.then(async()=>{
          const draft=structuredClone(state)
          const value=fn(draft)
          if(value instanceof Promise)throw new Error('Store mutations must be synchronous')
          const next=redactValue(draft)
          await writeAtomic(file,JSON.stringify(next))
          state=next
          for(const fn of listeners)fn()
          return structuredClone(value)
        })
        tail=result.catch(()=>{})
        return result
      },
      async close(){closing=true;await tail;listeners.clear();await new Promise(r=>lock.close(r))},
    }
  } catch(e){lock.close();throw e}
}
