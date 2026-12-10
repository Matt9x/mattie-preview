import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { chooseTargetDirectory, isDesktopRuntime } from '../../platform/desktop'
import ExecutionTargetControl from '../ExecutionTargetControl'
import type { ExecutionSettings } from '../workbenchClient'
import { agentIds, agentProfiles, type AgentId, type CommsRoom, type CommsRoomInput } from './commsTypes'

const leadOptions: [CommsRoom['leadProvider'], string][] = [
  ['api', 'API'], ['claude', 'Claude CLI'], ['codex', 'Codex CLI'], ['heuristic', 'Heuristic'],
]
const editableAgents = agentIds.filter(agent => agent !== 'lead')
export const defaultGitSafety: CommsRoom['gitSafety'] = { autoBranch: true, blockMainCommit: true, blockPush: true }

export function MemberChoices({ members, onChange }: { members: AgentId[]; onChange(members: AgentId[]): void }) {
  return <fieldset className="comms-fields comms-members">
    <legend>Members</legend>
    <div>{editableAgents.map(agent => <label key={agent}><input type="checkbox" checked={members.includes(agent)}
      onChange={event => onChange(event.currentTarget.checked ? [...members, agent] : members.filter(member => member !== agent))}/>
      <span>{({claude:'Claude',codex:'Codex',zcode:'ZCode',dsh:'DSH',antigravity:'Antigravity'} as const)[agent] ?? agentProfiles[agent].name}</span>
    </label>)}</div>
  </fieldset>
}

export function WorkspaceField({ value, onChange, optional }: { value: string; onChange(value: string): void; optional?: boolean }) {
  const [error, setError] = useState('')
  const [browsing, setBrowsing] = useState(false)
  async function browse() {
    setBrowsing(true)
    setError('')
    try {
      const path = await chooseTargetDirectory()
      if (path) onChange(path)
    } catch (error) {
      setError(error instanceof Error ? error.message : 'The folder picker could not open.')
    } finally {
      setBrowsing(false)
    }
  }

  return <div className="comms-field">
    <label htmlFor="comms-workspace-path">Workspace Directory {optional && <span>(optional)</span>}</label>
    <div className="comms-field-line"><input id="comms-workspace-path" value={value} spellCheck={false} maxLength={4096}
      placeholder="Existing directory on the Bridge computer" onChange={event => onChange(event.currentTarget.value)}/>
      {isDesktopRuntime() && <button type="button" onClick={() => void browse()} disabled={browsing}>Browse…</button>}
    </div>
    {optional && <small>Leave blank for discussion. Set a folder for local CLI turns.</small>}
    {error && <p role="alert">{error}</p>}
  </div>
}

function SafetyFields({ value, onChange }: { value: CommsRoom['gitSafety']; onChange(value: CommsRoom['gitSafety']): void }) {
  const options = [['autoBranch', 'Auto-create a mattie/* branch'], ['blockMainCommit', 'Block commits on main or master'],
    ['blockPush', 'Block git push']] as const
  return <fieldset className="comms-fields comms-safety"><legend>Git safety</legend>
    {options.map(([key, label]) => <label key={key}><input type="checkbox" checked={value[key]}
      onChange={event => onChange({ ...value, [key]: event.currentTarget.checked })}/>{label}</label>)}
  </fieldset>
}

interface Props {
  room: CommsRoom
  defaultSnapshot?: boolean
  onClose(): void
  onSave(input: Partial<CommsRoomInput>): Promise<unknown>
  onDelete(): Promise<unknown>
}

