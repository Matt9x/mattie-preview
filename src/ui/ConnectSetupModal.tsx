import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { applyDeskEvent, useDeskStore } from '../core/deskStore'
import { bridgeHttpOrigin } from './phase7Client'
import { WorkbenchClient } from './workbenchClient'
import './connectSetup.css'

const sources = {
  bridge: 'Local Bridge', claudeCode: 'Claude Code Hooks', t3Serve: 'T3 Serve', eventApi: 'Universal Event API',
} as const
type Source = keyof typeof sources
const sourceKeys = Object.keys(sources) as Source[]
const statuses = {
  ready: 'Ready', offline: 'Offline', unconfigured: 'Not configured', installed: 'Installed',
  outdated: 'Update available', missing: 'Not found', disabled: 'Disabled', unreadable: 'Unavailable',
} as const
const t3Statuses = {
  idle: 'Checking…', connecting: 'Checking…', connected: statuses.ready,
  reconnecting: statuses.offline, error: statuses.offline,
} as const
type Detection = Partial<Record<Source, keyof typeof statuses>>
const notConnected = () => 'idle' as const
const emptySubscribe = () => () => {}
const connectCommand = 'npm run mattie:connect'

function readDetection(value: unknown): Detection {
  if (!value || typeof value !== 'object') throw new Error('No source report was returned.')
  const report = value as Record<string, unknown>
  const rows: Detection = {}
  for (const source of sourceKeys) {
    const status = report[source]
    if (typeof status === 'string' && Object.hasOwn(statuses, status)) rows[source] = status as keyof typeof statuses
  }
  return rows
}

function CopyCommand({ command, label }: { command: string; label: string }) {
  const code = useRef<HTMLElement>(null)
  const [feedback, setFeedback] = useState('Copy')
  return <div className="connect-setup-command">
    <code ref={code}>{command}</code>
    <button type="button" aria-label={'Copy ' + label} onClick={async () => {
      try {
        await navigator.clipboard.writeText(command)
        setFeedback('Copied')
      } catch {
        const selection = window.getSelection()
        if (!code.current || !selection) return
        const range = document.createRange()
        range.selectNodeContents(code.current)
        selection.removeAllRanges()
        selection.addRange(range)
        setFeedback('Selected')
      }
    }}>{feedback}</button>
  </div>
}

