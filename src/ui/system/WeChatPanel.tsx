import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react'
import type { WorkbenchClient } from '../workbenchClient'
import { readWeChatQr, readWeChatStatus, type WeChatConnection, type WeChatPushSetting, type WeChatQr as QrPayload, type WeChatStatus } from '../wechatTypes'
import { SystemFeedback, useSystemAction } from './systemFields'
import './wechatPanel.css'

const WeChatQr = lazy(() => import('./WeChatQr'))
const labels: Record<WeChatConnection, string> = {
  disconnected: 'Disconnected', qr_pending: 'Waiting for QR scan', connected: 'Connected',
  token_expired: 'Token expired', error: 'Connection error',
}
const pushes: { key: WeChatPushSetting; label: string }[] = [
  { key: 'pushBriefing', label: 'Briefing & Plan' }, { key: 'pushDdl', label: 'DDL Alerts' },
  { key: 'pushWeeklyReview', label: 'Weekly Review' }, { key: 'pushApprovals', label: 'Tier-1 Approvals' },
]
const previewStatus: WeChatStatus = {
  status: 'token_expired', enabled: true, baseUrl: '', boundUserHint: '••••7F2A', tokenFreshness: 'expired',
  expiresInMs: 0, lastInboundAt: null, lastOutboundAt: null, activeRemoteApprovalCount: 0,
  pushBriefing: true, pushDdl: true, pushWeeklyReview: true, pushApprovals: true,
  missedNotifications: [
    { id: 'example-plan', category: 'briefing', summary: 'Morning briefing and today’s plan', createdAt: 0 },
    { id: 'example-ddl', category: 'ddl', summary: 'Lab 2 · due in 3 hours', createdAt: 0 },
  ],
}

function Renewal({ status }: { status: WeChatStatus }) {
  return <div className="wechat-renewal">
    <strong>Send any message in WeChat to renew</strong>
    <p>ClawBot’s session expired. Send a message to Mattie in WeChat to resume pushes.</p>
    {status.missedNotifications.length > 0 && <>
      <small>Missed notifications · {status.missedNotifications.length}</small>
      <ul>{status.missedNotifications.slice().reverse().map(item => <li key={item.id}>{item.summary}</li>)}</ul>
    </>}
  </div>
}

function Header({ status, preview }: { status?: WeChatStatus; preview?: boolean }) {
  const connection = status?.status ?? 'disconnected'
  return <header className="wb-section-heading wechat-heading">
    <h3 id="wechat-clawbot-heading">WeChat ClawBot</h3>
    <span className="wechat-indicator" data-state={connection}>
      <i aria-hidden="true"/>{labels[connection]}
    </span>
    {preview && <small className="wb-system-pill">Showcase preview</small>}
  </header>
}

function PushSettings({ status, disabled, change }: {
  status: WeChatStatus; disabled: boolean; change?(key: WeChatPushSetting, value: boolean): void
}) {
  return <fieldset className="wechat-push-settings" disabled={disabled}>
    <legend>Proactive messages</legend>
    {pushes.map(({ key, label }) => <label className="wb-inline-check" key={key}>
      <input type="checkbox" checked={status[key]} onChange={event => change?.(key, event.target.checked)}/>{label}
    </label>)}
  </fieldset>
}

function Freshness({ status }: { status: WeChatStatus }) {
  const [clock, setClock] = useState<{ expiresAt: number | null; now: number }>({ expiresAt: null, now: 0 })
  useEffect(() => {
    const expiry = status.expiresInMs === null ? null : Date.now() + status.expiresInMs
    const update = () => setClock({ expiresAt: expiry, now: Date.now() })
    update()
    if (status.tokenFreshness !== 'active' || expiry === null) return
    const timer = window.setInterval(update, 20_000)
    return () => window.clearInterval(timer)
  }, [status])
  const minutes = clock.expiresAt === null ? null : Math.max(0, Math.ceil((clock.expiresAt - clock.now) / 60_000))
  const text = status.tokenFreshness === 'missing' ? 'Waiting for your first message' :
    status.tokenFreshness === 'expired' || minutes === 0 ? 'Expired' : minutes === null ? 'Active' :
      `Active · ~${Math.floor(minutes / 60)}h ${minutes % 60}m left`
  return <dl className="wechat-facts"><div><dt>Bound owner</dt><dd>{status.boundUserHint || 'Waiting for owner'}</dd></div>
    <div><dt>Context token</dt><dd>{text}</dd></div></dl>
}

function PreviewPanel() {
  return <section className="wb-editor wechat-panel" aria-labelledby="wechat-clawbot-heading" data-wechat-status={previewStatus.status}>
    <Header status={previewStatus} preview/>
    <Renewal status={previewStatus}/>
    <PushSettings status={previewStatus} disabled/>
  </section>
}

