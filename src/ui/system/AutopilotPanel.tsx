import { useEffect, useState } from 'react'
import type { GuardianStage, WorkbenchClient, Workflow } from '../workbenchClient'
import ArchiveJournal from './ArchiveJournal'
import { dateLabel, FolderField, SystemFeedback, useSystemAction } from './systemFields'

const jobs = [['daily_briefing', 'Daily briefing'], ['weekly_review', 'Weekly review'], ['web_patrol', 'Web patrol'], ['file_archive', 'File archive']] as const
type JobType = typeof jobs[number][0]
type Schedule = { id: string; name: string; enabled: boolean; cron?: string | null; intervalMinutes?: number | null;
  watchDir?: string | null; targetDir?: string | null; workflowId?: string | null; jobType?: JobType | null; config?: Record<string, unknown>;
  lastRunAt?: string | null; lastStatus?: string | null; nextRunAt?: string | null }
type ScheduleView = { schedules: Schedule[]; guardian?: Partial<Record<GuardianStage, number>> }
type Trigger = 'cron' | 'interval' | 'manual'
const guardianStages = [['h72', '72h · Triage'], ['h24', '24h · Auto-Prep'], ['h3', '3h · Urgent']] as const
const schedulePath = (id: string) => '/api/schedules/' + encodeURIComponent(id)

function ScheduleEditor({ schedule, workflows, busy, onSave, onCancel }: {
  schedule?: Schedule; workflows: Workflow[]; busy: boolean; onSave(input: unknown): void; onCancel(): void
}) {
  const [name, setName] = useState(schedule?.name ?? '')
  const [enabled, setEnabled] = useState(schedule?.enabled ?? false)
  const [trigger, setTrigger] = useState<Trigger>(schedule?.cron ? 'cron' : schedule?.intervalMinutes ? 'interval' : 'manual')
  const [cron, setCron] = useState(schedule?.cron ?? '')
  const [interval, setInterval] = useState(schedule?.intervalMinutes?.toString() ?? '60')
  const [watchDir, setWatchDir] = useState(schedule?.watchDir ?? '')
  const [targetDir, setTargetDir] = useState(schedule?.targetDir ?? '')
  const [job, setJob] = useState(schedule?.workflowId ? 'workflow:' + schedule.workflowId : schedule?.jobType ?? 'daily_briefing')
  const [config, setConfig] = useState(schedule?.config ? JSON.stringify(schedule.config, null, 2) : '')
  const [error, setError] = useState('')
  function save() {
    const workflow = job.startsWith('workflow:')
    try {
      const parsed: unknown = config.trim() ? JSON.parse(config) : {}
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error()
      setError('')
      onSave({ name: name.trim(), enabled, cron: trigger === 'cron' ? cron.trim() : null,
        intervalMinutes: trigger === 'interval' ? Number(interval) : null, watchDir: watchDir.trim() || null,
        targetDir: workflow ? targetDir.trim() || null : null, workflowId: workflow ? job.slice(9) : null, jobType: workflow ? null : job, config: parsed })
    } catch { setError('Job configuration must be a JSON object.') }
  }
  const watchedJob = job === 'file_archive' || job === 'web_patrol'
  return <form className="wb-schedule-editor" onSubmit={e => { e.preventDefault(); save() }}>
    <fieldset disabled={busy}>
      <label>Schedule name<input value={name} maxLength={120} required onChange={e => setName(e.target.value)}/></label>
      <label>Job or workflow<select aria-label="Job or workflow" value={job} onChange={e => setJob(e.target.value)}>
        <optgroup label="Jobs">{jobs.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</optgroup>
        {schedule?.workflowId && !workflows.some(workflow => workflow.id === schedule.workflowId) &&
          <option value={'workflow:' + schedule.workflowId}>{schedule.workflowId}</option>}
        <optgroup label="Workflows">{workflows.map(workflow => <option key={workflow.id} value={'workflow:' + workflow.id}>{workflow.name}</option>)}</optgroup>
      </select></label>
      <div className="wb-cols">
        <label>Time trigger<select value={trigger} onChange={e => setTrigger(e.target.value as Trigger)}>
          <option value="manual">None</option><option value="cron">Cron</option><option value="interval">Interval</option>
        </select></label>
        {trigger === 'cron' && <label>Cron expression<input value={cron} placeholder="0 8 * * *" required onChange={e => setCron(e.target.value)}/></label>}
        {trigger === 'interval' && <label>Every (minutes)<input type="number" min="0.1" max="43200" step="any" value={interval} required onChange={e => setInterval(e.target.value)}/></label>}
      </div>
      <FolderField label="Watch folder" value={watchDir} placeholder="Optional" onChange={setWatchDir}/>
      {job.startsWith('workflow:') && <FolderField label="Workflow workspace" value={targetDir} placeholder="Existing directory for workspace steps" onChange={setTargetDir}/>}
      <details><summary>Job configuration</summary><label>Configuration JSON<textarea rows={4} spellCheck={false} value={config}
        placeholder={watchedJob ? job === 'file_archive' ? '{"sourceDir":"C:/Downloads","dryRun":true}' : '{"mode":"rss","urls":[]}' : '{}'}
        onChange={e => setConfig(e.target.value)}/></label></details>
      <label className="wb-inline-check"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)}/>Enable this schedule</label>
      {error && <p className="wb-error" role="alert">{error}</p>}
      <div className="wb-actions">
        <button type="submit" className="wb-primary" disabled={!name.trim()}>{schedule ? 'Save schedule' : 'Create schedule'}</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </fieldset>
  </form>
}

