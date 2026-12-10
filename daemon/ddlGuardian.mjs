import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from './store.mjs'
import { assertPolicyGate } from './policy.mjs'
import { createKnowledgeIndex } from './knowledge/knowledgeIndex.mjs'

const windows = process.platform==='win32'
const hour=3600000
const stages=[['h72',72],['h24',24],['h3',3]]
const key=value=>String(value??'').trim().normalize('NFKC').toLowerCase()
const slug=(value,fallback)=>key(value).replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-+|-+$/g,'').slice(0,60).replace(/-$/,'')||fallback
const active=todo=>!todo.archived && !['done','complete','completed','cancelled','aborted','succeeded'].includes(todo.status)
const hash=content=>createHash('sha256').update(content).digest('hex')

async function probe(file) {
  try { return await lstat(file) } catch (error) { if (error.code!=='ENOENT') throw error }
}

async function verifyDirectory(root,folder) {
  if (!(await lstat(folder)).isDirectory() || path.dirname(await realpath(folder)) !== root) {
    throw new Error('The assignment must be a direct workspace subfolder.')
  }
}

async function identifySpec(file) {
  const info=await probe(file)
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink() || info.size>512*1024) return { replaceable:false }
  const data=await readFile(file)
  return {replaceable:info.nlink===1,hash:hash(data),key:[info.dev,info.ino,info.size,info.mtimeMs].join(':')}
}

async function inspectSpec(root,folder) {
  await verifyDirectory(root,folder)
  return identifySpec(path.join(folder,'SPEC.md'))
}

async function writeNewSpec(root,folder,draft) {
  await verifyDirectory(root,folder)
  const temporary=path.join(folder,'.mattie-spec-'+randomUUID()+'.tmp')
  try {
    await writeAtomic(temporary,draft)
    await verifyDirectory(root,folder)
    // An atomic hard link publishes a complete file and fails if SPEC.md already exists.
    await link(temporary,path.join(folder,'SPEC.md'))
  } finally { await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error}) }
}

async function restorePrevious(folder,recoveryDir) {
  if (!recoveryDir || path.dirname(recoveryDir)!==folder || !/^\.mattie-replace-[a-zA-Z0-9]+$/.test(path.basename(recoveryDir))) return false
  await verifyDirectory(folder,recoveryDir)
  const backup=path.join(recoveryDir,'previous.md')
  const previous=await probe(backup)
  if (previous) {
    if (!previous.isFile() || await probe(path.join(folder,'SPEC.md'))) return false
    try { await link(backup,path.join(folder,'SPEC.md')) }
    catch (error) {if(error.code==='EEXIST')return false;throw error}
    await unlink(backup)
  }
  await unlink(path.join(recoveryDir,'replacement.md')).catch(error=>{if(error.code!=='ENOENT')throw error})
  await rmdir(recoveryDir)
  return true
}

async function replaceApprovedSpec({root,folder,draft,approved,markRecovery,stillAllowed}) {
  await verifyDirectory(root,folder)
  const recoveryDir=await mkdtemp(path.join(folder,'.mattie-replace-'))
  const backup=path.join(recoveryDir,'previous.md')
  const replacement=path.join(recoveryDir,'replacement.md')
  const file=path.join(folder,'SPEC.md')
  let installed=false
  try {
    await markRecovery(recoveryDir)
    await writeAtomic(replacement,draft)
    const live=await inspectSpec(root,folder)
    if (!stillAllowed() || !live?.replaceable || live.hash!==approved.hash || live.key!==approved.key) return {installed:false}
    await rename(file,backup)
    const moved=await identifySpec(backup)
    // Check the captured file and make publication fail if a concurrent editor has already created a new SPEC.
    if (!stillAllowed() || !moved?.replaceable || moved.hash!==approved.hash || moved.key!==approved.key) return {installed:false}
    try { await link(replacement,file) }
    catch(error) { if (error.code==='EEXIST') return {installed:false};throw error }
    installed=true
    return {installed:true}
  } finally {
    if (installed) await unlink(backup).catch(()=>{})
    const restored=await restorePrevious(folder,recoveryDir).catch(()=>false)
    if (restored) await markRecovery(null)
  }
}

function specDraft(todo, course, memory, references) {
  const title=String(todo.title).replace(/[\r\n]+/g,' ').trim()
  const requirements=(todo.requirements??[]).map(text=>'- '+String(text).replace(/[\r\n]+/g,' ').trim()).join('\n')
  return [
    '<!-- Mattie assignment '+todo.id+' -->',
    '# '+title,
    'Course: '+(course?.name ?? (todo.course || 'Unassigned'))+'\nDue: '+todo.dueAt,
    '## Requirements\n'+(requirements || '- Review the original assignment and confirm the deliverables.'),
    '## Preparation checklist\n- [ ] Confirm submission format and grading criteria.\n- [ ] Break the work into deliverables.\n- [ ] Run the relevant checks before submission.',
    ...(memory ? ['## Local context\n'+memory] : []),
    ...(references.length ? ['## Course references\n' + references.map(citation => '- [' + citation + ']').join('\n')] : []),
  ].join('\n\n')+'\n'
}