function LivePanel({ client }: { client: WorkbenchClient }) {
  const view = useSyncExternalStore(client.subscribe, client.snapshot)
  const [status, setStatus] = useState<WeChatStatus>()
  const [qr, setQr] = useState<QrPayload>()
  const [endpoint, setEndpoint] = useState<string>()
  const { run, busy, error, status: feedback } = useSystemAction()
  const available = view.status === 'connected'

  useEffect(() => {
    if (!available) return
    void run(async () => { setStatus(readWeChatStatus(await client.request('GET', '/api/wechat/status'))) })
  }, [client, run, available])
  useEffect(() => {
    if (!view.wechatStatus) return
    setStatus(view.wechatStatus)
    if (view.wechatStatus.status === 'connected' || view.wechatStatus.status === 'token_expired') setQr(undefined)
  }, [view.wechatStatus])

  useEffect(() => {
    if (!available || !qr?.qrSessionId || qr.status === 'confirmed' || qr.status === 'expired') return
    let obsolete = false
    let timer: number
    async function poll() {
      try {
        const remote = readWeChatQr(await client.request('GET', '/api/wechat/login/status'))
        if (obsolete) return
        setQr(active => {
          if (!active || active.qrSessionId !== qr?.qrSessionId) return active
          if (remote?.status === 'confirmed') return undefined
          return { ...active, status: remote?.status ?? active.status ?? 'waiting', message: remote?.message,
            qrUrl: remote?.qrUrl ?? active.qrUrl, qrImageDataUrl: remote?.qrImageDataUrl ?? active.qrImageDataUrl,
            expiresAt: remote?.expiresAt ?? active.expiresAt }
        })
        if (remote?.status === 'confirmed' || remote?.status === 'expired') return
      } catch {
        if (obsolete) return
        if (qr?.expiresAt && qr.expiresAt <= Date.now()) {
          setQr(active => active && { ...active, status: 'expired' })
          return
        }
      }
      timer = window.setTimeout(poll, 1600)
    }
    timer = window.setTimeout(poll, 1200)
    return () => { obsolete = true; window.clearTimeout(timer) }
  }, [client, available, qr?.qrSessionId, qr?.status, qr?.expiresAt])

  async function settings(patch: Partial<WeChatStatus>) {
    const result = await client.request('PATCH', '/api/wechat/settings', patch)
    const next = readWeChatStatus(result)
    if (next) setStatus(next)
  }

  if (!status && !available) return <section className="wb-editor wechat-panel" aria-labelledby="wechat-clawbot-heading">
    <Header/><p className="wb-muted">Select Local Bridge to manage ClawBot.</p>
  </section>
  const paired = status?.status === 'connected' || status?.status === 'token_expired' || !!status?.boundUserHint
  const waiting = qr && qr.status !== 'expired' && qr.status !== 'confirmed'
  return <section className="wb-editor wechat-panel" aria-labelledby="wechat-clawbot-heading" data-wechat-status={status?.status}>
    <Header status={status}/>
    {status?.status === 'token_expired' && <Renewal status={status}/>}
    {paired && status && <Freshness status={status}/>}
    {!paired && !waiting && <div className="wb-actions">
      <button type="button" className="wb-primary" disabled={!available || !status || busy} onClick={() => void run(async () => {
        const session = readWeChatQr(await client.request('POST', '/api/wechat/login/start', {}))
        if (!session?.qrSessionId) throw Error('The bridge did not return a pairing session.')
        if (session.status !== 'confirmed') setQr(session)
      })}>{qr?.status === 'expired' ? 'Get a new QR code' : 'Connect WeChat ClawBot'}</button>
    </div>}
    {waiting && qr && <div className="wechat-qr">
      <Suspense fallback={<p className="wb-muted" role="status">Preparing QR code…</p>}><WeChatQr value={qr}/></Suspense>
      <div><strong>{qr.status === 'scanned' ? 'Confirm in WeChat' : 'Scan with WeChat'}</strong>
        <p>WeChat → Me → Settings → Plugins → ClawBot</p>
      </div>
    </div>}
    {qr?.status === 'expired' && <p className="wb-muted" role="status">{qr.message || 'The QR code expired. Start a new pairing.'}</p>}
    {status && <>
      <label className="wb-inline-check"><input type="checkbox" checked={status.enabled} disabled={busy || !available}
        onChange={event => { const enabled = event.target.checked; void run(() => settings({ enabled })) }}/>Enable ClawBot</label>
      {paired && <PushSettings status={status} disabled={busy || !available} change={(key, value) => void run(() => settings({ [key]: value }))}/>}
    </>}
    {(paired || waiting) && <div className="wb-actions">
      {paired && <button type="button" disabled={busy || !available || status?.status !== 'connected' || !status.enabled}
        onClick={() => void run(async () => {
          const outcome = await client.request('POST', '/api/wechat/test', {}) as { ok?: boolean; status?: WeChatConnection }
          if (outcome.status === 'token_expired') return 'Send a message in WeChat to renew first.'
          return outcome.ok === false ? 'The test message could not be delivered.' : 'Test message sent.'
        })}>Send Test</button>}
      <button type="button" disabled={busy || !available} onClick={() => void run(async () => {
        const result = await client.request('POST', '/api/wechat/disconnect', {})
        setQr(undefined)
        setStatus(readWeChatStatus(result) ?? status)
        setEndpoint(undefined)
        return 'WeChat disconnected.'
      })}>{waiting ? 'Cancel pairing' : 'Disconnect'}</button>
    </div>}
    {status && !paired && !waiting && <details className="wechat-endpoint">
      <summary>iLink endpoint</summary>
      <form onSubmit={event => {
        event.preventDefault()
        void run(async () => {
          await settings({ baseUrl: endpoint?.trim() ?? status.baseUrl })
          setEndpoint(undefined)
          return 'iLink endpoint saved.'
        })
      }}><label>Base URL<input type="url" value={endpoint ?? status.baseUrl} maxLength={240} required
        disabled={busy || !available} onChange={event => setEndpoint(event.target.value)}/></label>
        <button type="submit" disabled={busy || !available || endpoint === undefined || endpoint.trim() === status.baseUrl}>Save endpoint</button>
      </form>
    </details>}
    <SystemFeedback error={error} status={feedback}/>
  </section>
}

export default function WeChatPanel({ client, preview }: { client: WorkbenchClient; preview: boolean }) {
  return preview ? <PreviewPanel/> : <LivePanel client={client}/>
}
