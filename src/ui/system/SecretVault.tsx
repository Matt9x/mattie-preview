import { useEffect, useState } from 'react'
import type { WorkbenchClient } from '../workbenchClient'
import { SystemFeedback, useSystemAction } from './systemFields'

const fields = {
  plannerApiKey: 'Planner API key', githubToken: 'GitHub token',
  voiceSttApiKey: 'Speech recognition API key', voiceTtsApiKey: 'Text-to-speech API key',
  imapHost: 'IMAP host', imapPort: 'IMAP port', imapUser: 'IMAP username', imapPass: 'IMAP password',
  smtpHost: 'SMTP host', smtpPort: 'SMTP port', smtpUser: 'SMTP username', smtpPass: 'SMTP password',
  instaboxBoxId: 'InstaBox box ID', instaboxToken: 'InstaBox token', instaboxSshHost: 'InstaBox SSH host',
} as const
export type SecretKey = keyof typeof fields
type SecretStatus = { configured: boolean; source: 'env' | 'file' | 'none'; hint?: string }
type VaultStatus = Partial<Record<SecretKey, SecretStatus>>
const groups: { label: string; keys: SecretKey[] }[] = [
  { label: 'Planner & GitHub', keys: ['plannerApiKey', 'githubToken'] },
  { label: 'Voice', keys: ['voiceSttApiKey', 'voiceTtsApiKey'] },
  { label: 'IMAP', keys: ['imapHost', 'imapPort', 'imapUser', 'imapPass'] },
  { label: 'SMTP', keys: ['smtpHost', 'smtpPort', 'smtpUser', 'smtpPass'] },
  { label: 'InstaBox', keys: ['instaboxBoxId', 'instaboxToken', 'instaboxSshHost'] },
]

function SecretField({ name, state, client, refresh }: {
  name: SecretKey; state?: SecretStatus; client: WorkbenchClient; refresh(): Promise<void>
}) {
  const action = useSystemAction()
  const label = fields[name]
  const file = state?.source === 'file'
  const environment = state?.source === 'env'
  async function write(value?: string) {
    await client.request(value === undefined ? 'DELETE' : 'PUT', `/api/secrets/${name}`, value === undefined ? undefined : { value })
    await refresh()
    return value === undefined ? label + ' cleared.' : label + ' saved.'
  }
  return <form className="wb-secret-field" autoComplete="off" onSubmit={e => {
    e.preventDefault()
    const form = e.currentTarget
    const value = new FormData(form).get('vault-value')
    if (typeof value !== 'string' || !value.trim()) return
    form.reset()
    void action.run(() => write(value))
  }}>
    <div className="wb-section-heading"><label htmlFor={'vault-' + name}>{label}</label>
      <span className="wb-system-pill" data-ready={state?.configured === true} title={state?.hint}>
        {environment ? 'Environment' : file ? 'Stored locally' : 'Unset'}
      </span></div>
    {environment ? <p className="wb-muted">Change this value in the bridge environment.</p> :
      <div className="wb-secret-input">
        <input name="vault-value" id={'vault-' + name} type="password" maxLength={4096} autoComplete="new-password"
          placeholder={file ? 'Replacement value' : 'New value'} required disabled={action.busy}/>
        <button type="submit" disabled={action.busy} aria-label={'Set ' + label}>Set</button>
        {file && <button type="button" disabled={action.busy} aria-label={'Clear ' + label} onClick={() => void action.run(() => write())}>Clear</button>}
      </div>}
    <SystemFeedback {...action}/>
  </form>
}

export default function SecretVault({ client, instaboxOnly = false }: { client: WorkbenchClient; instaboxOnly?: boolean }) {
  const [vault, setVault] = useState<VaultStatus>()
  const selected = instaboxOnly ? groups.slice(-1) : groups
  const action = useSystemAction()
  const { run } = action
  async function refresh() { setVault(await client.request('GET', '/api/secrets') as VaultStatus) }
  useEffect(() => { void run(refresh) }, [client, run])
  return <section className="wb-editor" aria-label={instaboxOnly ? 'InstaBox credentials' : 'Local Secrets Vault'}>
    <div className="wb-section-heading"><h3>{instaboxOnly ? 'InstaBox credentials' : 'Local Secrets Vault'}</h3>
      {!vault && !action.busy && <button type="button" onClick={() => void run(refresh)}>Retry</button>}
    </div>
    {action.busy && <p className="wb-muted" role="status">Reading credential status…</p>}
    <SystemFeedback {...action}/>
    {vault && selected.map(group => <div key={group.label} className="wb-secret-group">
      {!instaboxOnly && <h4>{group.label}</h4>}
      {group.keys.map(key => <SecretField key={key} name={key} state={vault[key]} {...{ client, refresh }}/>)}</div>)}
  </section>
}