export default function RoomSettingsPopover({ room, defaultSnapshot, onClose, onSave, onDelete }: Props) {
  const panel = useRef<HTMLElement>(null)
  const [name, setName] = useState(room.name)
  const [members, setMembers] = useState(room.members)
  const [maxTurns, setMaxTurns] = useState(room.maxTurns)
  const [leadProvider, setLeadProvider] = useState(room.leadProvider)
  const [workspaceDir, setWorkspaceDir] = useState(room.workspaceDir ?? '')
  const [execution, setExecution] = useState<ExecutionSettings>({ executionTarget: room.executionTarget, snapshotBeforeRun: room.snapshotBeforeRun })
  const [gitSafety, setGitSafety] = useState(room.roomType === 'workspace' ? room.gitSafety : defaultGitSafety)
  const [pinned, setPinned] = useState(room.pinned)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const canSetWorkspace = room.roomType === 'workspace' || (room.kind === 'dm' && !room.members.includes('lead'))
  const deletable = !room.builtIn && !room.activeRunId

  useLayoutEffect(() => {
    const trigger = document.activeElement
    panel.current?.focus()
    return () => { if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus() }
  }, [])

  async function act(operation: () => Promise<unknown>, close = true) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await operation()
      if (close) onClose()
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Room settings could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  function save(event: FormEvent) {
    event.preventDefault()
    if (!name.trim() || !members.length) return
    void act(() => onSave({ name: name.trim(), ...(room.kind === 'group' && { members, leadProvider, maxTurns }), pinned,
      ...(canSetWorkspace && { workspaceDir: workspaceDir.trim() || null, gitSafety }),
      ...((room.kind === 'group' ? room.roomType === 'workspace' : canSetWorkspace && !!workspaceDir.trim()) && execution) }))
  }

  return <>
    <button type="button" className="comms-popover-scrim" aria-hidden="true" tabIndex={-1} onClick={onClose}/>
    <section ref={panel} id="comms-room-settings" className="comms-settings-popover comms-settings-panel" tabIndex={-1}
      aria-labelledby="comms-settings-heading">
      <header><h4 id="comms-settings-heading">Room Settings</h4><button type="button" aria-label="Close room settings" onClick={onClose}>×</button></header>
      <form onSubmit={save}>
        <fieldset className="comms-settings-body" disabled={busy}>
          <label className="comms-field">Room name<input value={name} onChange={event => setName(event.currentTarget.value)} maxLength={80} required/></label>
          {room.kind === 'group' && <>
            <fieldset className="comms-fields"><legend>Coordination mode</legend>
              <div className="comms-mode-switch">
                <button type="button" aria-pressed={!room.leadEnabled} disabled={!!room.activeRunId}
                  onClick={() => { if (room.leadEnabled) void act(() => onSave({ leadEnabled: false }), false) }}>
                  <strong>Mode A</strong><span>Manual @Mention</span></button>
                <button type="button" aria-pressed={room.leadEnabled} disabled={!!room.activeRunId}
                  onClick={() => { if (!room.leadEnabled) void act(() => onSave({ leadEnabled: true }), false) }}>
                  <strong>Mode B</strong><span>Lead Coordinator (Grok Bot)</span></button>
              </div>
            </fieldset>
            {room.leadEnabled && <div className="comms-room-limits">
              <div className="comms-field"><label htmlFor="comms-max-turns">Max Turns</label>
                <div className="comms-stepper">
                  <button type="button" aria-label="Decrease max turns" disabled={maxTurns <= 1} onClick={() => setMaxTurns(maxTurns - 1)}>−</button>
                  <input id="comms-max-turns" type="number" min={1} max={8} value={maxTurns} required
                    onChange={event => setMaxTurns(Math.max(1, Math.min(8, Number(event.currentTarget.value) || 1)))}/>
                  <button type="button" aria-label="Increase max turns" disabled={maxTurns >= 8} onClick={() => setMaxTurns(maxTurns + 1)}>+</button>
                </div>
              </div>
              <label className="comms-field">Lead Brain<select value={leadProvider} onChange={event => setLeadProvider(event.currentTarget.value as CommsRoom['leadProvider'])}>
                {leadOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select></label>
            </div>}
            <MemberChoices members={members} onChange={setMembers}/>
          </>}
          {canSetWorkspace && <>
            <WorkspaceField value={workspaceDir} onChange={setWorkspaceDir} optional={room.kind === 'dm'}/>
            {(room.kind === 'group' || workspaceDir.trim()) && <ExecutionTargetControl value={execution} onChange={setExecution} defaultSnapshot={defaultSnapshot}/>}
            {(room.kind === 'group' || workspaceDir.trim()) && <SafetyFields value={gitSafety} onChange={setGitSafety}/>}
          </>}
          {room.kind === 'group' && <label className="comms-check-field"><input type="checkbox" checked={pinned} onChange={event => setPinned(event.currentTarget.checked)}/>Pin room</label>}
        </fieldset>
        {error && <p role="alert" className="comms-form-error">{error}</p>}
        {confirmDelete ? <div className="comms-delete-confirm" role="alert">
          <p>Delete {room.name} and its conversation history?</p>
          <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>Keep room</button>
          <button type="button" className="comms-delete" disabled={busy || !deletable} onClick={() => void act(onDelete)}>Delete room</button>
        </div> : <footer>
          {deletable && <button type="button" className="comms-delete" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete room…</button>}
          <button type="submit" className="comms-primary" disabled={busy || !name.trim() || !members.length}>Save changes</button>
        </footer>}
      </form>
    </section>
  </>
}
