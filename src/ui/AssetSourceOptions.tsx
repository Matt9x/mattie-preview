import { useAssetStore } from '../scene/assets/assetStore'
import type { AssetMode } from '../scene/assets/assetTypes'

const choices: readonly { mode: AssetMode; label: string }[] = [
  { mode: 'auto', label: 'Auto (GLB)' },
  { mode: 'procedural', label: 'Procedural' },
]

export default function AssetSourceOptions({ close }: { close: () => void }) {
  const visible = useAssetStore(state => state.modeVisible)
  const mode = useAssetStore(state => state.mode)
  const setMode = useAssetStore(state => state.setMode)
  if (!visible) return null
  return <div className="hud-menu-section" role="group" aria-label="Asset source">
    <div className="hud-caption hud-menu-caption">Asset source</div>
    {choices.map(choice => <button type="button" key={choice.mode} role="menuitemradio"
      aria-checked={choice.mode === mode} tabIndex={-1}
      onClick={() => { setMode(choice.mode); close() }}>
      {choice.label}
      {choice.mode === mode && <span aria-hidden="true">✓</span>}
    </button>)}
  </div>
}