export default function ConnectSetupModal({ onClose }: { onClose(): void }) {
  const mock = useDeskStore(state => state.dataSource === 'mock')
  const endpoint = useDeskStore(state => state.bridgeUrl)
  const demoRunning = useDeskStore(state => state.demoRunning)
  const bridgeEnabled = useDeskStore(state => state.activeSources.bridge)
  const t3Enabled = useDeskStore(state => state.activeSources.t3)
  const t3Connection = useDeskStore(state => state.sourceConnections.t3.status)
  const focusInProgress = useDeskStore(state => state.focus.phase !== 'idle')
  const enablesBridge = !mock && !bridgeEnabled && !t3Enabled && !focusInProgress
  const client = useMemo(() => mock ? null : new WorkbenchClient(endpoint), [endpoint, mock])
  const connection = useSyncExternalStore(client?.subscribe ?? emptySubscribe,
    client ? () => client.snapshot().status : notConnected)
  const [detection, setDetection] = useState<Detection>({})
  const [detectionError, setDetectionError] = useState(false)
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const origin = bridgeHttpOrigin(endpoint) ?? 'http://127.0.0.1:4190'
  const curl = `curl --json '{"source":"custom","sessionId":"hello-1","project":"Local project","provider":"Local","type":"progress","summary":"Agent connected"}' -H "Authorization: Bearer $MATTIE_INGEST_TOKEN" ${origin}/api/intake/event`

  useEffect(() => {
    dialog.current?.showModal()
    title.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    client?.connect()
    return () => client?.disconnect()
  }, [client])
  useEffect(() => {
    if (!client || connection !== 'connected') return
    let current = true
    setDetectionError(false)
    setDetection({})
    void client.request('GET', '/api/connect/detect').then(readDetection).then(value => {
      if (current) setDetection(value)
    }).catch(() => { if (current) setDetectionError(true) })
    return () => { current = false }
  }, [client, connection])

  async function sendTest() {
    setSending(true)
    setMessage('')
    try {
      const desk = useDeskStore.getState()
      if (mock && desk.dataSource === 'mock') {
        applyDeskEvent({ type: 'slot.updated', slotIndex: 0, patch: { id: 'showcase-connect-test', name: 'Connection test',
          provider: 'Local', status: 'COMPLETED', progress: 1, taskLabel: 'Connection test', lastLog: 'Showcase test event received.' } })
        setMessage('Showcase test event received on Slot 01.')
        return
      }
      if (!client || desk.dataSource === 'mock') return
      const result = await client.request('POST', '/api/connect/test-ping') as { ok?: boolean; slotIndex?: number; queued?: boolean } | null
      if (result?.ok !== true) throw new Error('The Local Bridge did not confirm receipt.')
      const current = useDeskStore.getState()
      if (!current.activeSources.bridge) {
        if (enablesBridge && current.dataSource !== 'mock' && !current.activeSources.t3 && current.focus.phase === 'idle') {
          current.setLiveSource('bridge', true)
        } else {
          setMessage('Local Bridge received the test. Enable Local Bridge to see events on the desk.')
          return
        }
      }
      setMessage(result.queued ? 'Test event received. All desk slots are busy.' : typeof result.slotIndex === 'number'
        ? `Test event received on Slot ${String(result.slotIndex + 1).padStart(2, '0')}.` : 'Test event received by the Local Bridge.')
    } catch { setMessage('Could not verify the desk. Check that the Local Bridge is running.') }
    finally { setSending(false) }
  }

  return <dialog ref={dialog} className="connect-setup" aria-labelledby="connect-setup-title"
    onClick={event => { if (event.target === event.currentTarget) onClose() }}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); onClose() }}>
    <div className="connect-setup-sheet">
      <header className="connect-setup-header">
        <h2 id="connect-setup-title" ref={title} tabIndex={-1}>60-Second Connect</h2>
        <button type="button" className="connect-setup-close" aria-label="Close setup" onClick={onClose}>×</button>
      </header>
      <ol className="connect-setup-steps">
        <li>
          <h3>Detected Sources</h3>
          <dl className="connect-setup-sources">
            {sourceKeys.map(source => {
              const state = connection === 'connected' ? detection[source] : undefined
              const fallback = detectionError || connection === 'error' || connection === 'reconnecting' ? 'Unavailable' : 'Checking…'
              const label = mock ? 'Preview' : source === 't3Serve' && t3Enabled ? t3Statuses[t3Connection] : state ? statuses[state] : fallback
              return <div key={source}><dt>{sources[source]}</dt><dd data-ready={label === statuses.ready || label === statuses.installed}>
                {label}
              </dd></div>
            })}
          </dl>
        </li>
        <li>
          <h3>Connect in 1 Command</h3>
          <CopyCommand command={connectCommand} label="setup command" />
          <details><summary>Custom agents with curl</summary><CopyCommand command={curl} label="curl example" /></details>
        </li>
        <li>
          <h3>Verify Desk</h3>
          <div className="connect-setup-verify">
            <button type="button" disabled={sending || (mock ? demoRunning : connection !== 'connected')}
              aria-describedby={enablesBridge ? 'connect-setup-enables-bridge' : undefined}
              onClick={() => { void sendTest() }}>{sending ? 'Sending…' : 'Send Test Event'}</button>
            {enablesBridge && <span id="connect-setup-enables-bridge">Also enables Local Bridge.</span>}
            {message && <span role="status">{message}</span>}
          </div>
        </li>
      </ol>
    </div>
  </dialog>
}
