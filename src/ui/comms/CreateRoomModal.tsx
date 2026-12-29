import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { AgentId, CommsRoomInput } from './commsTypes'
import { defaultGitSafety, MemberChoices, WorkspaceField } from './RoomSettingsPopover'

interface Props {
  workspace?: boolean
  onClose(): void
  onCreate(input: CommsRoomInput): Promise<unknown>
}

export default function CreateRoomModal({ onClose, onCreate, workspace }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [roomType, setRoomType] = useState<CommsRoomInput['roomType']>(workspace ? 'workspace' : 'discussion')
  const [members, setMembers] = useState<AgentId[]>(['claude', 'codex'])
  const [workspaceDir, setWorkspaceDir] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useLayoutEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => node?.close()
  }, [])

  async function create(event: FormEvent) {
    event.preventDefault()
    if (!name.trim() || !members.length || busy) return
    setBusy(true)
    setError('')
    try {
      await onCreate({ name: name.trim(), description: description.trim(), roomType, members,
        ...(roomType === 'workspace' && { workspaceDir: workspaceDir.trim() || null, gitSafety: defaultGitSafety }) })
      onClose()
    } catch (error) {
      setError(error instanceof Error ? error.message : 'The group could not be created.')
    } finally {
      setBusy(false)
    }
  }

  return <dialog className="comms-create-dialog comms-settings-panel" ref={dialog} aria-labelledby="comms-create-heading" onCancel={event => {
    event.preventDefault()
    if (!busy) onClose()
  }}>
    <header><h4 id="comms-create-heading">New Group</h4><button type="button" aria-label="Close new group" disabled={busy} onClick={onClose}>×</button></header>
    <form onSubmit={event => void create(event)}>
      <fieldset className="comms-settings-body" disabled={busy}>
        <label className="comms-field">Group name<input value={name} onChange={event => setName(event.currentTarget.value)} placeholder="e.g. release-review" maxLength={80} required autoFocus/></label>
        <label className="comms-field">Description <span>(optional)</span><input value={description} onChange={event => setDescription(event.currentTarget.value)} maxLength={300}/></label>
        <fieldset className="comms-fields"><legend>Room type</legend>
          <div className="comms-mode-switch">
            <button type="button" aria-pressed={roomType === 'discussion'} onClick={() => setRoomType('discussion')}><strong>Discussion</strong><span>Conversation and planning</span></button>
            <button type="button" aria-pressed={roomType === 'workspace'} onClick={() => setRoomType('workspace')}><strong>Workspace</strong><span>Run local CLI agents in a folder</span></button>
          </div>
        </fieldset>
        <MemberChoices members={members} onChange={setMembers}/>
        {roomType === 'workspace' && <WorkspaceField value={workspaceDir} onChange={setWorkspaceDir}/>}
      </fieldset>
      {error && <p role="alert" className="comms-form-error">{error}</p>}
      <footer><button type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="comms-primary" disabled={busy || !name.trim() || !members.length}>Create group</button></footer>
    </form>
  </dialog>
}
