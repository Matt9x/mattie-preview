import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useDeskStore } from '../core/deskStore'
import type { LiveSource } from '../core/types'
import { getDesktopRuntimeStatus, isDesktopRuntime, setTrayBehavior } from '../platform/desktop'

const sources: { mode: LiveSource; label: string }[] = [
  { mode: 'bridge', label: 'Local Bridge' },
  { mode: 't3', label: 'T3 Serve' },
]

function originOf(value: string) {
  try { return new URL(value).origin } catch { return null }
}

function EndpointForm({ mode, enabled }: { mode: LiveSource; enabled: boolean }) {
  const endpoint = useDeskStore(s => mode === 'bridge' ? s.bridgeUrl : s.t3Url)
  const token = useDeskStore(s => s.t3Token)
  const connectionError = useDeskStore(s => s.sourceConnections[mode].error)
  const [url, setUrl] = useState(endpoint)
  const [tokenDraft, setTokenDraft] = useState(token)
  const [message, setMessage] = useState('')
  const [copyLabel, setCopyLabel] = useState('Copy')
  const command = mode === 'bridge' ? 'npm run bridge' : 't3 serve'
  const hint = useRef<HTMLElement>(null)

  function reconnect(event: FormEvent) {
    event.preventDefault()
    try {
      const address = new URL(url.trim())
      if (!['ws:', 'wss:'].includes(address.protocol) || !address.hostname) throw new Error()
    } catch {
      setMessage('Enter a WebSocket URL starting with ws:// or wss://.')
      return
    }
    setMessage('')
    const options = mode === 'bridge' ? { bridgeUrl: url.trim() } : { t3Url: url.trim(), t3Token: tokenDraft.trim() }
    useDeskStore.getState().reconnect(options, mode)
  }

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command)
      setCopyLabel('Copied')
    } catch {
      // A selected command also works on insecure origins where the Clipboard API is unavailable.
      const selection = window.getSelection()
      if (hint.current && selection) {
        const range = document.createRange()
        range.selectNodeContents(hint.current)
        selection.removeAllRanges()
        selection.addRange(range)
        setCopyLabel('Selected')
      }
    }
  }

  return <form className="connection-form" onSubmit={reconnect}>
    <label>WebSocket endpoint
      <input aria-label="WebSocket endpoint" value={url} onChange={event => {
          const next = event.target.value
          if (mode === 't3' && originOf(url) !== originOf(next)) setTokenDraft('')
          setUrl(next)
          setMessage('')
        }}
        spellCheck={false} autoCapitalize="none" autoComplete="off" required />
    </label>
    {mode === 't3' && <label>Access token <span>(optional)</span>
      <input aria-label="Access token (optional)" type="password" value={tokenDraft} autoComplete="off" spellCheck={false}
        onChange={event => setTokenDraft(event.target.value)} />
    </label>}
    <div className="connection-row connection-save">
      <button className="connection-action" type="submit">{enabled ? 'Reconnect' : 'Save endpoint'}</button>
    </div>
    {(message || connectionError) && <p className="connection-error" role="alert">{message || connectionError}</p>}
    <div className="connection-command">
      <code ref={hint}>{command}</code>
      <button type="button" aria-label={'Copy command ' + command} onClick={copyCommand}>{copyLabel}</button>
    </div>
  </form>
}

export type DesktopSetting = 'alwaysOnTop' | 'compactMode' | 'notificationsEnabled'
const desktopSettings: { key: DesktopSetting; label: string }[] = [
  { key: 'alwaysOnTop', label: 'Always on Top' }, { key: 'compactMode', label: 'Compact Corner Mode' },
  { key: 'notificationsEnabled', label: 'OS Notifications' },
]

function TrayPreference() {
  const [minimize, setMinimize] = useState(true)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void getDesktopRuntimeStatus().then(status => {
      if (active && status) { setMinimize(status.minimizeToTray); setBusy(false) }
    }, () => { if (active) setError('Tray settings could not be loaded.') })
    return () => { active = false }
  }, [])
  return <>
    <button type="button" role="switch" aria-checked={minimize} disabled={busy} onClick={async () => {
      const next = !minimize
      setBusy(true)
      setError('')
      try { await setTrayBehavior(next); setMinimize(next) }
      catch { setError('Tray settings could not be saved.') }
      finally { setBusy(false) }
    }}><span>Close to Tray</span><i aria-hidden="true" /></button>
    {error && <p className="connection-error" role="alert">{error}</p>}
  </>
}

