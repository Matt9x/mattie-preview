import { useCallback, useEffect, useState } from 'react'
import type { ReviewList, WeeklyReview } from '../phase9Client'
import type { Settings, WorkbenchClient } from '../workbenchClient'
import { FolderField, SystemFeedback, useSystemAction } from './systemFields'
import UsageProofCard from './UsageProofCard'

export default function ReviewPanel({ client, settings, preview }: {
  client: WorkbenchClient; settings?: Settings; preview: boolean
}) {
  return <div className="wb-stack">
    <UsageProofCard client={client} preview={preview}/>
    {!preview && settings && <WeeklyReviewPanel client={client} settings={settings}/>}
  </div>
}

function WeeklyReviewPanel({ client, settings }: { client: WorkbenchClient; settings: Settings }) {
  const [view, setView] = useState<ReviewList>()
  const [selectedId, setSelectedId] = useState('')
  const [directory, setDirectory] = useState(settings.planning?.reviewDir ?? '')
  const { run, busy, error, status } = useSystemAction()
  const load = useCallback(async () => {
    setView(await client.request('GET', '/api/planning/reviews') as ReviewList)
  }, [client])
  useEffect(() => { void run(load) }, [run, load])
  const reviews = view?.reviews ?? []
  const review = reviews.find(report => report.id === selectedId) ?? reviews[0]
  return <div className="wb-stack">
    <header className="wb-section-heading">
      <h3>Weekly review</h3>
      <button type="button" className="wb-primary" disabled={busy} onClick={() => void run(async () => {
        const created = await client.request('POST', '/api/planning/weekly-review/run') as WeeklyReview
        await load()
        setSelectedId(created.id)
        return 'Weekly review saved.'
      })}>Generate review</button>
    </header>
    <SystemFeedback error={error} status={status || (busy ? 'Working with the local review…' : '')}/>
    <form onSubmit={e => {
      e.preventDefault()
      void run(async () => {
        await client.request('PATCH', '/api/settings', { planning: { reviewDir: directory.trim() } })
        await Promise.all([load(), client.refresh()])
        return 'Review folder saved.'
      })
    }}><fieldset className="wb-stack" disabled={busy}>
      <FolderField label="Review folder" value={directory} onChange={setDirectory} placeholder={view?.reviewDir}/>
      <div><button type="submit" disabled={directory.trim() === (settings.planning?.reviewDir ?? '')}>Save folder</button></div>
    </fieldset></form>
    {view && !review && <p className="wb-muted">No weekly reviews yet.</p>}
    {review && <>
      <label>Report<select value={review.id} onChange={e => setSelectedId(e.target.value)}>
        {reviews.map(item => <option key={item.id} value={item.id}>{item.filePath.split(/[\\/]/).at(-1) || item.week}</option>)}
      </select></label>
      <details open>
        <summary>Markdown report</summary>
        <p className="wb-watch-dir wb-muted">{review.filePath}</p>
        <pre className="wb-review-markdown" aria-label="Weekly review Markdown">{review.markdown}</pre>
      </details>
      <section className="wb-stack wb-rule" aria-label="Proposed memory updates">
        <h3>Proposed memory updates</h3>
        {!review.proposals.length && <p className="wb-muted">No updates proposed for this review.</p>}
        <ul className="wb-system-list">{review.proposals.map(proposal => <li key={proposal.id}>
          <header className="wb-section-heading"><strong>{proposal.section}.md</strong>
            <span className="wb-system-pill">{proposal.status}</span></header>
          <pre className="wb-review-diff">{proposal.content.split('\n').map(line => '+ ' + line).join('\n')}</pre>
          {proposal.status === 'pending' && <div className="wb-actions">
            {(['accept', 'dismiss'] as const).map(action => <button key={action} type="button" disabled={busy}
              className={action === 'accept' ? 'wb-primary' : undefined}
              onClick={() => void run(async () => {
                await client.request('POST', '/api/planning/memory-proposals/' + encodeURIComponent(proposal.id) + '/resolve', { action })
                await load()
                return action === 'accept' ? 'Added to local memory.' : 'Proposal dismissed.'
              })}>{action === 'accept' ? 'Accept to memory' : 'Dismiss'}</button>)}
          </div>}
        </li>)}</ul>
      </section>
    </>}
  </div>
}
