import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createMemoryStore } from '../memory/memoryStore.mjs'

async function setup(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'mattie-planning-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  return { dataDir, memoryStore: await createMemoryStore(dataDir) }
}

const calendar = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:systems-lecture', 'SUMMARY:Systems',
  'DTSTART;TZID=Asia/Shanghai:20261130T093000', 'DTEND;TZID=Asia/Shanghai:20261130T110000',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE', 'EXDATE;TZID=Asia/Shanghai:20261207T093000',
  'END:VEVENT', 'END:VCALENDAR'].join('\r\n')

test('weekly ICS classes keep their local time and exception date, and block Deep Work on both sides', async () => {
  const { parseIcsEvents, generateDailyPlan } = await import('./dayPlanner.mjs')
  const timetable = parseIcsEvents(calendar)
  assert.equal(timetable.length, 1)
  const memory = {profile: 'Timezone: Asia/Shanghai\nWorking window: 08:00–13:00'}
  const todos = Array.from({length:4}, (_, index) => ({
    id: 'task-' + index, title: 'Implement Lab ' + index, course: 'CS101', priority: 'high',
    dueAt: '2026-12-03T10:00:00+08:00', status: 'pending_approval',
  }))
  const date = '2026-12-02'
  const plan = await generateDailyPlan({date,timetable,todos,memory})
  const lecture = plan.blocks.find(block => block.type === 'fixed')
  assert.equal(lecture.startAt, '2026-12-02T01:30:00.000Z')
  assert.equal(lecture.endAt, '2026-12-02T03:00:00.000Z')
  const work = plan.blocks.filter(block => block.type === 'deep_work')
  assert.ok(work.some(block => block.endAt <= lecture.startAt))
  assert.ok(work.some(block => block.startAt >= lecture.endAt))
  assert.ok(plan.blocks.some(block => block.type === 'break'))
  assert.ok(work.every(block => block.endAt <= lecture.startAt || block.startAt >= lecture.endAt))
  assert.ok(!(await generateDailyPlan({date:'2026-12-07',timetable,todos,memory})).blocks.some(block => block.type === 'fixed'))
})

test('focus counts active work across pause and restart and records a completed round exactly once', async t => {
  const { createFocusStore } = await import('./focusStore.mjs')
  const { dataDir } = await setup(t)
  let instant = Date.parse('2026-12-02T00:00:00Z')
  const options = { dataDir, now: () => instant }
  let focus = await createFocusStore(options)
  await focus.start({durationSec:1500,courseCode:'CS101',label:'Lab 2',targetRounds:1})
  instant += 300_000
  const paused = await focus.pause()
  assert.equal(paused.phase, 'paused')
  assert.equal(paused.remainingSec, 1200)
  instant += 90_000
  focus = await createFocusStore(options)
  assert.equal(focus.getState().remainingSec, 1200)
  await focus.resume()
  instant += 1_200_000
  assert.equal((await focus.tick()).phase, 'idle')
  await focus.tick()
  const records = JSON.parse(await readFile(path.join(dataDir, 'focus-history.json'), 'utf8'))
  assert.equal(records.length, 1)
  assert.deepEqual({duration: records[0].durationMin, code: records[0].courseCode, completed: records[0].completed},
    {duration: 25, code: 'CS101', completed: true})
  assert.equal((await focus.stop()).completedRounds,0)
})

test('Focus observers receive exact committed round time without delaying the timer', async t => {
  const { createFocusStore } = await import('./focusStore.mjs')
  const { dataDir } = await setup(t)
  let instant = Date.parse('2026-12-02T00:00:00Z')
  const completed = []
  const focus = await createFocusStore({ dataDir, now: () => instant, onCompletedRounds(elapsedMs) {
    completed.push(elapsedMs)
    return new Promise(() => {})
  } })
  await focus.start({durationSec:7,targetRounds:2})
  instant += 2000
  await focus.pause()
  instant += 21_000
  await focus.resume()
  instant += 5_000 + 300_000 + 7000
  assert.equal((await focus.tick()).phase, 'idle')
  await focus.tick()
  assert.deepEqual(completed, [14_000])
  assert.equal(focus.getHistory().length, 2)
})

