import { watch } from 'node:fs'
import { mkdir, readFile, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createDdlGuardian } from './ddlGuardian.mjs'
import { assertPolicyGate } from './policy.mjs'
import { writeAtomic } from './store.mjs'
import { dailyPlanReport } from './planning/dayPlanner.mjs'

const minute=60000
const limits=[[0,59],[0,23],[1,31],[1,12],[0,7]]
const nameOf=['minute','hour','day','month','weekday']
const invalid=message=>Object.assign(new Error(message),{status:400})
const object=value=>value && typeof value==='object' && !Array.isArray(value)
const disabledJobs = [
  {id:'morning-briefing',name:'Morning briefing',cron:'0 8 * * *',workflowId:'daily-briefing-pipeline'},
  {id:'web-patrol-cycle',name:'Web patrol',cron:'0 */2 * * *',jobType:'web_patrol'},
  {id:'downloads-tidy',name:'Downloads tidy',jobType:'file_archive'},
  {id:'weekly-review',name:'Weekly review',cron:'0 21 * * 0',jobType:'weekly_review'},
]
const jobTypes = ['file_archive','web_patrol','daily_briefing','weekly_review']
const editable = ['id','name','workflowId','jobType','enabled','cron','intervalMinutes','watchDir','config','targetDir']
const safeId=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/

export function parseCron(expression) {
  if (typeof expression!=='string' || expression.length>180) throw invalid('Use a five-field cron expression.')
  const fields=expression.trim().split(/\s+/)
  if (fields.length!==5) throw invalid('Use a five-field cron expression.')
  return fields.map((field,index)=>{
    const [min,max]=limits[index], values=new Set()
    for (const part of field.split(',')) {
      const match=/^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part)
      if (!match) throw invalid('Invalid cron '+nameOf[index]+'.')
      const step=Number(match[2]??1)
      const range=match[1].split('-').map(Number)
      const first=match[1]==='*'?min:range[0]
      const last=match[1]==='*'?max:range[1]??(match[2]?max:first)
      if (first<min || last>max || first>last || step<1 || step>max-min+1) throw invalid('Invalid cron '+nameOf[index]+'.')
      for(let value=first;value<=last;value+=step) values.add(index===4&&value===7?0:value)
    }
    return {values,unrestricted:field.startsWith('*')}
  })
}

function dateMatches(cron,date) {
  const byDay=cron[2].values.has(date.getDate())
  const byWeekday=cron[4].values.has(date.getDay())
  return cron[3].values.has(date.getMonth()+1) && (cron[2].unrestricted || cron[4].unrestricted ? byDay&&byWeekday : byDay||byWeekday)
}
export function cronMatches(expression,date) {
  const cron=typeof expression==='string'?parseCron(expression):expression
  return dateMatches(cron,date) && cron[1].values.has(date.getHours()) && cron[0].values.has(date.getMinutes())
}

function nextTime(row,now) {
  if (!row.enabled) return null
  if (row.intervalMinutes) return new Date(now+row.intervalMinutes*minute).toISOString()
  if (!row.cron) return null
  const cron=parseCron(row.cron)
  const hours=[...cron[1].values].sort((a,b)=>a-b)
  const minutes=[...cron[0].values].sort((a,b)=>a-b)
  const day=new Date(now)
  day.setHours(12,0,0,0)
  for(let days=0;days<366*5;days++,day.setDate(day.getDate()+1)) {
    if (!dateMatches(cron,day)) continue
    for (const hour of hours) for (const minute of minutes) {
      const date=new Date(day)
      date.setHours(hour,minute,0,0)
      if (+date>now && date.getHours()===hour && date.getMinutes()===minute) return date.toISOString()
    }
  }
  return null
}

