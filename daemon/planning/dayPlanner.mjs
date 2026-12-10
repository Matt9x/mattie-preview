import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { defaultDataDir } from '../secrets.mjs'
import { assertPolicyGate } from '../policy.mjs'
import { planningError, readPlanningJson, serialPlanningWork, writePlanningJson } from './persistence.mjs'
import { addDays, commitmentsFor, dayMs, localClock, localDate, minuteMs, parseIcsEvents, profileWindow, validDate, wallTime } from './timetable.mjs'

export { parseIcsEvents }

const iso = instant => new Date(instant).toISOString()
const completedTodo = new Set(['done','complete','completed','succeeded'])
const closedTodo = new Set([...completedTodo, 'cancelled', 'aborted'])
const blockTypes = ['deep_work','study','review']
const blockStatuses = ['planned','in_progress','completed','skipped']
const priorities = { high:14, medium:6, low:0 }
const minBlock = 15
const breakMinutes = 5

function active(todo) {
  return todo && typeof todo.id === 'string' && typeof todo.title === 'string' && !todo.archived && !closedTodo.has(todo.status)
}

function courseFor(todo, courses) {
  const course = String(todo.courseCode ?? todo.course ?? '').trim()
  const query = (course + ' ' + todo.title).normalize('NFKC').toLowerCase()
  return courses.find(item => [item.code,item.name,...(item.keywords ?? [])].some(term => {
    const key = term?.normalize('NFKC').toLowerCase()
    return key && query.includes(key)
  }))?.code || course || undefined
}

function kind(todo) {
  if (/\b(?:review|revise|proofread|recap|retrospective)\b|复习|复盘|审阅/i.test(todo.title)) return 'review'
  if (/\b(?:study|read|lecture|watch|notes|flashcards)\b|阅读|预习|笔记|讲义/i.test(todo.title)) return 'study'
  return 'deep_work'
}

function candidateTodos(todos, memory, focusHistory, reference) {
  return todos.filter(active).map(todo => {
    const minutes = Number(todo.estimateMinutes)
    const courseCode = courseFor(todo, memory.courses ?? [])
    const deadline = Date.parse(todo.dueAt)
    const daysLeft = Number.isFinite(deadline) ? (deadline - reference) / dayMs : Infinity
    const urgency = Math.max(0, Math.min(45, (5 - daysLeft)*8))
    const recentFocus = focusHistory.filter(record => courseCode && record.courseCode === courseCode &&
      Date.parse(record.endedAt) > reference-7*dayMs && Date.parse(record.endedAt) <= reference)
      .reduce((sum,record) => sum + (Number(record.durationMin)||0),0)
    const type = kind(todo)
    const duration = Number.isFinite(minutes) ? Math.max(minBlock,Math.min(90,Math.round(minutes)))
      : type === 'deep_work' ? 45 : type === 'study' ? 30 : 25
    const priority = daysLeft <= 2 || todo.priority === 'high' ? 'high' : todo.priority === 'low' ? 'low' : 'medium'
    return { id:todo.id,title:todo.title,courseCode,priority,type,duration,deadline,
      score:(priorities[todo.priority] ?? priorities.medium) + urgency + (courseCode ? 2 : 0) - Math.min(6,recentFocus/90) }
  }).sort((a,b) => b.score-a.score || a.id.localeCompare(b.id))
}

function timeBlock(id, type, title, from, to, details = {}) {
  return { id,type,title,startAt:iso(from),endAt:iso(to),status:'planned',...details }
}

function freeWindows(start, end, fixed) {
  const windows = []
  let cursor = start
  for (const event of fixed) {
    if (event.from >= end) break
    if (event.from > cursor) windows.push([cursor,event.from])
    cursor = Math.max(cursor,event.to)
  }
  if (cursor < end) windows.push([cursor,end])
  return windows
}

