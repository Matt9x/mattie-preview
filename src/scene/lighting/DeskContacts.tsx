import { ContactShadows } from '@react-three/drei'
import { useLayoutEffect, useRef } from 'react'
import { Group, Mesh, MeshBasicMaterial } from 'three'
import { useDeskStore } from '../../core/deskStore'

const opacities = { morning: 0.42, afternoon: 0.44, dusk: 0.48, night: 0.30, midnight: 0.30, live: 0.38 }

// All four footprints share one depth bake. Only its opacity and visibility change.
export default function DeskContacts() {
  const group = useRef<Group>(null)
  useLayoutEffect(() => {
    const shadow = group.current!.children.find(child => child instanceof Mesh) as Mesh
    const material = shadow.material as MeshBasicMaterial
    const sync = (state: ReturnType<typeof useDeskStore.getState>, previous?: ReturnType<typeof useDeskStore.getState>) => {
      const { lightingPreset, inspectorMode } = state
      if (previous && previous.lightingPreset === lightingPreset && previous.inspectorMode === inspectorMode) return
      material.opacity = opacities[lightingPreset]
      shadow.visible = inspectorMode === 'beauty' || inspectorMode === 'clay'
    }
    sync(useDeskStore.getState())
    return useDeskStore.subscribe(sync)
  }, [])
  return <ContactShadows ref={group} name="Baked desk contacts" position={[0, 0.002, 0]}
    userData={{ inspectorExempt: true }} width={7.72} height={4.46} scale={1}
    near={0} far={0.22} blur={1.72} opacity={opacities.morning} color="#28231f"
    resolution={512} frames={1} smooth={false} renderOrder={1} />
}
