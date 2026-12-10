import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { defaultDataDir } from '../secrets.mjs'
import { assertPolicyGate } from '../policy.mjs'
import { planningError, readPlanningJson, serialPlanningWork, writePlanningJson } from './persistence.mjs'
import { dayMs, localDate, profileWindow } from './timetable.mjs'

const done = new Set(['done','complete','completed','succeeded'])
const inactive = new Set([...done,'aborted','cancelled'])
const asLine = (value, max = 250) => String(value ?? '').replace(/[\x00-\x1f\x7f]+/g,' ').trim().slice(0,max)
const markdownText = value => value.replace(/[<>&]/g,match => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[match]))
  .replace(/[\\`*_[\]]/g,'\\$&')

export function validateReviewDir(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
    throw planningError('Choose an absolute review directory.')
  }
  const folder = value.trim()
  if (folder && (!path.isAbsolute(folder) || path.parse(folder).root === path.normalize(folder))) {
    throw planningError('Choose an absolute review directory below the drive root.')
  }
  return folder ? path.normalize(folder) : ''
}

function isoWeek(date) {
  const thursday = new Date(date)
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7))
  const year = thursday.getUTCFullYear()
  const week = Math.ceil(((Number(thursday)-Date.UTC(year,0,1))/dayMs+1)/7)
  return year + '-W' + String(week).padStart(2,'0')
}

function list(contents, fallback) {
  return (contents.length ? contents : [fallback]).map(content => '- '+markdownText(content)).join('\n')
}

function reportText({week,startAt,endAt,todos,runs,history,highlights,decisions,id}) {
  const start = Date.parse(startAt), end = Date.parse(endAt)
  const inWeek = value => Date.parse(value) >= start && Date.parse(value) <= end
  const finished = todos.filter(todo => done.has(todo.status) && inWeek(todo.completedAt ?? todo.updatedAt))
  const slipped = todos.filter(todo => !todo.archived && !inactive.has(todo.status) && Date.parse(todo.dueAt) <= end)
    .sort((a,b) => Date.parse(a.dueAt)-Date.parse(b.dueAt))
  const finishedRuns = runs.filter(run => inWeek(run.finishedAt))
  const focus = history.filter(record => inWeek(record.endedAt) && Number.isFinite(record.durationMin))
  const byCourse = new Map()
  for (const record of focus) {
    const key = asLine(record.courseCode ?? record.project ?? 'Unassigned',100)
    byCourse.set(key,(byCourse.get(key) ?? 0) + Math.max(0,record.durationMin))
  }
  const minutes = [...byCourse.values()].reduce((sum,value) => sum+value,0)
  const focusGroups = [...byCourse].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]))
  const proposals = [
    slipped.length ? 'Reserve the first available work block next week for '+asLine(slipped[0].title)+', then recheck its deadline.'
      : 'In the next weekly review, check unfinished Todos against their due dates before confirming Monday’s plan.',
    focusGroups[0] && focusGroups[0][0] !== 'Unassigned'
      ? 'Reserve a recurring focus block for '+focusGroups[0][0]+' when planning the coming week.'
      : 'Link focus rounds to their Todo or course so the next weekly review can attribute study time.',
  ]
  const failed = finishedRuns.find(run => ['failed','aborted'].includes(run.status))
  if (failed) proposals.push('Record the blocker and next check before retrying '+asLine(failed.title ?? failed.workflowId)+'.')

  const dateRange = startAt.slice(0,10)+' to '+endAt.slice(0,10)
  const markdown = [
    '# Weekly Review · '+week, dateRange,
    '## Summary metrics',
    list([finished.length+' completed Todo(s)',slipped.length+' slipped or overdue Todo(s)',finishedRuns.length+' finished workflow run(s)',
      Math.round(minutes)+' min focused · '+focus.filter(record=>record.completed).length+' completed round(s)'],'No activity recorded.'),
    '## Completed deliverables',list(finished.slice(0,30).map(todo => asLine(todo.title)),'No completed Todos this week.'),
    '## Slipped items & carry-over plan',list(slipped.slice(0,30).map(todo =>
      asLine(todo.title)+' · due '+todo.dueAt.slice(0,10)+' · '+(todo.priority==='high'?'reserve the next available deep work block':'reschedule and confirm the deadline')),
    'No overdue active Todos.'),
    '## Focus breakdown',list(focusGroups.map(([name,duration])=>name+' · '+Math.round(duration)+' min'),'No focus time recorded.'),
    '## Workflow runs',list(finishedRuns.slice(0,20).map(run => asLine(run.title ?? run.workflowId)+' · '+asLine(run.status)),'No finished workflow runs.'),
    '## Comms highlights',list(highlights.slice(0,10).map(item => [asLine(item.roomName,80),asLine(item.content)].filter(Boolean).join(' · ')),
    'No Comms highlights in the review period.'),
    '## Recent decisions',list(decisions.split(/\r?\n/).filter(line =>
      line.trim() && !/^\s*(?:#|<!--)/.test(line)).slice(-8).map(line => asLine(line.trim().replace(/^[-*]\s+/,''))),'No decisions recorded.'),
    '## Proposed Memory Updates',list(proposals,'No proposals.'),
  ].join('\n\n')+'\n'
  return {markdown,proposals:proposals.map((content,index) => ({id:id+'-'+(index+1),section:'decisions',content,status:'pending'})),
    digest: ['Weekly Review · '+week, finished.length+' completed · '+slipped.length+' carried over',
      finishedRuns.length+' workflow runs finished', Math.round(minutes)+' min focused',
      proposals.length+' memory proposals awaiting review'].join('\n')}
}

async function writeNewReview(directory, week, markdown) {
  assertPolicyGate('weekly_review')
  await mkdir(directory,{recursive:true,mode:0o700})
  if (!(await lstat(directory)).isDirectory()) throw planningError('The review directory must be a regular directory.')
  const staged = path.join(directory,'.mattie-'+randomUUID()+'.tmp')
  const handle = await open(staged,'wx',0o600)
  try {
    try { await handle.writeFile(markdown); await handle.sync() } finally { await handle.close() }
    for (let version = 1; version <= 1000; version++) {
      const file = path.join(directory,week+(version === 1 ? '' : '-v'+version)+'.md')
      try {
        // The completed file becomes visible in one operation, with no replacement path.
        await link(staged,file)
        return file
      } catch (error) {
        if (error.code === 'EEXIST') continue
        if (['ENOSYS','ENOTSUP','EOPNOTSUPP','EPERM','EXDEV'].includes(error.code)) {
          throw planningError('Choose a review directory on a writable filesystem that supports hard links.',409)
        }
        throw error
      }
    }
    throw planningError('The review directory already has 1,000 versions of this report.',409)
  } finally {
    await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

export async function createWeeklyReview({
  dataDir = defaultDataDir(), reviewDir = '', memoryStore, workbench, focusStore, now = Date.now,
  getCommsHighlights = async () => [], sanitize = value => value, onReview,
}) {
  await mkdir(dataDir,{recursive:true,mode:0o700})
  const file = path.join(dataDir,'weekly-reviews.json')
  let reviews = await readPlanningJson(file,[],value => Array.isArray(value) && value.every(row =>
    row && typeof row.id === 'string' && Array.isArray(row.proposals)))
  const queue = serialPlanningWork()
  const directory = () => validateReviewDir(typeof reviewDir === 'function' ? reviewDir() : reviewDir) || path.join(dataDir,'reviews')
  async function save(next) { await writePlanningJson(file,next); reviews = next }

  return {
    settle:queue.settle,
    list:() => ({ reviews:structuredClone(reviews).reverse(),reviewDir:directory() }),
    run({ scheduled = false } = {}) {
      return queue.run(async () => {
        const instant = now()
        const profile = await memoryStore.readProfile().catch(() => '')
        const date = localDate(instant,profileWindow(profile).timeZone)
        const week = isoWeek(date)
        const prior = scheduled && reviews.find(row => row.week === week && row.scheduled)
        if (prior) return structuredClone(prior)
        const id = randomUUID()
        const endAt = new Date(instant).toISOString(), startAt = new Date(instant-7*dayMs).toISOString()
        const {todos,runs} = workbench()
        const [highlights,decisions] = await Promise.all([
          getCommsHighlights({startAt,endAt}),memoryStore.readDecisions(),
        ])
        const {markdown,proposals,digest} = reportText({week,startAt,endAt,id,todos,runs,history:focusStore.getHistory(),
          highlights:Array.isArray(highlights)?highlights:[],decisions})
        const safeMarkdown = sanitize(markdown)
        const filePath = await writeNewReview(directory(),week,safeMarkdown)
        const review = { id,week,startAt,endAt,createdAt:endAt,filePath,markdown:safeMarkdown,scheduled,
          proposals:proposals.map(proposal => ({...proposal,content:sanitize(proposal.content)})) }
        await save([...reviews,review])
        if (onReview) void Promise.resolve().then(() => onReview(sanitize(digest))).catch(() => {})
        return structuredClone(review)
      })
    },
    resolveProposal(id, action) {
      return queue.run(async () => {
        if (!['accept','dismiss'].includes(action)) throw planningError('Choose accept or dismiss for the proposal.')
        const next = structuredClone(reviews)
        const proposal = next.flatMap(review => review.proposals).find(row => row.id === id)
        if (!proposal) throw planningError('Memory proposal not found.',404)
        const status = action === 'accept' ? 'accepted' : 'dismissed'
        if (proposal.status === status) return proposal
        if (proposal.status !== 'pending') throw planningError('This memory proposal has already been resolved.',409)
        if (action === 'accept') await memoryStore.appendDecision(id,proposal.content)
        proposal.status = status
        proposal.resolvedAt = new Date(now()).toISOString()
        await save(next)
        return proposal
      })
    },
  }
}
