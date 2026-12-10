import { useEffect, useRef, useState } from 'react'
import type { AttentionContractPatch, AttentionPosture } from '../core/attention/attentionContract'
import { useShowcasePresentation } from '../core/adapters/showcasePresentation'
import { useDeskStore } from '../core/deskStore'
import { enterPeripheralMode, isDesktopRuntime } from '../platform/desktop'
import './attentionContractPopover.css'

const policies: Record<AttentionPosture, string> = {
  deep_work: 'Only critical decisions break through.',
  co_pilot: 'Approvals reach you as they arrive.',
  away: 'The desk stays quiet. Eligible approvals go to WeChat when connected.',
}

export default function AttentionContractPopover({ labels, onClose }: {
  labels: Record<AttentionPosture, string>; onClose(): void
}) {
  const contract = useDeskStore(state => state.attentionContract)
  const act = useShowcasePresentation(state => state.act)
  const demoPosture = useDeskStore(state => state.dataSource === 'mock') && act !== 'idle' && act !== 'noise'
  const posture = demoPosture ? 'deep_work' : contract.posture
  const [note, setNote] = useState(contract.focusNote)
  const [error, setError] = useState('')
  const [switching, setSwitching] = useState(false)
  const revision = useRef(0)
  const desktop = isDesktopRuntime()

  useEffect(() => setNote(contract.focusNote), [contract.focusNote])

  async function save(patch: AttentionContractPatch) {
    const id = ++revision.current
    setError('')
    try {
      const state = useDeskStore.getState()
      if (patch.posture && demoPosture && state.demoRunning) state.toggleDemo()
      await state.saveAttentionContract(patch)
    } catch (error) {
      if (id === revision.current) setError(error instanceof Error ? error.message : 'Could not save the attention contract.')
    }
  }

  async function enterStrip() {
    setError('')
    setSwitching(true)
    try {
      if (desktop) await enterPeripheralMode()
      else useDeskStore.getState().setPeripheralMode(true)
      onClose()
    } catch {
      setError('Could not open the Peripheral Strip.')
      setSwitching(false)
    }
  }

  return <section id="attention-contract-panel" className="attention-contract-panel hud-panel" role="dialog" aria-label="Attention contract"
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }}>
    <div className="attention-postures" role="group" aria-label="Attention posture">
      {(Object.keys(labels) as AttentionPosture[]).map(value => <button key={value} type="button"
        aria-pressed={posture === value} onClick={() => { if (posture !== value) void save({ posture: value }) }}>{labels[value]}</button>)}
    </div>
    <p className="attention-policy">{policies[posture]}</p>
    <form onSubmit={event => { event.preventDefault(); void save({ focusNote: note }) }}>
      <label htmlFor="attention-focus-note">Current focus (optional)</label>
      <input id="attention-focus-note" value={note} maxLength={200} onChange={event => setNote(event.target.value)}
        placeholder="e.g. Writing paper section 3 — press Enter to save" />
    </form>
    <div className="attention-toggles">
      <label><input type="checkbox" checked={contract.autoDeepWorkOnFocus}
        onChange={event => void save({ autoDeepWorkOnFocus: event.target.checked })} />Auto Deep Work during Focus</label>
      <label><input type="checkbox" checked={contract.cameraGlideOnIntervention}
        onChange={event => void save({ cameraGlideOnIntervention: event.target.checked })} />Camera glide on Intervention</label>
    </div>
    <button type="button" className="attention-peripheral" disabled={switching} onClick={() => { void enterStrip() }}>
      {desktop ? 'Switch to Peripheral Strip' : 'Preview Peripheral Strip'} <span aria-hidden="true">↗</span>
    </button>
    {error && <p className="attention-save-error" role="alert">{error}</p>}
  </section>
}