function scheduleInput(input, prior, workflows, containsSecret) {
  if (!object(input) || Object.keys(input).some(key=>!editable.includes(key) || prior&&key==='id')) throw invalid('Invalid schedule fields.')
  if (containsSecret(JSON.stringify(input))) throw invalid('Store credentials in the Secrets Vault.')
  const row={...(prior??{id:randomUUID(),enabled:false}),...input}
  if (!safeId.test(row.id) || typeof row.id!=='string' || typeof row.name!=='string' || !row.name.trim() ||
      row.name.length>120 || typeof row.enabled!=='boolean') throw invalid('A valid schedule ID, name and enabled value are required.')
  const clean={id:row.id,name:row.name.trim(),enabled:row.enabled}
  if (Boolean(row.workflowId)===Boolean(row.jobType)) throw invalid('Choose a workflow or a built-in job.')
  if (row.workflowId) {
    if (typeof row.workflowId!=='string' || !workflows.includes(row.workflowId)) throw invalid('Workflow not found.')
    clean.workflowId=row.workflowId
  } else {
    if (!jobTypes.includes(row.jobType)) throw invalid('Unknown built-in job.')
    clean.jobType=row.jobType
  }
  if(row.cron) {
    parseCron(row.cron)
    clean.cron=row.cron.trim().replace(/\s+/g,' ')
  }
  if (row.intervalMinutes != null && row.intervalMinutes!=='') {
    if (!Number.isFinite(row.intervalMinutes) || row.intervalMinutes<0.1 || row.intervalMinutes>43200 || clean.cron) {
      throw invalid('Choose one timer: cron or an interval from 0.1 to 43,200 minutes.')
    }
    clean.intervalMinutes=row.intervalMinutes
  }
  for (const field of ['watchDir','targetDir']) if (row[field]) {
    const value=row[field]
    if (typeof value!=='string'||value.length>4096||!path.isAbsolute(value)||path.parse(value).root===path.normalize(value)||/[\x00-\x1f]/.test(value)) {
      throw invalid('Choose an absolute project folder for '+field+'.')
    }
    clean[field]=path.normalize(value)
  }
  if (row.config != null) {
    if (!object(row.config) || JSON.stringify(row.config).length>32000) throw invalid('Schedule config must be a JSON object up to 32 KB.')
    clean.config=structuredClone(row.config)
  }
  return {...clean,lastRunAt:prior?.lastRunAt??null,lastStatus:prior?.lastStatus??null,nextRunAt:prior?.nextRunAt??null}
}

async function directoryState(watchDir) {
  const root=await realpath(watchDir)
  const entries=(await readdir(root,{withFileTypes:true})).filter(item=>item.isFile()).slice(0,2000)
  return new Map((await Promise.all(entries.map(async entry=>{
    const info=await stat(path.join(root,entry.name)).catch(()=>null)
    return [entry.name,info?info.mtimeMs+':'+info.size:null]
  }))).filter(([,value])=>value!==null))
}

