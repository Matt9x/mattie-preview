import { useEffect, useMemo } from 'react'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { useDeskMaterials } from './materials/proceduralTextures'
import BlindsWall from './props/BlindsWall'

export default function Stage() {
  const { oak, plaster } = useDeskMaterials()
  const desktop = useMemo(() => new RoundedBoxGeometry(7.8, 0.225, 4.6, 3, 0.035), [])
  const plinth = useMemo(() => new RoundedBoxGeometry(7.76, 0.26, 4.56, 2, 0.033), [])
  useEffect(() => () => {
    desktop.dispose()
    plinth.dispose()
  }, [desktop, plinth])
  return (
    <group name="Architectural cutaway">
      <mesh name="Oak worksurface" geometry={desktop} material={oak} position-y={-0.1125} castShadow receiveShadow />
      <mesh position-y={-0.24} castShadow receiveShadow>
        <boxGeometry args={[7.72, 0.035, 4.52]} />
        <meshStandardMaterial color="#716e65" roughness={0.85} />
      </mesh>
      <mesh name="Chamfered model base" geometry={plinth} position-y={-0.385} material={plaster} castShadow receiveShadow />
      <BlindsWall />
    </group>
  )
}
