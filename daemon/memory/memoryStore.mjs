import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile } from 'node:fs/promises'
import path from 'node:path'
import { defaultDataDir } from '../secrets.mjs'
import { writeAtomic } from '../store.mjs'
import { serialPlanningWork } from '../planning/persistence.mjs'
import { validateTimetable } from '../planning/timetable.mjs'

const docFiles = { profile:'profile.md', courses:'courses.json', rules:'rules.md', decisions:'decisions.md', timetable:'timetable.json' }
const structured = { courses:validateCourses, timetable:validateTimetable }
const starters = {
  profile:'# Profile\n\n## Working style\n<!-- Working window: 08:00–20:00. Use Deep work: afternoon to prefer later slots. -->\n\n## Timezone and quiet hours\n<!-- Example: Timezone: Asia/Shanghai -->\n\n## Briefing format\n- Lead with action items and deadlines.\n',
  courses:'[]\n',
  rules:'# Rules\n\n## Important email senders\n\n## GitHub repositories\n\n## Downloads archiving\n<!-- Example: archive: pdf => CS101 -->\n',
  decisions:'# Decisions\n\n<!-- Add dated decisions here. Mattie includes recent entries in memory context. -->\n',
  timetable:'[]\n',
}
const limit = 48_000
const courseFields = ['code','name','lmsSource','workspaceRoot','defaultWorkflowId','defaultTarget','keywords']
const invalid = message => Object.assign(new Error(message),{status:400})

export function validateCourses(value) {
  if (!Array.isArray(value) || value.length > 200) throw invalid('Courses must be an array of at most 200 entries.')
  const codes = new Set()
  return value.map((course,i)=>{
    if (!course || typeof course !== 'object' || Array.isArray(course) || Object.keys(course).length !== courseFields.length ||
        courseFields.some(key=>!Object.hasOwn(course,key))) throw invalid('Invalid schema for course '+(i+1)+'.')
    for (const key of courseFields.slice(0,-1)) {
      const text=course[key]
      if (typeof text !== 'string' || !text.trim() || text.length > (key==='workspaceRoot'?4096:256) || /[\x00-\x1f\x7f]/.test(text)) {
        throw invalid('Invalid '+key+' for course '+(i+1)+'.')
      }
    }
    if (!path.isAbsolute(course.workspaceRoot) || path.parse(course.workspaceRoot).root === path.normalize(course.workspaceRoot) ||
        !['local','instabox'].includes(course.defaultTarget)) throw invalid('Choose an absolute project workspace and a valid target for course '+(i+1)+'.')
    if (!Array.isArray(course.keywords) || course.keywords.length > 40 ||
        course.keywords.some(word=>typeof word !== 'string' || !word.trim() || word.length > 120 || /[\x00-\x1f\x7f]/.test(word))) {
      throw invalid('Invalid keywords for course '+(i+1)+'.')
    }
    const code=course.code.trim().normalize('NFKC').toLowerCase()
    if (codes.has(code)) throw invalid('Course codes must be unique.')
    codes.add(code)
    return Object.fromEntries(courseFields.map(key=>[key,key==='keywords'?[...new Set(course[key].map(x=>x.trim()))]:course[key].trim()]))
  })
}