export async function generateDailyPlan({ date, timetable = [], todos = [], memory = {}, focusHistory = [], planner, notBefore }) {
  if (!validDate(date)) throw planningError('Use a plan date in YYYY-MM-DD format.')
  const window = profileWindow(memory.profile)
  const workStart = wallTime(date,window.start,window.timeZone), workEnd = wallTime(date,window.end,window.timeZone)
  const firstSlot = Number.isFinite(notBefore) ? Math.max(workStart,Math.ceil(notBefore/(5*minuteMs))*5*minuteMs) : workStart
  const fixed = commitmentsFor(date,timetable,window.timeZone)
  const blocks = fixed.map(event => timeBlock('fixed-'+event.id,'fixed',event.title,event.from,event.to))
  const candidates = candidateTodos(todos,memory,focusHistory,firstSlot).slice(0,80)
  if (candidates.length && planner) {
    try {
      const suggested = await planner(candidates.slice(0,20).map(({id,title,courseCode,priority,type,duration}) =>
        ({id,title,courseCode,priority,type,minutes:duration})))
      const advice = new Map(Array.isArray(suggested) ? suggested.filter(row => row && typeof row.id === 'string').map(row => [row.id,row]) : [])
      for (const candidate of candidates) {
        const row = advice.get(candidate.id)
        if (blockTypes.includes(row?.type)) candidate.type = row.type
        if (Number.isInteger(row?.minutes) && row.minutes >= minBlock && row.minutes <= 90) candidate.duration = row.minutes
      }
    } catch { /* The validated schedule can always be assembled from existing Todos. */ }
  }

  for (const [start, end] of freeWindows(firstSlot,workEnd,fixed)) {
    let cursor = start
    while (candidates.length && end-cursor >= minBlock*minuteMs) {
      const afternoon = localClock(cursor,window.timeZone) >= '12:00'
      const focusTime = window.deepWorkAfternoon === afternoon
      const energyBonus = row => (row.type === 'deep_work') === focusTime ? 8 : 0
      const ranked = [...candidates].sort((a,b) => b.score + energyBonus(b) - a.score - energyBonus(a))
      const full = ranked.find(row => row.duration*minuteMs <= end-cursor && (row.id === ranked[0].id || row.score+10 >= ranked[0].score))
      const next = full ?? ranked[0]
      const minutes = Math.min(next.duration,Math.floor((end-cursor)/minuteMs))
      const blockEnd = cursor + minutes*minuteMs
      blocks.push(timeBlock('work-'+date+'-'+next.id,next.type,next.title,cursor,blockEnd,
        {todoId:next.id,courseCode:next.courseCode,priority:next.priority}))
      candidates.splice(candidates.indexOf(next),1)
      cursor = blockEnd
      if (candidates.length && end-cursor >= (breakMinutes+minBlock)*minuteMs) {
        const intervalEnd = cursor+breakMinutes*minuteMs
        blocks.push(timeBlock('break-'+cursor,'break','Break',cursor,intervalEnd))
        cursor = intervalEnd
      }
    }
  }

  blocks.sort((a,b) => Date.parse(a.startAt)-Date.parse(b.startAt) || a.id.localeCompare(b.id))
  return { date, status:'draft', timeZone:window.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, blocks }
}

function recalculate(plan) {
  if (plan.status === 'draft') return
  const tasks = plan.blocks.filter(block => blockTypes.includes(block.type))
  if (tasks.length && tasks.every(block => ['completed','skipped'].includes(block.status))) plan.status = 'completed'
  else if (tasks.some(block => block.status !== 'planned')) plan.status = 'in_progress'
  else plan.status = 'confirmed'
}

export function dailyPlanReport(plan) {
  return plan.blocks.length ? plan.blocks.map(block =>
    localClock(Date.parse(block.startAt),plan.timeZone)+'–'+localClock(Date.parse(block.endAt),plan.timeZone)+' · '+block.title).join('\n')
    : 'No commitments or active Todos in the working window.'
}