export default function AutopilotPanel({ client, workflows }: { client: WorkbenchClient; workflows: Workflow[] }) {
  const [view, setView] = useState<ScheduleView>()
  const [editing, setEditing] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<string>()
  const action = useSystemAction()
  const { busy, run } = action
  async function load() { setView(await client.request('GET', '/api/schedules') as ScheduleView) }
  useEffect(() => { void run(load) }, [client, run])
  const schedule = view?.schedules.find(row => row.id === editing)
  return <div className="wb-stack">
    <section className="wb-editor"><div className="wb-section-heading"><h3>DDL Guardian</h3>
      <button type="button" disabled={busy} onClick={() => void run(load)}>Refresh</button></div>
      <dl className="wb-guardian" aria-label="Todos notified by stage">{guardianStages.map(([key, label]) => <div key={key}>
        <dt>{label}</dt><dd>{view?.guardian?.[key] ?? '—'}</dd>
      </div>)}</dl>
    </section>
    <section className="wb-editor"><div className="wb-section-heading"><h3>Schedules</h3>
      {view && <button type="button" disabled={busy || editing === ''} onClick={() => setEditing('')}>Add schedule</button>}</div>
      <SystemFeedback {...action}/>
      {busy && <p className="wb-muted" role="status">Waiting for the scheduler…</p>}
      {view?.schedules.length === 0 && <p className="wb-muted">No schedules yet.</p>}
      {editing === '' && <ScheduleEditor key="new" {...{ workflows, busy }} onCancel={() => setEditing(null)}
        onSave={input => void run(async () => {
          await client.request('POST', '/api/schedules', input)
          setEditing(null)
          await load()
          return 'Schedule created.'
        })}/>}
      {view && <ul className="wb-system-list">{view.schedules.map(row => <li key={row.id}>
        <div className="wb-section-heading"><div><h4>{row.name}</h4>
          <p className="wb-muted">{[row.cron, row.intervalMinutes && `Every ${row.intervalMinutes} min`, row.watchDir && 'Folder watch'].filter(Boolean).join(' · ') || 'Manual run'}</p></div>
          <label className="wb-inline-check"><input type="checkbox" aria-label={'Enable ' + row.name} disabled={busy || editing === row.id}
            checked={row.enabled} onChange={e => {
              const enabled = e.currentTarget.checked
              void run(async () => { await client.request('PATCH', schedulePath(row.id), { enabled }); await load() })
            }}/>Enabled</label>
        </div>
        <dl className="wb-run-facts"><dt>Last</dt><dd>{dateLabel(row.lastRunAt)}{row.lastStatus ? ' · ' + row.lastStatus : ''}</dd>
          <dt>Next</dt><dd>{dateLabel(row.nextRunAt)}</dd></dl>
        {row.watchDir && <p className="wb-muted wb-watch-dir" title={row.watchDir}>{row.watchDir}</p>}
        {schedule?.id === row.id ? <ScheduleEditor key={row.id} schedule={row} {...{ workflows, busy }} onCancel={() => setEditing(null)}
          onSave={input => void run(async () => {
            await client.request('PATCH', schedulePath(row.id), input)
            setEditing(null)
            await load()
            return 'Schedule saved.'
          })}/> : <div className="wb-actions">
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            const result = await client.request('POST', schedulePath(row.id) + '/run-now') as Schedule | null
            await load()
            return result?.lastStatus ? `${row.name} · ${result.lastStatus}` : `${row.name} run requested.`
          })}>Run Now</button>
          <button type="button" disabled={busy} onClick={() => { setDeleting(undefined); setEditing(row.id) }}>Edit</button>
          {deleting === row.id ? <>
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              await client.request('DELETE', schedulePath(row.id))
              setDeleting(undefined)
              await load()
              return 'Schedule deleted.'
            })}>Delete schedule</button><button type="button" disabled={busy} onClick={() => setDeleting(undefined)}>Keep</button>
          </> : <button type="button" disabled={busy} onClick={() => setDeleting(row.id)}>Delete…</button>}
        </div>}
      </li>)}</ul>}
    </section>
    <ArchiveJournal client={client}/>
  </div>
}
