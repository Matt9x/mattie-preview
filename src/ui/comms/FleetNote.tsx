import { useLayoutEffect, useRef, useState } from 'react'

interface Props {
  path: string
  note?: string
  onSave(note: string): Promise<void>
  onClose(): void
}

export default function FleetNote({ path, note, onSave, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [text, setText] = useState(note ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => node?.close()
  }, [])
  async function save() {
    if (busy) return
    setBusy(true)
    try {
      await onSave(text.trim())
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the note.')
      setBusy(false)
    }
  }
  return <dialog className="fleet-note" ref={dialog} aria-labelledby="fleet-note-title"
    onCancel={e => { e.preventDefault(); if (!busy) onClose() }}>
    <form onSubmit={e => { e.preventDefault(); void save() }}>
      <h3 id="fleet-note-title">Review note</h3>
      <code>{path}</code>
      <label>What needs a second look?
        <textarea autoFocus value={text} onChange={e=>setText(e.target.value)} rows={5} maxLength={800} disabled={busy}/>
      </label>
      <p>The note stays with this review. Draft a follow-up to share it with an agent.</p>
      {error && <p role="alert" className="fleet-warning">{error}</p>}
      <div className="fleet-actions">
        <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="comms-primary" disabled={busy || text.trim() === (note ?? '')}>
          {text.trim() || !note ? 'Save note' : 'Remove note'}
        </button>
      </div>
    </form>
  </dialog>
}
