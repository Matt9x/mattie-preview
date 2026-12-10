import { useThree } from '@react-three/fiber'
import { useLayoutEffect } from 'react'
import { Material, Mesh, MeshBasicMaterial, MeshNormalMaterial, MeshStandardMaterial, Object3D } from 'three'
import { useDeskStore } from '../core/deskStore'
import { useAssetStore } from './assets/assetStore'

export default function MaterialInspector() {
  const scene = useThree(s => s.scene)
  const mode = useDeskStore(s => s.inspectorMode)
  const sceneRevision = useAssetStore(s => s.sceneRevision)
  useLayoutEffect(() => {
    if (mode === 'beauty') return
    const inspection = mode === 'clay'
      ? new MeshStandardMaterial({ color: '#e4ded2', roughness: 0.96 })
      : mode === 'wireframe'
        ? new MeshBasicMaterial({ color: '#53564e', wireframe: true })
        : new MeshNormalMaterial()
    const originals = new Map<Mesh, Material | Material[]>()
    // The seamless studio and light volumes sit outside the inspected assembly.
    const inspect = (object: Object3D) => {
      if (object.userData.inspectorExempt) return
      if (object instanceof Mesh) {
        originals.set(object, object.material)
        object.material = inspection
      }
      object.children.forEach(inspect)
    }
    inspect(scene)
    return () => {
      for (const [mesh, material] of originals) if (mesh.material === inspection) mesh.material = material
      inspection.dispose()
    }
  }, [scene, mode, sceneRevision])
  return null
}