export function createDdlGuardian({store,memory,askGate,reportSlot,postReport,emitAlert,signal,now,sanitize,
  searchKnowledge=createKnowledgeIndex({ dataDir:store.directory }).searchKnowledge}) {
  const pending=new Map()
  let ticking
  const writeTodo=(id,update)=>store.update(state=>{
    const todo=state.todos.find(item=>item.id===id)
    if (todo) update(todo)
  })
  function current(todo) {
    signal.throwIfAborted()
    const live=store.select(state=>state.todos.find(item=>item.id===todo.id))
    return live&&active(live)&&live.dueAt===todo.dueAt&&!live.activeRunId
  }

  async function reportComplete(id,title,folder) {
    try {
      await postReport({reportId:'ddl:'+id+':complete',source:'ddl_guardian',
        title:'24h Auto-Prep Complete: '+title,body:'Drafted SPEC.md in '+folder+'.'})
      await writeTodo(id,next=>{next.ddlPrep.reported=true})
    } catch { /* A restart or interrupted delivery can retry this report without touching SPEC.md. */ }
  }

  async function prepare(todo) {
    const {id,title}=todo
    const report=(heading,body,suffix)=>postReport({reportId:'ddl:'+id+':'+suffix,title:heading,body,source:'ddl_guardian'})
    const state=store.select(({todos,settings})=>({todo:todos.find(item=>item.id===id),settings}))
    if (!state.todo || !current(todo)) return
    const previous=state.todo.ddlPrep
    if (state.todo.ddlPrepStatus==='needs_approval') {
      let recoveryHint=''
      if (previous?.folder && previous.recoveryDir) {
        const recovered=await restorePrevious(previous.folder,previous.recoveryDir).catch(()=>false)
        if (!recovered && await probe(previous.recoveryDir).catch(()=>null)) recoveryHint=' A preserved draft is in '+previous.recoveryDir+'.'
      }
      await writeTodo(id,next=>{next.ddlPrepStatus='skipped'})
      await report('24h Auto-Prep Interrupted',title+' · pending approval expired when Mattie restarted.'+recoveryHint,'restart')
      return
    }
    const setStatus=(status,folder)=>writeTodo(id,next=>{
      next.ddlPrepStatus=status
      if (status==='drafted' && active(next) && next.dueAt===todo.dueAt && !next.activeRunId) next.targetDir=folder
    })
    try {
      const docs=await memory.read()
      const input=key(todo.course)
      const course=docs.courses.find(item=>input && [item.code,item.name].some(value=>key(value)===input))
      const workspace=course?.workspaceRoot || state.settings.defaultWorkspaceRoot
      if (!workspace || !path.isAbsolute(workspace)) {
        await setStatus('skipped')
        await report('24h Auto-Prep Skipped',title+' · choose a course workspace or default workspace in System.','no-root')
        return
      }
      const root=await realpath(workspace)
      if (path.parse(root).root===root || !(await lstat(root)).isDirectory()) throw new Error('Choose an existing workspace directory.')
      const base=slug(course?.code||todo.course,'course')+'-'+slug(title,'assignment')
      const primary=path.join(root,base)
      const alternate=path.join(root,base+'-'+id.slice(0,8))
      const resumable=previous?.folder && [primary,alternate].some(folder=>windows ? folder.toLowerCase()===previous.folder.toLowerCase() : folder===previous.folder)
      let folder=resumable ? previous.folder : primary
      let existing
      if (await probe(folder)) {
        existing=await inspectSpec(root,folder)
        if (!resumable && !existing) folder=alternate
      }
      if (!resumable && folder===alternate && await probe(alternate)) throw new Error('The reserved assignment directory is already in use.')

      const courseCode=course?.code || todo.course
      const [context,matches]=await Promise.all([
        memory.buildMemoryContext({course:todo.course,topic:title,maxChars:1600}),
        courseCode ? searchKnowledge(title,{courseCode}).catch(()=>[]) : [],
      ])
      const references=[...new Set(matches.map(({citation})=>citation.replace(/[\r\n]+/g,' ')))].slice(0,4)
      const draft=sanitize(specDraft(todo,course,context,references))
      await writeTodo(id,next=>{
        next.ddlPrep={folder,expectedHash:existing&&previous?.expectedHash?previous.expectedHash:hash(draft)}
        next.ddlPrepStatus='preparing'
      })
      if (!current(todo)) { await setStatus('skipped'); return }
      try { await mkdir(folder,{mode:0o700}) }
      catch (error) {
        if (error.code!=='EEXIST') throw error
        if (!resumable && !existing && !await inspectSpec(root,folder)) {
          throw new Error('The assignment directory appeared while preparing the draft. Review it in System.')
        }
      }
      await verifyDirectory(root,folder)

      const sameDraft=spec=>Boolean(resumable && previous?.expectedHash && spec?.hash===previous.expectedHash)
      async function approveExisting(spec) {
        const action={type:'ddl_prepare',existing:true}
        try { assertPolicyGate(action) } catch (error) { if(error.code!=='NEEDS_APPROVAL') throw error }
        const sessionId='mattie-ddl:'+id
        const payload={provider:'mattie',sessionId,name:'DDL Guardian',taskLabel:title.slice(0,120)}
        await setStatus('needs_approval')
        const resolution=await askGate({...payload,command:'Overwrite existing SPEC.md',
          summary:sanitize((folder+' · '+title+(spec.replaceable?' · Replace the existing draft with a newly generated SPEC.md.':' · This file cannot be replaced safely.')).slice(0,1900))},signal)
        const decision=resolution?.decision ?? resolution
        await reportSlot({...payload,status:'COMPLETED',log:decision==='approve'?'DDL approval resolved.':'Existing SPEC.md preserved.'})
        if (decision!=='approve') { await setStatus('skipped'); return false }
        assertPolicyGate(action,{approved:true})
        const result=spec.replaceable && await replaceApprovedSpec({root,folder,draft,approved:spec,stillAllowed:()=>current(todo),
          markRecovery:recoveryDir=>writeTodo(id,next=>{next.ddlPrep.recoveryDir=recoveryDir})})
        if (!result?.installed) {
          await setStatus('skipped')
          const recoveryDir=store.select(state=>state.todos.find(item=>item.id===id)?.ddlPrep?.recoveryDir)
          await report('24h Auto-Prep Skipped',title+' · the existing SPEC.md changed or could not be safely replaced.'+
            (recoveryDir?' The captured file was preserved in '+recoveryDir+'.':''),'changed')
          return false
        }
        return true
      }

      existing=await inspectSpec(root,folder)
      if (existing) {
        if (!sameDraft(existing) && !await approveExisting(existing)) return
      } else {
        assertPolicyGate('ddl_prepare')
        try { await writeNewSpec(root,folder,draft) }
        catch (error) {
          if (error.code!=='EEXIST') throw error
          const arrived=await inspectSpec(root,folder)
          if (!arrived || !await approveExisting(arrived)) return
        }
      }
      await setStatus('drafted',folder)
      await reportComplete(id,title,folder)
    } catch (error) {
      if (signal.aborted) return
      await setStatus('failed')
      await report('24h Auto-Prep Failed',title+' · '+sanitize(error.code==='NEEDS_APPROVAL'?'Orange Key approval is required.':error.message),'failure')
    }
  }

  async function scan() {
    const instant=now()
    const time=new Date(instant).toISOString()
    const upcoming=store.select(state=>state.todos.filter(todo=>active(todo)&&Number.isFinite(Date.parse(todo.dueAt))&&Date.parse(todo.dueAt)>instant))
    for (const todo of upcoming) {
      if (signal.aborted) break
      const remaining=Date.parse(todo.dueAt)-instant
      const due=stages.filter(([,threshold])=>remaining<=threshold*hour)
      const fresh=due.filter(([stage])=>!todo.ddlAlertsSent?.[stage])
      if (fresh.length) {
        await writeTodo(todo.id,next=>{
          next.ddlAlertsSent={...next.ddlAlertsSent,...Object.fromEntries(fresh.map(([stage])=>[stage,time]))}
          if (fresh.some(([stage])=>stage==='h3')) next.ddlUrgent=true
          if (fresh.some(([stage])=>stage==='h24') && !next.ddlPrepStatus) next.ddlPrepStatus='preparing'
        })
        for (const [stage] of fresh) {
          if (stage!=='h72') await emitAlert({todoId:todo.id,title:todo.title,stage,urgent:stage==='h3',dueAt:todo.dueAt})
        }
      }
      for (const [stage,threshold] of due) if (!todo.ddlReportsSent?.[stage]) {
        try {
          await postReport({reportId:'ddl:'+todo.id+':'+stage,source:'ddl_guardian',
            title:(stage==='h3'?'Urgent · ':stage==='h24'?'Due within 24h · ':'Due within 72h · ')+todo.title,
            body:stage==='h24'?'Mattie is checking the assignment workspace. Due '+todo.dueAt:'Due within '+threshold+' hours · '+todo.dueAt})
          await writeTodo(todo.id,next=>{(next.ddlReportsSent??={})[stage]=time})
        } catch { /* Stable report IDs allow delivery to resume at the next tick. */ }
      }
      if (todo.ddlPrepStatus==='drafted' && todo.ddlPrep?.folder && !todo.ddlPrep.reported) {
        await reportComplete(todo.id,todo.title,todo.ddlPrep.folder)
      }
      if (remaining>24*hour || todo.activeRunId || pending.has(todo.id) ||
          todo.ddlPrepStatus && !['preparing','needs_approval'].includes(todo.ddlPrepStatus)) continue
      const prep=prepare(todo).finally(()=>pending.delete(todo.id))
      pending.set(todo.id,prep)
    }
  }
  function tick() {
    if (!ticking) ticking=scan().finally(()=>{ticking=undefined})
    return ticking.then(()=>Promise.all([...pending.values()]))
  }
  return {tick,async settle(){await ticking?.catch(()=>{});await Promise.allSettled([...pending.values()])}}
}
