import { useEffect, useRef, useState } from 'react'
import { useDeskStore } from '../core/deskStore'
import { BRIEFING_AWAY_MINUTES } from '../core/attention/returnBriefing'
import { formatFocusCountdown, type AmbientLayer, type FocusStartOptions } from '../core/focusState'
import { bridgeHttpOrigin } from './phase7Client'
import { getTodayPlan } from './phase9Client'
import type { Todo } from './workbenchClient'
import './focusPopover.css'

const mixer: { layer: AmbientLayer; label: string }[] = [
  { layer: 'rain', label: 'Rain' }, { layer: 'brown', label: 'Brown Desk Hum' },
  { layer: 'tick', label: 'Soft Clock Tick' }, { layer: 'air', label: 'Warm Studio Air' },
]
const inactiveTodoStatuses = new Set(['done', 'complete', 'completed', 'cancelled', 'aborted', 'succeeded'])
const presetMinutes = [25, 45, 60]
type Link = { id: string; title: string; options: FocusStartOptions }

async function loadTodos(origin: string, signal: AbortSignal): Promise<Todo[]> {
  const response = await fetch(origin + '/api/workbench', {
    credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
  })
  if (!response.ok) throw new Error('Could not read Todos.')
  const { todos } = await response.json() as { todos?: Todo[] }
  return (todos ?? []).filter(todo => !todo.archived && !inactiveTodoStatuses.has(todo.status))
}

