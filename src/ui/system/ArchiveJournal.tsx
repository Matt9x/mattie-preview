import { useEffect, useState } from 'react'
import type { WorkbenchClient } from '../workbenchClient'
import { dateLabel, FolderField, SystemFeedback, useSystemAction } from './systemFields'

type Move = { from: string; to: string }
type Batch = { batchId: string; timestamp: string; moves: Move[]; undoneAt?: string; status?: string }
type Preview = { status?: string; moves: Move[]; warnings?: string[]; summary?: string }

function Moves({ moves }: { moves: Move[] }) {
  return <ul className="wb-archive-moves">{moves.map(move => <li key={move.from}>
    <code>{move.from}</code><span aria-hidden="true">→</span><code>{move.to}</code>
  </li>)}</ul>
}

export default function ArchiveJournal({ client }: { client: WorkbenchClient }) {
  const [journal, setJournal] = useState<Batch[]>()
  const [sourceDir, setSourceDir] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const action = useSystemAction()
  const { run, busy } = action
  async function load() {
    const result = await client.request('GET', '/api/ops/archive/journal') as { batches: Batch[] }
    setJournal(result.batches)
  }
  useEffect(() => { void run(load) }, [client, run])
  const newest = journal?.find(batch => !batch.undoneAt && batch.status !== 'undone')
  return <section className="wb-editor">
    <div className="wb-section-heading"><h3>File Archive Journal</h3>
      <button type="button" disabled={busy} onClick={() => void run(load)}>Refresh</button></div>
    <fieldset disabled={busy}>
      <FolderField label="Source folder" value={sourceDir} onChange={path => { setSourceDir(path); setPreview(undefined) }} placeholder="Configured downloads folder"/>
      <div className="wb-actions">
        <button type="button" onClick={() => void run(async () => {
          const source = sourceDir.trim()
          setPreview(undefined)
          setPreview(await client.request('POST', '/api/ops/archive/preview', source ? { sourceDir: source } : {}) as Preview)
        })}>Dry-Run Preview</button>
        <button type="button" disabled={!newest} onClick={() => void run(async () => {
          await client.request('POST', '/api/ops/archive/undo', { batchId: newest?.batchId })
          setPreview(undefined)
          await load()
          return 'Latest archive batch restored.'
        })}>Undo Last Archive</button>
      </div>
    </fieldset>
    <SystemFeedback {...action}/>
    {busy && <p className="wb-muted" role="status">Working on the archive journal…</p>}
    {preview && <section className="wb-stack">
      <h4>Planned moves <small>{preview.moves.length}</small></h4>
      {preview.moves.length ? <Moves moves={preview.moves}/> :
        <p className="wb-muted">{preview.status === 'unconfigured' ? preview.summary || 'Set a source folder to preview the archive.' : 'No files matched the archive rules.'}</p>}
      {preview.warnings?.map((message, index) => <p key={index} className="wb-muted">{message}</p>)}
    </section>}
    {journal && (journal.length ? <ul className="wb-system-list">{journal.map(batch => <li key={batch.batchId}>
      <details><summary>{dateLabel(batch.timestamp)} · {batch.moves.length} {batch.moves.length === 1 ? 'file' : 'files'}
        {batch.undoneAt || batch.status === 'undone' ? ' · restored' : ''}</summary>
        <Moves moves={batch.moves}/>
      </details>
    </li>)}</ul> : <p className="wb-muted">No archive batches yet.</p>)}
  </section>
}
