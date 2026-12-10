import { useMemo, useRef, useState } from 'react'
import { useCursor } from '@react-three/drei'
import { useFrame, type ThreeEvent } from '@react-three/fiber'
import { Color, MathUtils, MeshStandardMaterial, Object3D, Quaternion, SpotLight, Vector2, Vector3 } from 'three'
import { useDeskStore } from '../../core/deskStore'
import { usePropAsset } from '../assets/usePropAsset'
import { encodeEmitterCoverage } from '../effects/bloomMask'
import { useDeskMaterials } from '../materials/proceduralTextures'
import { AssetHitTarget, useAssetEmitters } from './assetPropBindings'

type Point = [number, number, number]

/** A machined tube with its ends at the two articulated pivots. */
function Tube({ from, to, radius, material }: {
  from: Point; to: Point; radius: number; material: MeshStandardMaterial
}) {
  const start = new Vector3(...from)
  const end = new Vector3(...to)
  const direction = end.clone().sub(start)
  const length = direction.length()
  const rotation = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), direction.normalize())
  return (
    <mesh castShadow receiveShadow position={start.add(end).multiplyScalar(0.5)} quaternion={rotation} material={material}>
      <cylinderGeometry args={[radius, radius, length, 16]} />
    </mesh>
  )
}

const shadeProfile = [
  new Vector2(0, -0.103), new Vector2(0.30, -0.103), new Vector2(0.359, -0.082),
  new Vector2(0.373, -0.049), new Vector2(0.356, -0.004), new Vector2(0.315, 0.052),
  new Vector2(0.248, 0.101), new Vector2(0.148, 0.136), new Vector2(0.072, 0.144),
  new Vector2(0, 0.144),
]
// The diffuser occupies the underside and the thin outer lip of the housing.
const diffuserProfile = shadeProfile.slice(0, 3)
const housingProfile = shadeProfile.slice(2)
const warm = new Color('#ffddab')
const amber = new Color('#ffba6b')

