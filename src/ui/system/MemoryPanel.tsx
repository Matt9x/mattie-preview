import { Fragment, useEffect, useRef, useState } from 'react'
import type { ExecutionTarget, WorkbenchClient, Workflow } from '../workbenchClient'
import { FolderField, SystemFeedback, useSystemAction } from './systemFields'

const docs = [['profile', 'Profile'], ['rules', 'Rules'], ['decisions', 'Decisions'], ['courses', 'Courses'], ['timetable', 'Timetable']] as const
type Doc = typeof docs[number][0]
type Course = { code: string; name: string; workspaceRoot: string; defaultTarget: ExecutionTarget;
  lmsSource: string; defaultWorkflowId: string; keywords: string[] }
type Memory = Record<Exclude<Doc, 'courses' | 'timetable'>, string> & { courses: Course[]; timetable: unknown[] }
type MemoryDraft = Omit<Memory, 'timetable'> & { timetable: string }

function documentName(doc: Doc) {
  return doc + (doc === 'courses' || doc === 'timetable' ? '.json' : '.md')
}
function CourseEditor({ courses, workflows, busy, onChange }: {
  courses: Course[]; workflows: Workflow[]; busy: boolean; onChange(value: Course[]): void
}) {
  const keys = useRef(courses.map((_, index) => index))
  const nextId = useRef(courses.length)
  function setField(index: number, update: Partial<Course>) {
    onChange(courses.map((course, row) => row === index ? { ...course, ...update } : course))
  }
  return <>
    <div className="wb-course-scroll" tabIndex={0} role="region" aria-label="Course registry">
      <table className="wb-course-table">
        <thead><tr><th scope="col">Course code</th><th scope="col">Name</th><th scope="col">Local workspace root</th><th scope="col">Default target</th></tr></thead>
        <tbody>{courses.map((course, row) => <Fragment key={keys.current[row]}>
          <tr>
            <td><input aria-label={`Course ${row + 1} code`} required value={course.code} onChange={e => setField(row, { code: e.target.value })}/></td>
            <td><input aria-label={`Course ${row + 1} name`} required value={course.name} onChange={e => setField(row, { name: e.target.value })}/></td>
            <td><FolderField label={`Course ${row + 1} local workspace root`} value={course.workspaceRoot}
              onChange={workspaceRoot => setField(row, { workspaceRoot })}/></td>
            <td><select aria-label={`Course ${row + 1} default target`} value={course.defaultTarget} onChange={e => setField(row, { defaultTarget: e.target.value as ExecutionTarget })}>
              <option value="local">Local</option><option value="instabox">InstaBox</option>
            </select></td>
          </tr>
          <tr className="wb-course-metadata"><td colSpan={4}><details>
            <summary>{course.code || `Course ${row + 1}`} details</summary>
            <div className="wb-course-detail">
              <div className="wb-cols">
                <label>LMS source<input value={course.lmsSource} onChange={e => setField(row, { lmsSource: e.target.value })}/></label>
                <label>Default workflow<select value={course.defaultWorkflowId} onChange={e => setField(row, { defaultWorkflowId: e.target.value })}>
                  {!workflows.some(workflow => workflow.id === course.defaultWorkflowId) && <option value={course.defaultWorkflowId}>{course.defaultWorkflowId}</option>}
                  {workflows.map(workflow => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
                </select></label>
              </div>
              <label>Keywords <small>Separate with commas</small><input defaultValue={course.keywords?.join(', ') ?? ''}
                onChange={e => setField(row, { keywords: e.target.value.split(',').map(word => word.trim()).filter(Boolean) })}/></label>
              <button type="button" disabled={busy} onClick={() => {
                keys.current.splice(row, 1)
                onChange(courses.filter((_, index) => index !== row))
              }}>Remove course</button>
            </div>
          </details></td></tr>
        </Fragment>)}</tbody>
      </table>
      {!courses.length && <p className="wb-muted wb-no-courses">No courses registered.</p>}
    </div>
    <button type="button" onClick={() => {
      keys.current.push(nextId.current++)
      onChange([...courses, { code: '', name: '', workspaceRoot: '', defaultTarget: 'local', lmsSource: 'manual',
        defaultWorkflowId: workflows[0]?.id ?? 'coursework-lab-pipeline', keywords: [] }])
    }}>Add course</button>
  </>
}

export default function MemoryPanel({ client, workflows }: { client: WorkbenchClient; workflows: Workflow[] }) {
  const [data, setData] = useState<MemoryDraft>()
  const [doc, setDoc] = useState<Doc>('profile')
  const [dirty, setDirty] = useState<Partial<Record<Doc, boolean>>>({})
  const action = useSystemAction()
  const { busy, run } = action
  async function load() {
    const memory = await client.request('GET', '/api/memory') as Memory
    setData({ ...memory, timetable: JSON.stringify(memory.timetable ?? [], null, 2) })
  }
  useEffect(() => { void run(load) }, [client, run])
  function change(key: Doc, value: string | Course[]) {
    setData(current => current && ({ ...current, [key]: value }))
    setDirty(current => ({ ...current, [key]: true }))
  }
  async function save() {
    if (!data) return
    await client.request('PUT', `/api/memory/${doc}`, { content: data[doc] })
    setDirty(current => ({ ...current, [doc]: false }))
    return `${documentName(doc)} saved.`
  }
  return <form className="wb-editor" onSubmit={e => { e.preventDefault(); void run(save) }}>
    <div className="wb-section-heading"><h3>Local Memory</h3>
      {!data && !busy && <button type="button" onClick={() => void run(load)}>Retry</button>}</div>
    <SystemFeedback {...action}/>
    {!data ? busy && <p className="wb-muted" role="status">Reading memory…</p> :
      <fieldset disabled={busy} className="wb-memory-editor">
        <label>Document<select value={doc} onChange={e => setDoc(e.target.value as Doc)}>
          {docs.map(([key, label]) => <option key={key} value={key}>{label}{dirty[key] ? ' · unsaved' : ''}</option>)}
        </select></label>
        {doc === 'courses' ? <CourseEditor courses={data.courses} {...{ busy, workflows }} onChange={courses => change('courses', courses)}/> :
          <label>{documentName(doc)}<textarea className="wb-memory-text" rows={12} value={data[doc]} spellCheck={false}
            onChange={e => change(doc, e.target.value)}/></label>}
        <div className="wb-actions"><button type="submit" className="wb-primary" disabled={!dirty[doc]}>Save {doc === 'courses' ? 'courses' : 'document'}</button></div>
      </fieldset>}
  </form>
}
