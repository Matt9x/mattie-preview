import { useFrame } from '@react-three/fiber'
import { useMemo, useRef, type MutableRefObject } from 'react'
import { DynamicDrawUsage, InstancedMesh, MeshBasicMaterial, Object3D } from 'three'
import { useDeskStore } from '../../core/deskStore'

const count = 45

function distribution(index: number, salt: number) {
  const x = Math.sin(index * 11.95 + salt * 22.17) * 44293.172
  return x - Math.floor(x)
}

export default function DustMotes({ strength }: { strength: MutableRefObject<number> }) {
  const mesh = useRef<InstancedMesh>(null)
  const material = useRef<MeshBasicMaterial>(null)
  const dummy = useMemo(() => new Object3D(), [])
  const particles = useMemo(() => Array.from({ length: count }, (_, i) => ({
    x: 0.55 + distribution(i, 1) * 2.87,
    y: 0.23 + distribution(i, 2) * 1.08,
    z: -1.42 + distribution(i, 3) * 2.78,
    phase: distribution(i, 4) * Math.PI * 2,
    size: 0.0028 + 0.003 * distribution(i, 5),
  })), [])
  useFrame(({ clock }) => {
    if (!mesh.current || !material.current) return
    const light = strength.current
    mesh.current.visible = light > 0.04 && useDeskStore.getState().inspectorMode === 'beauty'
    if (!mesh.current.visible) return
    const t = clock.elapsedTime * 0.17
    material.current.opacity = Math.min(light * 0.38, 0.18)
    particles.forEach((p, i) => {
      dummy.position.set(
        p.x + 0.15 * Math.sin(t * 0.72 + p.phase),
        p.y + 0.14 * Math.sin(t + p.phase),
        p.z + 0.1 * Math.cos(t * 0.86 + p.phase),
      )
      dummy.scale.setScalar(p.size * (0.85 + 0.15 * Math.cos(t * 2 + p.phase)))
      dummy.updateMatrix()
      mesh.current!.setMatrixAt(i, dummy.matrix)
    })
    mesh.current.instanceMatrix.needsUpdate = true
  })
  return (
    <instancedMesh ref={mesh} name="Sunlit dust" args={[undefined, undefined, count]} frustumCulled={false}
      userData={{ inspectorExempt: true }} onUpdate={object => object.instanceMatrix.setUsage(DynamicDrawUsage)}>
      <icosahedronGeometry args={[1, 0]} />
      <meshBasicMaterial ref={material} color="#FFF1D9" transparent depthWrite={false} />
    </instancedMesh>
  )
}