/** Balanced two-link lamp; all dimensions are local to its weighted foot. */
export default function CantileverLamp({ intervention = false }: { intervention?: boolean }) {
  const asset = usePropAsset('cantilever-lamp')
  const emitter = asset?.nodes.get('Lamp_Bulb_Emitter')
  const emitters = useAssetEmitters(emitter)
  const { metal, graphite, rubber } = useDeskMaterials()
  const lampOn = useDeskStore(state => state.lampOn)
  const toggleLamp = useDeskStore(state => state.toggleLamp)
  const target = useMemo(() => new Object3D(), [])
  const lightPosition = useMemo(() => new Vector3(), [])
  const glass = useRef<MeshStandardMaterial>(null)
  const bulb = useRef<SpotLight>(null)
  const [hovered, setHovered] = useState(false)
  useCursor(hovered)

  useFrame(({ clock }, dt) => {
    if (!bulb.current) return
    if (emitter && bulb.current.parent) {
      emitter.getWorldPosition(lightPosition)
      bulb.current.position.copy(bulb.current.parent.worldToLocal(lightPosition))
    }
    const { weather, lampOverride } = useDeskStore.getState()
    const warmPool = lampOverride === null && (weather === 'rain' || weather === 'overcast')
    const pulse = intervention ? 0.5 + 0.5 * Math.sin(clock.elapsedTime * 2.8) : 0
    const diffuser = lampOn ? 2.15 + pulse * 0.24 + (warmPool ? 0.2 : 0) : 0
    const pool = lampOn ? (warmPool ? 10.4 : 8.5) * (intervention ? 1.10 : 1) : 0
    if (glass.current) {
      glass.current.emissive.copy(warm).lerp(amber, pulse)
      glass.current.emissiveIntensity = MathUtils.damp(glass.current.emissiveIntensity, diffuser, 9, dt)
    }
    for (const material of emitters.current) {
      material.emissive.copy(warm).lerp(amber, pulse)
      material.emissiveIntensity = MathUtils.damp(material.emissiveIntensity, diffuser, 9, dt)
    }
    bulb.current.intensity = MathUtils.damp(bulb.current.intensity, pool, 9, dt)
  })

  const events = {
    onClick: (event: ThreeEvent<MouseEvent>) => { event.stopPropagation(); if (event.delta < 5) toggleLamp() },
    onPointerOver: (event: ThreeEvent<PointerEvent>) => { event.stopPropagation(); setHovered(true) },
    onPointerOut: () => setHovered(false),
  }
  const light = <>
    <primitive object={target} position={[0.64, 0, 0.40]} />
    <spotLight ref={bulb} position={[0.826, 2.00, 0.12]} target={target} color="#ffd0a0"
      intensity={8.5} distance={5.4} angle={0.76} penumbra={0.8} decay={2} />
  </>
  if (asset) return <group name="Cantilever lamp">
    <primitive object={asset.root} dispose={null} />
    <AssetHitTarget node={asset.nodes.get('Lamp_Shade')!} {...events} />
    <AssetHitTarget node={emitter!} {...events} />
    {light}
  </group>

  return (
    <group name="Cantilever lamp">
      <mesh name="Lamp rubber pad" position-y={0.009} material={rubber} castShadow receiveShadow>
        <cylinderGeometry args={[0.296, 0.292, 0.018, 48]} />
      </mesh>
      <mesh position={[0, 0.040, 0]} material={graphite} receiveShadow>
        <cylinderGeometry args={[0.304, 0.298, 0.044, 64]} />
      </mesh>
      <mesh position={[0, 0.083, 0]} material={metal} castShadow receiveShadow>
        <cylinderGeometry args={[0.32, 0.343, 0.088, 64]} />
      </mesh>
      <mesh position={[0, 0.156, 0]} material={metal} castShadow>
        <cylinderGeometry args={[0.111, 0.13, 0.083, 32]} />
      </mesh>
      <Tube from={[0, 0.17, 0]} to={[0, 0.30, 0]} radius={0.054} material={metal} />
      {[-0.046, 0.046].map(z => (
        <Tube key={z} from={[0, 0.28, z]} to={[-0.198, 1.85, z - 0.024]} radius={0.023} material={metal} />
      ))}
      <Tube from={[-0.55, 1.708, -0.068]} to={[0.826, 2.398, 0.12]} radius={0.035} material={metal} />
      <Tube from={[-0.624, 1.671, -0.078]} to={[-0.355, 1.805, -0.041]} radius={0.10} material={graphite} />
      <Tube from={[-0.636, 1.665, -0.08]} to={[-0.599, 1.684, -0.075]} radius={0.102} material={metal} />
      <Tube from={[-0.366, 1.802, -0.042]} to={[-0.344, 1.812, -0.039]} radius={0.102} material={metal} />
      {([[0, 0.29, 0], [-0.198, 1.85, -0.024]] as Point[]).map(([x, y, z]) => (
        <group key={y} position={[x, y, z]}>
          <Tube from={[0, 0, -0.086]} to={[0, 0, 0.086]} radius={0.083} material={metal} />
          <Tube from={[0, 0, 0.086]} to={[0, 0, 0.095]} radius={0.048} material={graphite} />
          <mesh position={[0, 0, 0.098]} rotation={[0, 0, 0.55]} material={metal}>
            <boxGeometry args={[0.049, 0.006, 0.005]} />
          </mesh>
        </group>
      ))}
      <Tube from={[0.826, 2.255, 0.12]} to={[0.826, 2.399, 0.12]} radius={0.044} material={metal} />
      <mesh castShadow position={[0.826, 2.287, 0.12]} material={metal}>
        <cylinderGeometry args={[0.073, 0.096, 0.084, 40]} />
      </mesh>
      <group
        name="Toggle lamp"
        position={[0.826, 2.114, 0.12]}
        {...events}
      >
        <mesh castShadow>
          <latheGeometry args={[housingProfile, 72]} />
          <meshStandardMaterial color="#eae6da" roughness={0.38} metalness={0.13} />
        </mesh>
        <mesh name="Inner opal diffuser">
          <latheGeometry args={[diffuserProfile, 72]} />
          <meshStandardMaterial ref={glass} color="#827e70" roughness={0.63} emissive={warm}
            emissiveIntensity={2.15} toneMapped={!lampOn} onBeforeCompile={encodeEmitterCoverage} userData={{ bloomEmitter: lampOn }} />
        </mesh>
        <mesh position={[0, -0.08, 0]} rotation={[Math.PI / 2, 0, 0]} material={metal}>
          <torusGeometry args={[0.352, 0.011, 8, 64]} />
        </mesh>
      </group>
      {light}
    </group>
  )
}