export async function createMemoryStore(directory = defaultDataDir(), { containsSecret = () => false, redact = value=>value } = {}) {
  const folder = path.join(path.resolve(directory),'memory')
  const queue = serialPlanningWork()
  await mkdir(folder,{recursive:true,mode:0o700})
  if (!(await lstat(folder)).isDirectory()) throw new Error('Memory must be a regular directory.')
  await Promise.all(Object.entries(docFiles).map(async([name,file])=>{
    try {
      const handle=await open(path.join(folder,file),'wx',0o600)
      try { await handle.writeFile(starters[name]) } finally { await handle.close() }
    } catch (error) { if (error.code !== 'EEXIST') throw error }
  }))

  async function readRaw(name) {
    const file=path.join(folder,docFiles[name])
    const stat=await lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw invalid('Invalid memory file '+docFiles[name]+'.')
    return readFile(file,'utf8')
  }

  async function readDoc(name) {
    const text = await readRaw(name)
    if (!Object.hasOwn(structured,name)) return redact(text)
    try { return structured[name](JSON.parse(text)).map(redact) }
    catch { throw invalid('Invalid '+docFiles[name]+'. Review it on disk or replace it in the Memory editor.') }
  }

  async function read() {
    return Object.fromEntries(await Promise.all(Object.keys(docFiles).map(async name=>[name,await readDoc(name)])))
  }

  async function writeDoc(name, content) {
    if (!Object.hasOwn(docFiles,name)) throw Object.assign(new Error('Unknown memory document.'),{status:404})
    let value=content
    const isStructured = Object.hasOwn(structured,name)
    if (isStructured) {
      if (typeof content==='string') {
        try { value=JSON.parse(content) } catch { throw invalid(docFiles[name]+' must be valid JSON.') }
      }
      value=structured[name](value)
    } else if (typeof content!=='string' || content.includes('\0')) throw invalid('Expected Markdown text.')
    const text=isStructured?JSON.stringify(value,null,2)+'\n':value
    if (Buffer.byteLength(text)>limit) throw invalid('Memory documents are limited to 48 KB.')
    if (containsSecret(text)) throw invalid('Store credentials in the Secrets Vault.')
    if (!(await lstat(folder)).isDirectory()) throw invalid('Memory must be a regular directory.')
    await writeAtomic(path.join(folder,docFiles[name]),text)
    return {doc:name,content:value}
  }

  function appendDecision(id, content) {
    return queue.run(async () => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || typeof content !== 'string' ||
        !content.trim() || /[\r\n\x00]/.test(content) || containsSecret(content)) throw invalid('Invalid memory proposal.')
      const previous=await readRaw('decisions')
      const marker='<!-- accepted-memory-proposal:'+id+' -->'
      if (previous.includes(marker)) return
      const suffix='\n\n'+marker+'\n- '+content+'\n'
      if (Buffer.byteLength(previous+suffix)>limit) throw invalid('Memory documents are limited to 48 KB.')
      const file=path.join(folder,docFiles.decisions)
      const handle=await open(file,constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0))
      try { await handle.writeFile(suffix); await handle.sync() } finally { await handle.close() }
    })
  }

  function mergeTimetable(events) {
    return queue.run(async () => {
      const combined=new Map(validateTimetable(JSON.parse(await readRaw('timetable'))).map(event=>[event.id,event]))
      for (const event of events) combined.set(event.id,event)
      return (await writeDoc('timetable',[...combined.values()])).content
    })
  }

  async function buildMemoryContext({course='',topic='',maxChars=3500}={}) {
    const budget=Number.isFinite(maxChars)?Math.max(0,Math.min(12000,Math.floor(maxChars))):3500
    if (!budget) return ''
    const [profile,courses,rules,decisions]=await Promise.all(['profile','courses','rules','decisions'].map(name=>readDoc(name).catch(()=>name==='courses'?[]:'')))
    const query=[course,topic].map(x=>String(x).normalize('NFKC').toLowerCase()).filter(Boolean)
    const relevant=courses.filter(item=>[item.code,item.name,...item.keywords].some(value=>{
      const token=value.normalize('NFKC').toLowerCase()
      return query.some(x=>x===token || x.includes(token))
    }))
    const sections = [
      ['Courses',relevant.map(({code,name,lmsSource,defaultWorkflowId,defaultTarget,keywords})=>
        [code,name,lmsSource,defaultWorkflowId,defaultTarget,keywords.join(', ')].filter(Boolean).join(' · ')).join('\n'),0.28],
      ['Profile',profile.trim(),0.31],
      ['Rules',rules.trim(),0.24],
      ['Recent decisions',decisions.trim(),0.17],
    ].filter(([,body])=>body)
    let remaining=budget
    return sections.flatMap(([heading,body,portion],index)=>{
      const prefix=heading+'\n'
      const sectionBudget=index===sections.length-1?remaining:Math.min(remaining,Math.floor(budget*portion))
      if (sectionBudget<=prefix.length+2) return []
      const available=sectionBudget-prefix.length-2
      let excerpt=heading==='Recent decisions'?body.slice(-available):body.slice(0,available)
      if (heading==='Recent decisions' && body.length>available && excerpt.includes('\n')) excerpt=excerpt.slice(excerpt.indexOf('\n')+1)
      const result=prefix+excerpt
      remaining-=result.length+2
      return [result]
    }).join('\n\n').slice(0,budget)
  }

  return {read,write:(name,content)=>queue.run(()=>writeDoc(name,content)),buildMemoryContext,readProfile:()=>readDoc('profile'),
    readDecisions:()=>readDoc('decisions'),appendDecision,mergeTimetable}
}

export async function buildMemoryContext(options) {
  return (await createMemoryStore()).buildMemoryContext(options)
}
