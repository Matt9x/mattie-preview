import { useCallback, useRef, useState } from 'react'
import { chooseTargetDirectory, isDesktopRuntime } from '../../platform/desktop'

export function useSystemAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const pending = useRef(false)
  const run = useCallback(async (operation: () => Promise<string | void>) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    setStatus('')
    try {
      const message = await operation()
      if (message) setStatus(message)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The bridge could not complete this request.')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [])
  return { busy, error, status, run }
}

export function SystemFeedback({ error, status }: { error: string; status: string }) {
  return <>{error && <p className="wb-error" role="alert">{error}</p>}
    {status && <p className="wb-muted" role="status">{status}</p>}</>
}

export function FolderField({ label, value, onChange, placeholder }: {
  label: string; value: string; onChange(path: string): void; placeholder?: string
}) {
  const { busy, error, run } = useSystemAction()
  return <div className="wb-folder-field">
    <label>{label}<input value={value} placeholder={placeholder} spellCheck={false} onChange={e => onChange(e.target.value)}/></label>
    {isDesktopRuntime() && <button type="button" disabled={busy} aria-label={'Browse for ' + label.toLowerCase()} onClick={() => void run(async () => {
      const path = await chooseTargetDirectory()
      if (path) onChange(path)
    })}>Browse…</button>}
    {error && <p role="alert" className="wb-error">{error}</p>}
  </div>
}

export function dateLabel(value?: string | number | null) {
  if (value == null || value === '') return '—'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : '—'
}
