import { useEffect, useState } from 'react'
import type { KnowledgeFolder, KnowledgeResult, KnowledgeStatus } from '../phase9Client'
import type { WorkbenchClient } from '../workbenchClient'
import { FolderField, SystemFeedback, dateLabel, useSystemAction } from './systemFields'

export default function KnowledgePanel({ client }: { client: WorkbenchClient }) {
  const [status, setStatus] = useState<KnowledgeStatus>()
  const [path, setPath] = useState('')
  const [label, setLabel] = useState('')
  const [courseCode, setCourseCode] = useState('')
  const [query, setQuery] = useState('')
  const [course, setCourse] = useState('')
  const [results, setResults] = useState<KnowledgeResult[]>([])
  const [searchStatus, setSearchStatus] = useState('')
  const { run, busy, error, status: feedback } = useSystemAction()

  useEffect(() => {
    void run(async () => setStatus(await client.request('GET', '/api/knowledge/status') as KnowledgeStatus))
  }, [client, run])

  useEffect(() => {
    if (!query.trim()) {
      setResults([])
      setSearchStatus('')
      return
    }
    let active = true
    setResults([])
    setSearchStatus('Searching…')
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query.trim() })
        if (course) params.set('course', course)
        const response = await client.request('GET', '/api/knowledge/search?' + params) as { results: KnowledgeResult[] }
        if (!active) return
        setResults(response.results)
        setSearchStatus(response.results.length ? '' : 'No matching passages.')
      } catch (error) {
        if (active) setSearchStatus(error instanceof Error ? error.message : 'Search failed.')
      }
    }, 180)
    return () => { active = false; window.clearTimeout(timer) }
  }, [client, query, course, status])

  async function saveFolders(folders: KnowledgeFolder[]) {
    setStatus(await client.request('PUT', '/api/knowledge/folders', { folders }) as KnowledgeStatus)
  }

  const courses = [...new Set(status?.folders.flatMap(folder => folder.enabled && folder.courseCode ? [folder.courseCode] : []))]
  return <div className="wb-stack">
    <header className="wb-section-heading">
      <h3>Local knowledge</h3>
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        setStatus(await client.request('POST', '/api/knowledge/reindex') as KnowledgeStatus)
        return 'Index refreshed.'
      })}>Reindex now</button>
    </header>
    {status && <dl className="wb-guardian wb-index-metrics">
      <div><dt>Files</dt><dd>{status.fileCount}</dd></div>
      <div><dt>Passages</dt><dd>{status.chunkCount}</dd></div>
      <div><dt>File warnings</dt><dd>{status.warnings.length}</dd></div>
    </dl>}
    {status?.lastIndexedAt && <p className="wb-muted">Last indexed · {dateLabel(status.lastIndexedAt)}</p>}
    <SystemFeedback error={error} status={feedback || (busy ? 'Working with the local index…' : '')}/>
    {!!status?.warnings.length && <details>
      <summary>File warnings</summary>
      <ul className="wb-system-list">{status.warnings.map(({ filePath, message }, index) => <li key={filePath + index}>
        <strong>{filePath}</strong><span className="wb-muted">{message}</span>
      </li>)}</ul>
    </details>}
    <section className="wb-stack wb-rule" aria-label="Search local knowledge">
      <label>Test search<input type="search" value={query} maxLength={300} onChange={e => setQuery(e.target.value)}
        placeholder="Search in English or Chinese"/></label>
      {!!courses.length && <label>Search course<select value={course} onChange={e => setCourse(e.target.value)}>
        <option value="">All courses</option>{courses.map(code => <option key={code}>{code}</option>)}
      </select></label>}
      {searchStatus && <p className="wb-muted" role="status">{searchStatus}</p>}
      <ul className="wb-system-list wb-search-results">{results.map((result, index) => <li key={result.filePath + index}>
        <strong title={result.filePath}>[{result.citation}]</strong>
        <p>{result.snippet}</p>
      </li>)}</ul>
    </section>
    <section className="wb-stack wb-rule" aria-label="Knowledge folders">
      <h3>Source folders</h3>
      {!!status?.folders.length && <ul className="wb-system-list">{status.folders.map(folder => <li key={folder.id}>
        <div className="wb-section-heading">
          <strong>{folder.label || folder.path}{folder.courseCode && <small> · {folder.courseCode}</small>}</strong>
          <div className="wb-actions">
            <label className="wb-inline-check">
              <input type="checkbox" checked={folder.enabled} disabled={busy} onChange={e => {
                const enabled = e.target.checked
                void run(() => saveFolders(status.folders.map(item => item.id === folder.id ? { ...item, enabled } : item)))
              }}/><span>Enabled</span>
            </label>
            <button type="button" disabled={busy} aria-label={'Remove source ' + folder.label}
              onClick={() => void run(() => saveFolders(status.folders.filter(item => item.id !== folder.id)))}>Remove</button>
          </div>
        </div>
        <span className="wb-watch-dir wb-muted">{folder.path}</span>
      </li>)}</ul>}
      <form onSubmit={e => {
        e.preventDefault()
        if (!status || !path.trim()) return
        void run(async () => {
          await saveFolders([...status.folders, {
            id: crypto.randomUUID(), path: path.trim(), label: label.trim() || path.trim().split(/[\\/]/).filter(Boolean).at(-1) || path.trim(),
            courseCode: courseCode.trim() || undefined, enabled: true,
          }])
          setPath(''); setLabel(''); setCourseCode('')
          return 'Folder added.'
        })
      }}><fieldset className="wb-stack" disabled={busy || !status}>
        <FolderField label="Folder path" value={path} onChange={setPath} placeholder="Absolute path to a local folder"/>
        <div className="wb-cols">
          <label>Label<input value={label} onChange={e => setLabel(e.target.value)} maxLength={100}/></label>
          <label>Course code<input value={courseCode} onChange={e => setCourseCode(e.target.value)} maxLength={40}/></label>
        </div>
        <div><button className="wb-primary" type="submit" disabled={!path.trim()}>Add folder</button></div>
      </fieldset></form>
    </section>
  </div>
}
