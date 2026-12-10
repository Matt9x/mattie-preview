import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { useFrame, type ThreeElements } from '@react-three/fiber'
import { Mesh, MeshStandardMaterial, type Group, type Intersection, type Material, type Object3D, type Raycaster } from 'three'
import { selectEffectiveAttentionContract, useDeskStore, type SlotIndex } from '../../core/deskStore'
import { encodeEmitterCoverage } from '../effects/bloomMask'
import type { DeckRound } from './focusReadouts'
import { holdsAttention } from '../../core/attention/attentionStatus'

type HitEvents = Pick<ThreeElements['group'],
  'onClick' | 'onDoubleClick' | 'onContextMenu' | 'onPointerOver' | 'onPointerOut' |
  'onPointerDown' | 'onPointerUp' | 'onPointerCancel'>

export function AssetHitTarget({ node, ...events }: HitEvents & { node: Object3D }) {
  const proxy = useRef<Group>(null)
  const raycast = useCallback((ray: Raycaster, intersections: Intersection[]) => {
    const hit = ray.intersectObject(node, true)[0]
    if (hit && proxy.current) {
      // Route picks through the control before the enclosing prop receives its own click.
      intersections.push({ ...hit, distance: Math.max(0, hit.distance - 1e-6), object: proxy.current })
    }
  }, [node])
  return <group ref={proxy} raycast={raycast} {...events} />
}

/** Clone the authored material so multiple indicators can share a finish and light independently. */
export function useAssetEmitters(node?: Object3D, includeDescendants = true) {
  const emitters = useRef<MeshStandardMaterial[]>([])
  useLayoutEffect(() => {
    if (!node) return
    const originals = new Map<Mesh, Mesh['material']>()
    const materials = new Map<MeshStandardMaterial, MeshStandardMaterial>()
    const makeEmitter = (material: Material) => {
      if (!(material instanceof MeshStandardMaterial)) return material
      const existing = materials.get(material)
      if (existing) return existing
      const copy = material.clone()
      copy.toneMapped = false
      copy.onBeforeCompile = encodeEmitterCoverage
      copy.userData.bloomEmitter = true
      materials.set(material, copy)
      return copy
    }
    node.traverse(object => {
      if (!(object instanceof Mesh) || (!includeDescendants && object !== node)) return
      const original = object.material
      originals.set(object, original)
      object.material = Array.isArray(original) ? original.map(makeEmitter) : makeEmitter(original)
    })
    emitters.current = [...materials.values()]
    return () => {
      // A/B mode can unmount this binding while the inspector owns the visible material.
      for (const [mesh, original] of originals) mesh.material = original
      for (const material of materials.values()) material.dispose()
      emitters.current = []
    }
  }, [node, includeDescendants])
  return emitters
}

export function slotNodeName(prefix: string, index: SlotIndex) {
  return prefix + '0' + (index + 1)
}

export function useSlotGlow(index: SlotIndex, material?: RefObject<MeshStandardMaterial>, node?: Object3D, smokedIdle = false, round?: DeckRound) {
  const emitters = useAssetEmitters(node)
  const status = useDeskStore(state => state.slots[index].status)
  const selected = useDeskStore(state => state.activeSlotIndex === index)
  const blocked = useDeskStore(state => state.briefingSince === null &&
    holdsAttention(state.slots[index], state.focus, Date.now(), selectEffectiveAttentionContract(state)))
  const review = status === 'NEEDS_APPROVAL' && !blocked
  const statusColor = blocked ? '#ff4f00' : review ? '#c9bdae' : status === 'COMPLETED' ? '#fffaf3'
    : status === 'IDLE' ? (selected ? '#e5ddbe' : '#989b8f') : '#fff1da'
  const color = round === 'current' ? '#fff1da' : round === 'complete' ? '#c9bdae' : round === 'dim' ? '#62625a' : statusColor
  useFrame(({ clock }) => {
    const t = clock.elapsedTime
    const rate = blocked ? 3.7 : 1.45
    const wave = 0.5 + 0.5 * Math.sin(t * rate + index)
    // Signal orange needs more linear drive than white to clear the same luminance threshold.
    const intensity = round === 'current' ? 2.4 + wave * 0.3 : round === 'complete' ? 1.45 : round === 'dim' ? 0
      : status === 'IDLE' ? (selected ? 1.65 : smokedIdle ? 0 : 1.08)
      : blocked ? 3.7 + wave * 1.1 : review ? 1.65 : status === 'COMPLETED' ? 1.8 : 1.1 + wave * 0.22
    if (material?.current) material.current.emissiveIntensity = intensity
    for (const emitter of emitters.current) {
      emitter.emissive.set(color)
      emitter.emissiveIntensity = intensity
    }
  })
  return color
}