export default function ConnectionPopover({ onClose, onSetup, onDesktopToggle, desktopBusy }: {
  onClose: () => void; onSetup: () => void; onDesktopToggle: (setting: DesktopSetting) => void; desktopBusy: boolean; statusLabel: string
}) {
  const mode = useDeskStore(s => s.dataSource)
  const activeSources = useDeskStore(s => s.activeSources)
  const connections = useDeskStore(s => s.sourceConnections)
  const slots = useDeskStore(s => s.slots)
  const [configuring, setConfiguring] = useState<LiveSource>()
  const pin = useDeskStore(s => s.alwaysOnTop)
  const compact = useDeskStore(s => s.compactMode)
  const notifications = useDeskStore(s => s.notificationsEnabled)
  const providers = useDeskStore(s => s.activeProviders)
  const settings = { alwaysOnTop: pin, compactMode: compact, notificationsEnabled: notifications }
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => { title.current?.focus({ preventScroll: true }) }, [])

  return <section id="connection-panel" className="hud-panel connection-panel" role="dialog" aria-labelledby="connection-title"
    onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); onClose() } }}>
    <header>
      <h2 id="connection-title" ref={title} tabIndex={-1}>Connection &amp; mode</h2>
      <button className="hud-icon-button" aria-label="Close connection settings" onClick={onClose}>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m3 3 10 10M13 3 3 13" /></svg>
      </button>
    </header>
    <div className="source-switcher" role="group" aria-label="Data source">
      <button type="button" aria-pressed={mode === 'mock'} onClick={() => useDeskStore.getState().setDataSource('mock')}>Showcase</button>
      <button type="button" aria-pressed={mode !== 'mock'} onClick={() => useDeskStore.getState().setLiveMode()}>Live Desk</button>
    </div>
    {mode !== 'mock' && <div className="connection-sources">
      {sources.map(({ mode: source, label }) => {
        const enabled = activeSources[source]
        const { status } = connections[source]
        const count = slots.filter(slot => slot.source === source).length
        const labelStatus = !enabled || status === 'idle' || status === 'connecting' ? 'Standby' :
          status === 'connected' ? 'Connected' : 'Offline'
        return <div className="connection-source" key={source}>
          <div className="connection-source-row">
            <button className="connection-source-switch" type="button" role="switch" aria-label={label} aria-checked={enabled}
              onClick={() => useDeskStore.getState().setLiveSource(source, !enabled)}><i aria-hidden="true" /><span>{label}</span></button>
            <span className="connection-status" role="status" aria-label={label + ': ' + labelStatus + ', ' + count + ' active slots'}>
              <i data-connection={status} aria-hidden="true" />{labelStatus}<span aria-hidden="true">·</span>{count} slots
            </span>
            <button className="connection-configure" aria-expanded={configuring === source} type="button"
              aria-label={'Configure ' + label} onClick={() => setConfiguring(configuring === source ? undefined : source)}>Endpoint</button>
          </div>
          {configuring === source && <EndpointForm mode={source} enabled={enabled} />}
        </div>
      })}
    </div>}
    {mode !== 'mock' && activeSources.bridge && providers.length > 0 && <p className="bridge-providers" aria-label="Active providers">
      {providers.join(' · ')}
    </p>}
    <button type="button" className="connection-setup-entry" aria-haspopup="dialog"
      onClick={onSetup}>Setup <span aria-hidden="true">↗</span></button>
    {isDesktopRuntime() && <section className="desktop-settings" aria-labelledby="desktop-settings-title">
      <h3 id="desktop-settings-title" className="hud-caption">Desktop</h3>
      {desktopSettings.map(({ key, label }) => <button key={key} type="button" role="switch" aria-checked={settings[key]}
        disabled={desktopBusy} onClick={() => onDesktopToggle(key)}><span>{label}</span><i aria-hidden="true" /></button>)}
      <TrayPreference/>
    </section>}
  </section>
}