export async function openScheduler({directory,store,memory,ops,engine,askGate,reportSlot,postReport,
  emitAlert=()=>{},now=Date.now,ddlCheckIntervalMs=60000,heartbeatMs=5000,watchPollMs=5000,watchDebounceMs=700,
  onActivity=()=>{},containsSecret=()=>false,sanitize=value=>value,summarizePatrol=async result=>result.summary||'A monitored page changed.',
  searchKnowledge, dayPlanner, focusStore, weeklyReview, tickPlanning, focusTickMs=1000, planningTickMs=5000}) {
  if ([ddlCheckIntervalMs,heartbeatMs,watchPollMs,watchDebounceMs,focusTickMs,planningTickMs].some(ms=>!Number.isInteger(ms)||ms<1||ms>2147483647)) {
    throw invalid('Scheduler timer intervals must be positive milliseconds.')
  }
  const file=path.join(directory,'schedules.json')
  await mkdir(directory,{recursive:true,mode:0o700})
  let rows
  try { rows=JSON.parse(await readFile(file,'utf8')) }
  catch(error) { if(error.code!=='ENOENT')throw new Error('Cannot read schedules.json. The original file was preserved.',{cause:error}) }
  rows??=disabledJobs.map(row=>({...row,enabled:false}))
  if (!Array.isArray(rows)||rows.some(row=>!row||typeof row.id!=='string')||new Set(rows.map(row=>row.id)).size!==rows.length) {
    throw new Error('Invalid schedules.json. The original file was preserved.')
  }
  if (!rows.some(row=>row.id==='weekly-review')) rows.push({...disabledJobs.find(row=>row.id==='weekly-review'),enabled:false})
  rows=rows.map(row=>({...row,lastRunAt:row.lastRunAt??null,lastStatus:row.lastStatus==='running'?'interrupted':row.lastStatus??null,
    nextRunAt:row.enabled?(row.nextRunAt??nextTime(row,now())):null}))
  await writeAtomic(file,JSON.stringify(rows,null,2)+'\n')

  const controller=new AbortController(), {signal}=controller
  const jobs=new Map(), watchers=new Map()
  const guardian=createDdlGuardian({store,memory,askGate,reportSlot,postReport,emitAlert,signal,now,sanitize,searchKnowledge})
  let tail=Promise.resolve(), closed=false
  const transact=change=>{
    const result=tail.then(async()=>{
      const next=structuredClone(rows), value=change(next)
      await writeAtomic(file,JSON.stringify(next,null,2)+'\n')
      rows=next
      return structuredClone(value)
    })
    tail=result.catch(()=>{})
    return result
  }

  function get(id,list=rows) {
    const row=list.find(item=>item.id===id)
    if (!row) throw Object.assign(new Error('Schedule not found.'),{status:404})
    return row
  }

  async function execute(row) {
    const config=row.config??{}
    if (row.workflowId || row.jobType==='daily_briefing') {
      assertPolicyGate('workflow_schedule')
      if (dayPlanner && (row.id==='morning-briefing' || row.jobType==='daily_briefing')) {
        try {
          const plan=await dayPlanner.generateToday({existingOk:true,signal})
          await postReport({source:'daily_plan',title:'Today’s Plan · '+plan.date,reportId:'daily-plan:'+plan.date,body:dailyPlanReport(plan)})
        } catch (error) {
          if (signal.aborted) throw error
          await postReport({source:'scheduler',title:'Daily plan · failed',body:sanitize(error.message)})
        }
      }
      const run=await engine.runScheduled(row.workflowId??'daily-briefing-pipeline',{config,targetDir:row.targetDir,title:row.name,signal})
      return run.status
    }
    assertPolicyGate(row.jobType)
    if (row.jobType==='weekly_review') {
      if (!weeklyReview) return 'unconfigured'
      await weeklyReview.run({scheduled:true})
      return 'completed'
    }
    if (row.jobType==='web_patrol') {
      const result=await ops.webPatrol(config,{signal})
      if (result.changed) await postReport({source:'web_patrol',title:row.name,body:await summarizePatrol(result,signal)})
      if (result.status==='error') return 'failed'
      if (result.status==='unconfigured') return 'unconfigured'
    } else {
      const result=await ops.fileArchive({...config,sourceDir:config.sourceDir||row.watchDir},{signal})
      if (result.moves.length) await postReport({source:'file_archive',title:row.name,
        body:(result.dryRun?'Archive preview · ':'Archived ')+result.moves.length+' file(s).\n'+result.moves.slice(0,20).map(move=>move.from+' → '+move.to).join('\n')})
    }
    return 'completed'
  }

  function run(id) {
    if (closed) throw Object.assign(new Error('Scheduler closed.'),{status:503})
    if (jobs.has(id)) throw Object.assign(new Error('Schedule is already running.'),{status:409})
    get(id)
    const started=transact(list=>{
      const row=get(id,list)
      const instant=now()
      row.lastRunAt=new Date(instant).toISOString()
      row.lastStatus='running'
      row.nextRunAt=nextTime(row,instant)
      return row
    })
    const work=started.then(async row=>{
      let status='failed'
      try { status=await execute(row) }
      catch(error) {
        if (signal.aborted) status='interrupted'
        else await postReport({source:'scheduler',title:row.name+' · failed',body:sanitize(error.message)})
      } finally { await transact(list=>{const item=list.find(entry=>entry.id===id);if(item)item.lastStatus=status}) }
    }).finally(()=>{jobs.delete(id);onActivity()})
    jobs.set(id,work)
    onActivity()
    void work.catch(()=>{})
    return started
  }

  function stopWatch(entry) {
    entry.watcher?.close()
    clearTimeout(entry.debounce)
    clearInterval(entry.poll)
  }

  function syncWatch() {
    for (const [id,entry] of watchers) {
      const row=rows.find(item=>item.id===id)
      if (!row?.enabled||row.watchDir!==entry.directory) {stopWatch(entry);watchers.delete(id)}
    }
    for (const row of rows) {
      if (!row.enabled||!row.watchDir||watchers.has(row.id)) continue
      const entry={directory:row.watchDir}
      watchers.set(row.id,entry)
      async function inspect() {
        if (closed||watchers.get(row.id)!==entry||entry.busy) return
        entry.busy=true
        try {
          const current=await directoryState(entry.directory)
          const changed=entry.last&&[...current].some(([file,value])=>entry.last.get(file)!==value)
          if (closed||watchers.get(row.id)!==entry||jobs.has(row.id)) return
          entry.last=current
          if (changed) await run(row.id)
        } catch { /* A missing folder is checked again on the next poll. */ }
        finally {entry.busy=false}
      }
      const debounce=()=>{
        clearTimeout(entry.debounce)
        entry.debounce=setTimeout(()=>void inspect(),watchDebounceMs).unref()
      }
      try {
        entry.watcher=watch(entry.directory,{persistent:false},debounce)
        entry.watcher.on('error',()=>entry.watcher.close())
      } catch { /* Polling also covers platforms and volumes without fs.watch. */ }
      entry.poll=setInterval(debounce,watchPollMs).unref()
      void inspect()
    }
  }
  syncWatch()
  const heartbeat=setInterval(()=>{
    for (const row of rows) if (row.enabled && row.nextRunAt && Date.parse(row.nextRunAt)<=now() && !jobs.has(row.id)) void run(row.id).catch(()=>{})
  },heartbeatMs).unref()
  const ddlTimer=setInterval(()=>void guardian.tick().catch(()=>{}),ddlCheckIntervalMs).unref()
  const focusTimer=focusStore && setInterval(()=>void focusStore.tick().catch(()=>{}),focusTickMs).unref()
  let planningTick
  const planningTimer=tickPlanning && setInterval(()=>{
    if (planningTick) return
    planningTick=tickPlanning().catch(()=>{}).finally(()=>{planningTick=undefined})
  },planningTickMs).unref()

  async function route(method,p,body) {
    if (method==='GET'&&p==='/api/schedules') {
      const progress=store.select(state=>state.todos.filter(todo=>!todo.archived).map(todo=>todo.ddlAlertsSent))
      return {schedules:structuredClone(rows),guardian:Object.fromEntries(['h72','h24','h3'].map(stage=>[stage,progress.filter(alerts=>alerts?.[stage]).length]))}
    }
    if (method==='POST'&&p==='/api/schedules') {
      const row=scheduleInput(body,null,store.select(state=>state.workflows.map(graph=>graph.id)),containsSecret)
      const result=await transact(list=>{
        if (list.some(item=>item.id===row.id)) throw Object.assign(new Error('Schedule already exists.'),{status:409})
        row.nextRunAt=nextTime(row,now())
        list.push(row)
        return row
      })
      syncWatch()
      return result
    }
    const match=/^\/api\/schedules\/([a-zA-Z0-9_.-]+)(\/run-now)?$/.exec(p)
    if (!match) throw Object.assign(new Error('Unknown schedule route.'),{status:404})
    const [,id,runNow]=match
    if (runNow&&method==='POST') return run(id)
    if (!runNow&&['PATCH','DELETE'].includes(method)) {
      const result=await transact(list=>{
        const row=get(id,list)
        if (jobs.has(id)) throw Object.assign(new Error('Schedule is already running.'),{status:409})
        const offset=list.indexOf(row)
        if (method==='DELETE') { list.splice(offset,1);return {id,deleted:true} }
        const next=scheduleInput(body,row,store.select(state=>state.workflows.map(graph=>graph.id)),containsSecret)
        if (['enabled','intervalMinutes','cron'].some(key=>row[key]!==next[key])) next.nextRunAt=nextTime(next,now())
        list[offset]=next
        return next
      })
      syncWatch()
      return result
    }
    throw Object.assign(new Error('Unknown schedule route.'),{status:404})
  }

  return {route,tickDdl:guardian.tick,isActive:()=>jobs.size>0,
    archiveDefaults:()=>structuredClone(rows.find(row=>row.jobType==='file_archive')),
    async close(){
      if (closed) return
      closed=true
      controller.abort()
      clearInterval(heartbeat)
      clearInterval(ddlTimer)
      clearInterval(focusTimer)
      clearInterval(planningTimer)
      for (const entry of watchers.values()) stopWatch(entry)
      watchers.clear()
      await Promise.allSettled([guardian.settle(),focusStore?.settle(),planningTick,...jobs.values()])
      await tail
    },
  }
}
