import { useEffect, useState } from 'react'
import type { Settings, WorkbenchClient } from '../workbenchClient'
import SecretVault from './SecretVault'
import { dateLabel, SystemFeedback, useSystemAction } from './systemFields'

type RemoteRun = { id?: string; runId?: string; provider?: string; status?: string; snapshotId?: string | null; startedAt?: string | number }
type RemoteStatus = { status?: string; mode?: string; configured?: boolean; connected?: boolean | null;
  cliAvailable?: boolean; message?: string; runs?: RemoteRun[] }
const values = (settings: Settings) => ({ instaboxCommand: settings.instaboxCommand ?? '',
  instaboxAutoSnapshot: settings.instaboxAutoSnapshot ?? false, instaboxMode: settings.instaboxMode ?? 'real' })

export default function InstaBoxPanel({ client, settings }: { client: WorkbenchClient; settings: Settings }) {
  const [remote, setRemote] = useState<RemoteStatus>()
  const [draft, setDraft] = useState(() => values(settings))
  const [dirty, setDirty] = useState(false)
  const action = useSystemAction()
  const { busy, run } = action
  useEffect(() => { if (!dirty) setDraft(values(settings)) }, [settings, dirty])
  async function load(probe = false) {
    setRemote(await client.request(probe ? 'POST' : 'GET', '/api/instabox/status') as RemoteStatus)
  }
  useEffect(() => { void run(load) }, [client, run])
  function update<T extends keyof typeof draft>(key: T, value: (typeof draft)[T]) {
    setDirty(true)
    setDraft(previous => ({ ...previous, [key]: value }))
  }
  async function save() {
    await client.request('PATCH', '/api/settings', { ...draft, instaboxCommand: draft.instaboxCommand.trim() })
    await client.refresh()
    setDirty(false)
    await load()
    return 'InstaBox settings saved.'
  }
  const readiness = remote?.mode === 'mock' ? 'Mock driver' : remote?.configured === false ? 'Box ID required' :
    remote?.cliAvailable === false ? 'CLI unavailable' : remote?.connected === false ? 'Unavailable' :
      remote?.status === 'unchecked' ? 'Ready to check' : remote?.status ?? 'No status'
  return <div className="wb-stack">
    <section className="wb-editor">
      <div className="wb-section-heading"><h3>InstaBox connection</h3>
        {remote && <span className="wb-system-pill" data-ready={remote.connected === true}>{readiness}</span>}
      </div>
      {remote?.message && <p className="wb-muted">{remote.message}</p>}
      {remote?.mode === 'mock' && <p className="wb-muted">Deterministic mock mode is active.</p>}
      <form onSubmit={e => { e.preventDefault(); void run(save) }}>
        <fieldset disabled={busy}>
          <label>CLI command<input value={draft.instaboxCommand} spellCheck={false} placeholder="instabox"
            onChange={e => update('instaboxCommand', e.target.value)}/></label>
          <label>Driver<select value={draft.instaboxMode} onChange={e => update('instaboxMode', e.target.value === 'mock' ? 'mock' : 'real')}>
            <option value="real">InstaBox CLI / SSH</option><option value="mock">Mock</option>
          </select></label>
          <label className="wb-inline-check"><input type="checkbox" checked={draft.instaboxAutoSnapshot}
            onChange={e => update('instaboxAutoSnapshot', e.target.checked)}/>Auto-snapshot before risky runs</label>
          <div className="wb-actions"><button type="submit" className="wb-primary" disabled={!dirty}>Save connection settings</button>
            <button type="button" onClick={() => void run(async () => { await load(true); return 'Connection check finished.' })}>Check connection</button></div>
        </fieldset>
      </form>
      {busy && <p className="wb-muted" role="status">Waiting for InstaBox status…</p>}
      <SystemFeedback {...action}/>
    </section>
    <SecretVault client={client} instaboxOnly/>
    <section className="wb-editor">
      <div className="wb-section-heading"><h3>Remote runs &amp; snapshots</h3>
        <button type="button" disabled={busy} onClick={() => void run(() => load())}>Refresh</button></div>
      {remote && (remote.runs?.length ? <ul className="wb-system-list">{remote.runs.map((entry, index) => <li key={entry.id ?? `${entry.runId}-${index}`}>
        <div className="wb-section-heading"><h4>{entry.provider || entry.runId || entry.id || 'Remote execution'}</h4>
          {entry.status && <span className="wb-status">{entry.status}</span>}</div>
        <dl className="wb-run-facts"><dt>Started</dt><dd>{dateLabel(entry.startedAt)}</dd>
          <dt>Snapshot</dt><dd>{entry.snapshotId ? <code>{entry.snapshotId}</code> : '—'}</dd></dl>
      </li>)}</ul> : <p className="wb-muted">No remote runs recorded.</p>)}
    </section>
  </div>
}