test('weekly review keeps a manual draft and only explicit Accept appends a proposal to decisions', async t => {
  const { createWeeklyReview } = await import('./weeklyReview.mjs')
  const { dataDir, memoryStore } = await setup(t)
  const manual = path.join(dataDir, '2026-W49.md')
  await writeFile(manual, '# My existing review\n')
  const now = () => Date.parse('2026-12-06T13:00:00Z')
  const workbench = () => ({
    todos: [
      {id:'one', title:'Lab 1',status:'done',updatedAt:'2026-12-02T03:00:00Z'},
      {id:'two', title:'Lab 2',status:'pending_approval',dueAt:'2026-12-03T03:00:00Z'},
    ],
    runs: [{title:'Systems build',status:'completed',finishedAt:'2026-12-02T04:00:00Z'}],
  })
  const focusStore = {getHistory: () => [{courseCode:'CS101',durationMin:25,completed:true,
    endedAt:'2026-12-02T03:00:00Z'}]}
  const review = await createWeeklyReview({dataDir,reviewDir:dataDir,memoryStore,workbench,focusStore,now,
    getCommsHighlights: async () => [{roomName:'Systems',content:'Check the parser fixtures.'}]})
  const before = (await memoryStore.read()).decisions
  const report = await review.run()
  assert.equal(path.basename(report.filePath), '2026-W49-v2.md')
  assert.equal(await readFile(manual,'utf8'), '# My existing review\n')
  assert.equal(await readFile(report.filePath,'utf8'), report.markdown)
  assert.match(report.markdown, /Completed deliverables[\s\S]+Lab 1/)
  assert.match(report.markdown, /Slipped items[\s\S]+Lab 2/)
  assert.match(report.markdown, /CS101[^\n]+25 min/)
  assert.match(report.markdown, /Check the parser fixtures/)
  assert.equal((await memoryStore.read()).decisions, before)
  assert.ok(report.proposals.length >= 2 && report.proposals.length <= 3)
  const [accept, dismiss] = report.proposals
  assert.equal((await review.resolveProposal(dismiss.id, 'dismiss')).status, 'dismissed')
  assert.equal((await review.resolveProposal(accept.id, 'accept')).status, 'accepted')
  await review.resolveProposal(accept.id, 'accept')
  const decisions = (await memoryStore.read()).decisions
  assert.ok(decisions.startsWith(before))
  assert.equal(decisions.split(accept.content).length - 1, 1)
  assert.ok(!decisions.includes(dismiss.content))
})

test('Workbench seeds weekly review, posts morning plans, and nudges a confirmed block once', async t => {
  const { openWorkbench } = await import('../workbench.mjs')
  const dataDir = await mkdtemp(path.join(tmpdir(), 'mattie-planning-'))
  let wb
  t.after(async () => {
    try { await wb?.close() } finally { await rm(dataDir,{recursive:true,force:true}) }
  })
  let instant = Number(new Date(2026,11,2,8,0))
  const notices = [], lead = []
  wb = await openWorkbench({dataDir,reportSlot:()=>{},askGate:()=>{},emitAlert:alert=>notices.push(alert),
    postLeadReport:entry=>lead.push(entry),autopilotOptions:{now:()=>instant},
    planningOptions:{focusTickMs:60_000,planningTickMs:60_000}})
  const {schedules} = await wb.route('GET','/api/schedules')
  assert.equal(schedules.find(row=>row.id==='weekly-review')?.cron,'0 21 * * 0')
  await wb.route('PATCH','/api/schedules/morning-briefing',{ config:{
    github:{mode:'mock'},email:{mode:'mock'},patrol:{mode:'mock',urls:['https://example.org/feed']},
  }})
  await wb.route('PUT','/api/memory/profile',{content:'Working window: 08:00–13:00'})
  await wb.route('POST','/api/ingest?sync=1',{source:'manual',title:'Implement Lab 2',
    rawDueText:new Date(instant+6*3600_000).toISOString()})
  await wb.route('POST','/api/schedules/morning-briefing/run-now')
  let plan
  for (let retry=0;retry<60;retry++) {
    plan = await wb.dayPlanner.getToday()
    if (plan && lead.some(entry => entry.source === 'daily_plan')) break
    await new Promise(resolve => setTimeout(resolve,15))
  }
  assert.ok(plan?.blocks.some(block => block.priority === 'high'))
  assert.equal(lead.filter(entry => entry.source === 'daily_plan').length,1)
  assert.equal((await wb.route('GET','/api/workbench')).inbox.filter(entry => entry.source === 'daily_plan').length,1)
  await wb.dayPlanner.patchTodayBlock('plan',{status:'confirmed'})
  instant += 9*60_000
  await wb.tickPlanning()
  assert.equal(notices.filter(alert=>alert.kind==='time_block_nudge').length,0)
  instant += 60_000
  await wb.route('PATCH','/api/settings',{voice:{quietHours:{enabled:true,start:'08:00',end:'09:00'}}})
  await wb.tickPlanning()
  assert.equal(notices.filter(alert=>alert.kind==='time_block_nudge').length,0)
  await wb.route('PATCH','/api/settings',{voice:{quietHours:{enabled:false}}})
  await wb.tickPlanning()
  await wb.tickPlanning()
  assert.equal(notices.filter(alert=>alert.kind==='time_block_nudge').length,1)
  assert.match(notices.find(alert=>alert.kind==='time_block_nudge').text,/08:00 Deep Work block for Implement Lab 2/)
})