export default function FocusPopover({ onClose }: { onClose(): void }) {
  const focus = useDeskStore(state => state.focus)
  const focusError = useDeskStore(state => state.focusError)
  const dial = useDeskStore(state => state.focusDial)
  const mix = useDeskStore(state => state.ambientMix)
  const muted = useDeskStore(state => state.audioMuted)
  const briefingAwayMinutes = useDeskStore(state => state.briefingAwayMinutes)
  const endpoint = useDeskStore(state => state.dataSource !== 'mock' && state.activeSources.bridge && state.sourceConnections.bridge.status === 'connected' ? state.bridgeUrl : null)
  const heading = useRef<HTMLHeadingElement>(null)
  const [selectedLink, setSelectedLink] = useState('')
  const [choiceState, setChoiceState] = useState<{ blocks: Link[]; todos: Link[]; warning: string }>({ blocks: [], todos: [], warning: '' })
  const [busy, setBusy] = useState(false)
  const active = focus.phase !== 'idle'
  const canAdjust = !active || focus.phase === 'paused'
  const actions = useDeskStore.getState()

  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const origin = endpoint && bridgeHttpOrigin(endpoint)
    setSelectedLink('')
    setChoiceState({ blocks: [], todos: [], warning: '' })
    if (!origin || !endpoint) return
    const controller = new AbortController()
    void Promise.allSettled([getTodayPlan(endpoint), loadTodos(origin, controller.signal)]).then(([plan, todos]) => {
      if (controller.signal.aborted) return
      const blocks = plan.status === 'fulfilled' ? plan.value?.blocks ?? [] : []
      setChoiceState({
        blocks: blocks.filter(block => block.type !== 'fixed' && block.type !== 'break'
          && block.status !== 'completed' && block.status !== 'skipped').map(block => ({
          id: 'block:' + block.id, title: block.title,
          options: { label: block.title, linkedBlockId: block.id, linkedTodoId: block.todoId, courseCode: block.courseCode },
        })),
        todos: todos.status === 'fulfilled' ? todos.value.map(todo => ({
          id: 'todo:' + todo.id, title: todo.title,
          options: { label: todo.title, linkedTodoId: todo.id, courseCode: todo.course },
        })) : [],
        warning: plan.status === 'rejected' || todos.status === 'rejected' ? 'Some links could not be loaded.' : '',
      })
    })
    return () => controller.abort()
  }, [endpoint])

  async function act(action: () => Promise<void>) {
    setBusy(true)
    try { await action() } finally { setBusy(false) }
  }

  const readout = formatFocusCountdown(active ? focus.remainingSec : focus.focusDurationSec)
  const status = focus.phase === 'paused' ? 'Paused' : focus.phase === 'break' ? 'Break'
    : focus.phase === 'focus' ? 'In focus' : 'Ready'
  return <section id="focus-panel" className="hud-panel focus-popover" role="dialog" aria-labelledby="focus-title"
    onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose() } }}>
    <header className="focus-header">
      <h2 id="focus-title" ref={heading} tabIndex={-1}>Focus</h2>
      <button type="button" className="focus-close" aria-label="Close Focus" onClick={onClose}>×</button>
    </header>
    <div className="focus-display" data-phase={focus.phase}>
      <span className="focus-time">{readout}</span>
      <div className="focus-status"><strong>{status}</strong>
        {active && <span title={focus.label}>{focus.label}</span>}
        <span>{focus.completedRounds}/{focus.targetRounds} rounds</span>
      </div>
    </div>
    <div className="focus-controls">
      <div className="focus-presets" role="group" aria-label="Focus duration">
        {presetMinutes.map(minutes => <button key={minutes} type="button" disabled={!canAdjust || busy}
          aria-pressed={focus.focusDurationSec === minutes * 60} onClick={() => void act(() => actions.adjustFocus({ durationSec: minutes * 60 }))}>{minutes}m</button>)}
      </div>
      <div className="focus-transport">
        <button type="button" className="focus-primary" disabled={busy} onClick={() => void act(() => {
          if (focus.phase === 'paused') return actions.resumeFocus()
          if (active) return actions.pauseFocus()
          const link = [...choiceState.blocks, ...choiceState.todos].find(choice => choice.id === selectedLink)
          return actions.startFocus({ ...link?.options, durationSec: focus.focusDurationSec })
        })}>{focus.phase === 'paused' ? 'Resume' : active ? 'Pause' : 'Start'}</button>
        <button type="button" disabled={busy || !active && focus.completedRounds === 0}
          onClick={() => void act(actions.stopFocus)}>Reset</button>
      </div>
    </div>
    {endpoint && !active && <label className="focus-link">Link to
      <select value={selectedLink} onChange={event => setSelectedLink(event.target.value)}>
        <option value="">No linked task</option>
        {choiceState.blocks.length > 0 && <optgroup label="Today's Plan">
          {choiceState.blocks.map(link => <option key={link.id} value={link.id}>{link.title}</option>)}
        </optgroup>}
        {choiceState.todos.length > 0 && <optgroup label="Todos">
          {choiceState.todos.map(link => <option key={link.id} value={link.id}>{link.title}</option>)}
        </optgroup>}
      </select>
    </label>}
    {choiceState.warning && !active && <div className="focus-message" role="status">{choiceState.warning}</div>}
    {focusError && <div className="focus-message" role="alert">{focusError}</div>}
    <fieldset className="focus-mixer">
      <legend>Ambient mixer {muted && <small>· Muted</small>}</legend>
      {mixer.map(({ layer, label }) => <label key={layer}>
        <span>{label}</span>
        <input aria-label={label} type="range" min="0" max="100" step="1" value={Math.round(mix[layer] * 100)}
          onChange={event => actions.setAmbientLevel(layer, Number(event.target.value) / 100)} />
        <output>{Math.round(mix[layer] * 100)}%</output>
      </label>)}
    </fieldset>
    <div className="focus-options">
      <label><input type="checkbox" checked={dial} onChange={event => actions.setFocusDial(event.target.checked)} />
        Use deck dial for Focus</label>
      <label><input type="checkbox" disabled={busy} checked={focus.suppressNonUrgentAlerts}
        onChange={event => void act(() => actions.adjustFocus({ suppressNonUrgentAlerts: event.target.checked }))} />
        Auto-dim non-urgent alerts during Focus</label>
      <label>Briefing on return after
        <select value={briefingAwayMinutes} onChange={event => actions.setBriefingAwayMinutes(Number(event.target.value))}>
          {BRIEFING_AWAY_MINUTES.map(minutes => <option value={minutes} key={minutes}>{minutes} min</option>)}
        </select>
      </label>
    </div>
  </section>
}
