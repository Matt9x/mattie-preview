import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { assetModelUrl, ensureAssetManifest, shouldLoadAsset, useAssetStore } from './assetStore'
import type { LoadedProp } from './propAssetLoader'
import type { ManifestEntry, PropId } from './assetTypes'

export function usePropAsset(propId: PropId): LoadedProp | null {
  const entry = useAssetStore(state => state.manifest?.[propId])
  const mode = useAssetStore(state => state.mode)
  const [bound, setBound] = useState<{ entry: ManifestEntry; asset: LoadedProp } | null>(null)
  const owned = useRef<LoadedProp | undefined>()
  const failed = useRef<ManifestEntry | undefined>()
  const active = bound && shouldLoadAsset(entry, mode) && bound.entry === entry ? bound.asset : null

  useEffect(() => { void ensureAssetManifest() }, [])

  useEffect(() => () => {
    owned.current?.dispose()
    owned.current = undefined
    failed.current = undefined
  }, [propId, entry])

  useEffect(() => {
    if (!entry || !shouldLoadAsset(entry, mode) || owned.current || failed.current === entry) return
    const controller = new AbortController()
    const { signal } = controller
    const { setStatus } = useAssetStore.getState()
    setStatus(propId, { state: 'loading' })
    let settled = false
    void import('./propAssetLoader')
      .then(({ loadPropAsset }) => {
        signal.throwIfAborted()
        return loadPropAsset(propId, entry, assetModelUrl(entry.file, entry.version), signal)
      })
      .then(asset => {
        if (signal.aborted) { asset.dispose(); return }
        settled = true
        owned.current = asset
        setBound({ entry, asset })
        setStatus(propId, { state: 'ready', warnings: asset.warnings })
        if (asset.warnings.length) console.warn('[Mattie Assets] ' + propId + ': ' + asset.warnings.join('; '))
      })
      .catch(error => {
        if (signal.aborted) return
        settled = true
        failed.current = entry
        const detail = error instanceof Error ? error.message : String(error)
        setStatus(propId, { state: 'fallback', detail })
        console.warn('[Mattie Assets] Falling back to procedural ' + propId + ': ' + detail)
      })

    return () => {
      controller.abort()
      if (!settled) setStatus(propId, { state: 'procedural' })
    }
  }, [propId, entry, mode])

  useLayoutEffect(() => {
    if (!active) return
    const { invalidateInspection } = useAssetStore.getState()
    invalidateInspection()
    return invalidateInspection
  }, [active])

  return active
}
