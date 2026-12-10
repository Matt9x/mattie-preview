import { useCallback, useEffect, useState } from 'react'
import { useDeskStore } from '../core/deskStore'
import type { DailyPlan, PlanBlock } from './phase9Client'
import { SystemFeedback, useSystemAction } from './system/systemFields'
import type { WorkbenchClient } from './workbenchClient'

const blockLabels: Record<PlanBlock['type'], string> = {
  fixed: 'Fixed', deep_work: 'Deep work', study: 'Study', review: 'Review', break: 'Break',
}
const blockEndpoint = (id: string) => '/api/planning/today/blocks/' + encodeURIComponent(id)
const calendarLimit = 96 * 1024

export default function DailyPlanCard({ client, nudge }: {
  client: WorkbenchClient; nudge?: { blockId: string; text: string }
}) {
  const [plan, setPlan] = useState<DailyPlan | null>()
  const [dismissed, setDismissed] = useState<string>()
  const { run, busy, error, status } = useSystemAction()
  const requestPlan = useCallback(async (method: 'GET' | 'POST' | 'PATCH', path: string, args?: object) => {
    const result = await client.request(method, path, args) as { plan: DailyPlan | null }
    setPlan(result.plan)
  }, [client])
  useEffect(() => { void run(() => requestPlan('GET', '/api/planning/today')) }, [requestPlan, run])
  const focus = useDeskStore(state => state.focus)
  const clock = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: plan?.timeZone,
  })
  const nudgeBlock = plan?.blocks.find(block => block.id === nudge?.blockId && block.status === 'planned')

  async function start(block: PlanBlock) {
    const minutes = Math.round((Date.parse(block.endAt) - Date.parse(block.startAt)) / 60_000)
    await client.request('POST', '/api/focus/start', {
      durationSec: Math.max(300, Math.min(3600, minutes * 60)),
      label: block.title, linkedBlockId: block.id, linkedTodoId: block.todoId, courseCode: block.courseCode,
      targetRounds: 1,
    })
    if (useDeskStore.getState().dataSource !== 'bridge') useDeskStore.getState().setDataSource('bridge')
    await requestPlan('GET', '/api/planning/today')
  }
  return <section className="wb-stack wb-day-plan" aria-label="Today's plan">
    <header className="wb-section-heading">
      <h3>Today’s plan</h3>
      {plan && <small className="wb-muted">{plan.status.replace('_', ' ')}</small>}
      <div className="wb-actions">
        <button type="button" className={plan ? undefined : 'wb-primary'} disabled={busy || (!!plan && plan.status !== 'draft')}
          onClick={() => void run(() => requestPlan('POST', '/api/planning/today/generate'))}>Generate plan</button>
        {plan?.status === 'draft' && <button type="button" className="wb-primary" disabled={busy}
          onClick={() => void run(() => requestPlan('PATCH', blockEndpoint('plan'), { status: 'confirmed' }))}>Confirm</button>}
      </div>
    </header>
    <SystemFeedback error={error} status={status}/>
    {nudge && nudgeBlock && nudge.blockId !== dismissed && <aside className="wb-day-nudge">
      <p role="status">{nudge.text}</p>
      <button type="button" disabled={busy || focus.phase !== 'idle'} onClick={() => void run(() => start(nudgeBlock))}>Start focus</button>
      <button type="button" onClick={() => setDismissed(nudge.blockId)}>Dismiss</button>
    </aside>}
    {plan === null && <p className="wb-muted">Generate time blocks around your calendar and active Todos.</p>}
    {plan && <ol className="wb-day-blocks">{plan.blocks.map(block => {
      const actionable = block.type !== 'fixed' && block.status !== 'completed' && block.status !== 'skipped'
      return <li key={block.id}>
        <span className="wb-day-time">{clock.format(new Date(block.startAt))}–{clock.format(new Date(block.endAt))}</span>
        <div><strong>{block.title}</strong><div className="wb-muted">{[blockLabels[block.type], block.courseCode,
          block.status === 'planned' ? undefined : block.status.replace('_', ' ')].filter(Boolean).join(' · ')}</div></div>
        {actionable && <div className="wb-actions">
          {block.type !== 'break' && <button type="button" disabled={busy || focus.phase !== 'idle'}
            aria-label={'Start focus · ' + block.title} onClick={() => void run(() => start(block))}>Start focus</button>}
          {plan.status !== 'draft' && <button type="button" disabled={busy}
            aria-label={'Mark complete · ' + block.title} onClick={() => void run(() => requestPlan('PATCH', blockEndpoint(block.id), { status: 'completed' }))}>Done</button>}
        </div>}
      </li>
    })}</ol>}
    <details>
      <summary>Import calendar</summary>
      <label>Calendar file<input type="file" accept=".ics,text/calendar" disabled={busy} onChange={event => {
        const input = event.currentTarget
        const file = input.files?.[0]
        if (!file) return
        void run(async () => {
          try {
            if (file.size > calendarLimit) throw new Error('Choose an .ics file smaller than 96 KB.')
            const icsText = await file.text()
            const { imported } = await client.request('POST', '/api/planning/timetable/import-ics', { icsText }) as { imported: number }
            return 'Calendar events imported: ' + imported
          } finally { input.value = '' }
        })
      }}/></label>
    </details>
  </section>
}
