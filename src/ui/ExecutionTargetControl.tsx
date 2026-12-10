import type { ExecutionSettings } from './workbenchClient'

export default function ExecutionTargetControl({ value, onChange, allowLocal = true, defaultSnapshot = false }: {
  value: ExecutionSettings; onChange(value: ExecutionSettings): void; allowLocal?: boolean; defaultSnapshot?: boolean
}) {
  const remote = value.executionTarget === 'instabox'
  return <fieldset className="wb-execution-target">
    <legend>Execution target</legend>
    <div className="wb-segments" role="group" aria-label="Execution target">
      <button type="button" aria-pressed={!remote} disabled={!allowLocal}
        onClick={() => onChange({ executionTarget: 'local', snapshotBeforeRun: undefined })}>Local</button>
      <button type="button" aria-pressed={remote}
        onClick={() => onChange({ executionTarget: 'instabox', snapshotBeforeRun: value.snapshotBeforeRun })}>InstaBox</button>
    </div>
    {remote && <label className="wb-inline-check">
      <input type="checkbox" checked={value.snapshotBeforeRun ?? defaultSnapshot}
        onChange={event => onChange({ executionTarget: 'instabox', snapshotBeforeRun: event.currentTarget.checked })}/>
      Snapshot before run
    </label>}
  </fieldset>
}