export async function createDayPlanner({
  dataDir = defaultDataDir(), now = Date.now, memoryStore, workbench, focusStore, planner,
  containsSecret = () => false, sanitize = value => value,
}) {
  await mkdir(dataDir,{recursive:true,mode:0o700})
  const file = path.join(dataDir,'daily-plans.json')
  let plans = await readPlanningJson(file, {}, value => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every(plan => plan && validDate(plan.date) && Array.isArray(plan.blocks)))
  const queue = serialPlanningWork()
  const readProfile = () => memoryStore.readProfile().catch(() => '')
  const today = async () => localDate(now(),profileWindow(await readProfile()).timeZone)
  async function save(plan) {
    const next = { ...plans, [plan.date]:plan }
    await writePlanningJson(file,next)
    plans = next
    return structuredClone(plan)
  }

  return {
    settle:queue.settle,
    async getToday() { return structuredClone(plans[await today()] ?? null) },
    generateToday({ existingOk = false, signal } = {}) {
      return queue.run(async () => {
        assertPolicyGate('planner')
        const memory = await memoryStore.read()
        const instant = now()
        const date = localDate(instant,profileWindow(memory.profile).timeZone)
        const previous = plans[date]
        if (previous && existingOk) return structuredClone(previous)
        if (previous && previous.status !== 'draft') throw planningError('Today already has a confirmed plan.',409)
        const { todos } = workbench()
        const plan = await generateDailyPlan({date,timetable:memory.timetable,todos,memory,
          focusHistory:focusStore.getHistory(),planner:planner && (candidates => planner(candidates,signal)),notBefore:instant})
        signal?.throwIfAborted()
        return save({ ...plan,generatedAt:iso(instant) })
      })
    },
    patchTodayBlock(id, patch) {
      return queue.run(async () => {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw planningError('Provide a plan update.')
        const plan = structuredClone(plans[await today()])
        if (!plan) throw planningError('Generate today’s plan first.',404)
        if (id === 'plan') {
          if (patch.status !== 'confirmed' || Object.keys(patch).length !== 1) throw planningError('Confirm the draft using status confirmed.')
          if (plan.status === 'draft') {
            plan.status = 'confirmed'
            plan.confirmedAt = iso(now())
            recalculate(plan)
          }
          return save(plan)
        }
        const block = plan.blocks.find(row => row.id === id)
        if (!block) throw planningError('Time block not found.',404)
        if (!blockTypes.includes(block.type)) throw planningError('Use the timetable to edit fixed commitments.')
        if (Object.keys(patch).some(key => !['startAt','endAt','status'].includes(key))) throw planningError('Unsupported time block field.')
        if (patch.status !== undefined && !blockStatuses.includes(patch.status)) throw planningError('Invalid time block status.')
        const start = Date.parse(patch.startAt ?? block.startAt), end = Date.parse(patch.endAt ?? block.endAt)
        const window = profileWindow(await readProfile())
        if (!(start < end) || start < wallTime(plan.date,window.start,window.timeZone) ||
          end > wallTime(plan.date,window.end,window.timeZone) || plan.blocks.some(row =>
            row.id !== id && Date.parse(row.startAt) < end && Date.parse(row.endAt) > start)) {
          throw planningError('Choose a non-overlapping time within the working window.')
        }
        Object.assign(block,{startAt:iso(start),endAt:iso(end),status:patch.status ?? block.status})
        plan.blocks.sort((a,b) => Date.parse(a.startAt)-Date.parse(b.startAt) || a.id.localeCompare(b.id))
        recalculate(plan)
        return save(plan)
      })
    },
    async importIcs(text) {
      if (typeof text === 'string' && containsSecret(text)) throw planningError('Keep credentials in the Secrets Vault.')
      const events = parseIcsEvents(text).map(event => ({...event,title:sanitize(event.title)}))
      if (!events.length) throw planningError('The calendar contains no supported events.')
      return { imported:events.length,timetable:await memoryStore.mergeTimetable(events) }
    },
    async findLinkedBlock(id) {
      const date = await today()
      return structuredClone(plans[date]?.blocks.find(block => block.id === id) ?? null)
    },
    checkNudges({ quiet = () => false, onNudge = () => {} } = {}) {
      return queue.run(async () => {
        const instant = now()
        const date = await today()
        const focus = focusStore.getState()
        const history = focusStore.getHistory()
        for (const day of [date,addDays(date,-1)]) {
          const current = plans[day]
          if (!current || current.status === 'completed') continue
          const plan = structuredClone(current)
          for (const block of plan.blocks) {
            if (!blockTypes.includes(block.type) || ['completed','skipped'].includes(block.status)) continue
            if (history.some(record => record.completed && record.linkedBlockId === block.id)) block.status = 'completed'
            else if (focus.linkedBlockId === block.id && focus.phase !== 'idle') block.status = 'in_progress'
          }
          recalculate(plan)
          if (JSON.stringify(current) !== JSON.stringify(plan)) await save(plan)
        }
        const plan = structuredClone(plans[date])
        if (!plan || !['confirmed','in_progress'].includes(plan.status) || focus.phase !== 'idle' || await quiet(instant)) return null
        const { runs, todos } = workbench()
        const block = plan.blocks.find(row => row.status === 'planned' && row.priority === 'high' && !row.nudgedAt &&
          instant >= Date.parse(row.startAt) + 10*minuteMs && instant < Date.parse(row.endAt) &&
          !todos.some(todo => todo.id === row.todoId && !active(todo)) &&
          !runs.some(run => run.todoId === row.todoId && (['running','waiting_approval'].includes(run.status) ||
            Date.parse(run.startedAt) >= Date.parse(row.startAt))) &&
          !history.some(record => record.linkedBlockId === row.id ||
            record.linkedTodoId === row.todoId && Date.parse(record.endedAt) >= Date.parse(row.startAt) ||
            Date.parse(record.startedAt) >= Date.parse(row.startAt) && Date.parse(record.startedAt) < Date.parse(row.endAt)))
        if (!block) return null
        block.nudgedAt = iso(instant)
        await save(plan)
        const label = {deep_work:'Deep Work',study:'Study',review:'Review'}[block.type]
        const text = 'Your '+localClock(Date.parse(block.startAt),plan.timeZone)+' '+label+' block for '+block.title+' is waiting. Start Focus?'
        const alert = {kind:'time_block_nudge',stage:'time_block_nudge',title:block.title,text,message:text,
          urgent:false,todoId:block.todoId,blockId:block.id}
        await onNudge(alert)
        return alert
      })
    },
  }
}
