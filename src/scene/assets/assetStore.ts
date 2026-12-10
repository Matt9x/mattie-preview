import { create } from 'zustand'
import { propIds, type AssetMode, type ManifestEntry, type PropId } from './assetTypes'

export type AssetStatus = { state: 'procedural' | 'loading' | 'ready' | 'fallback'; detail?: string; warnings?: readonly string[] }
type Manifest = Readonly<Record<PropId, ManifestEntry>>

export function isProceduralAssetOverride(search: string) {
  return new URLSearchParams(search).get('assets') === 'procedural'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

export function parseAssetManifest(input: unknown): Manifest {
  const manifest = record(input)
  const props = record(manifest?.props)
  if (manifest?.schemaVersion !== 1 || !props || Object.keys(props).length !== propIds.length) {
    throw new Error('Expected model manifest schema 1 and an entry for each desk prop.')
  }
  return Object.fromEntries(propIds.map(id => {
    const prop = record(props[id])
    if (!prop || typeof prop.enabled !== 'boolean' || prop.file !== id + '.glb' ||
      typeof prop.version !== 'number' || !Number.isSafeInteger(prop.version) || prop.version < 1 ||
      typeof prop.aoIntensity !== 'number' || !Number.isFinite(prop.aoIntensity) || prop.aoIntensity < 0 || prop.aoIntensity > 1) {
      throw new Error('Invalid manifest entry for ' + id + '.')
    }
    const { enabled, file, version, aoIntensity } = prop
    return [id, { enabled, file, version, aoIntensity }]
  })) as Record<PropId, ManifestEntry>
}

export function shouldLoadAsset(entry: ManifestEntry | undefined, mode: AssetMode) {
  return mode === 'auto' && entry?.enabled === true
}

const queryOverride = typeof window !== 'undefined' && isProceduralAssetOverride(window.location.search)

export const useAssetStore = create<{
  mode: AssetMode
  modeVisible: boolean
  manifest?: Manifest
  manifestError?: string
  statuses: Readonly<Partial<Record<PropId, AssetStatus>>>
  sceneRevision: number
  setMode: (mode: AssetMode) => void
  setStatus: (id: PropId, status: AssetStatus) => void
  invalidateInspection: () => void
}>(set => ({
  mode: queryOverride ? 'procedural' : 'auto',
  modeVisible: queryOverride,
  statuses: {},
  sceneRevision: 0,
  setMode: mode => {
    if (mode === 'auto' && typeof window !== 'undefined' && isProceduralAssetOverride(window.location.search)) {
      const url = new URL(window.location.href)
      url.searchParams.delete('assets')
      window.history.replaceState(window.history.state, '', url)
    }
    set({ mode })
  },
  setStatus: (id, status) => set(state => ({ statuses: { ...state.statuses, [id]: status } })),
  invalidateInspection: () => set(state => ({ sceneRevision: state.sceneRevision + 1 })),
}))

export function assetModelUrl(file: string, version?: number) {
  const base = import.meta.env?.BASE_URL ?? './'
  const url = new URL(base + 'models/' + file, document.baseURI)
  if (version !== undefined) url.searchParams.set('v', String(version))
  return url.href
}

let manifestRequest: Promise<void> | undefined

export function ensureAssetManifest() {
  manifestRequest ??= fetch(assetModelUrl('manifest.json'), { cache: 'no-cache', credentials: 'same-origin' })
    .then(async response => {
      if (!response.ok) throw new Error('manifest returned HTTP ' + response.status)
      const manifest = parseAssetManifest(await response.json())
      useAssetStore.setState({
        manifest,
        modeVisible: queryOverride || Object.values(manifest).some(entry => entry.enabled),
        statuses: Object.fromEntries(propIds.map(id => [id, { state: 'procedural' }])),
      })
    })
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      useAssetStore.setState({ manifestError: message })
      console.warn('[Mattie Assets] Using procedural props: ' + message)
    })
  return manifestRequest
}
