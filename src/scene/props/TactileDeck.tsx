import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RoundedBox, useCursor } from '@react-three/drei'
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import * as THREE from 'three'
import { takeLocalControl, useDeskStore, type SlotIndex } from '../../core/deskStore'
import { FOCUS_DETENT_SEC, MAX_FOCUS_SEC, MIN_FOCUS_SEC } from '../../core/focusState'
import { playKeyPress, playKnobDetent } from '../../audio/synthAudio'
import { usePropAsset } from '../assets/usePropAsset'
import { encodeEmitterCoverage } from '../effects/bloomMask'
import { useDeskMaterials } from '../materials/proceduralTextures'
import { AssetHitTarget, slotNodeName, useAssetEmitters, useSlotGlow } from './assetPropBindings'
import { isDeckPauseTarget, resolveDeckRounds } from './focusReadouts'

const width = 2.38
const depth = 1.26
const keys = [
  { label: 'APPROVE', color: '#ff4f00', x: -0.84, symbol: 'return', node: 'Deck_Key_Approve' },
  { label: 'PAUSE', color: '#dcdad4', x: -0.37, symbol: 'pause', node: 'Deck_Key_Pause' },
  { label: 'ABORT', color: '#25262a', x: 0.10, symbol: 'stop', node: 'Deck_Key_Abort' },
] as const
const pipePositions = [-0.85, -0.56, -0.27, 0.02] as const
const knobX = 0.77
const knobZ = 0.07
const localUp = new THREE.Vector3(0, 1, 0)

function makeSilkscreen() {
  const canvas = document.createElement('canvas')
  canvas.width = 1024
  canvas.height = 544
  const ctx = canvas.getContext('2d')!
  const density = canvas.width / width
  ctx.translate(canvas.width / 2, canvas.height / 2)
  ctx.scale(density, canvas.height / depth)
  ctx.fillStyle = '#353637'
  const print = (value: string, x: number, z: number, size: number, centered = false) => {
    ctx.font = '600 ' + size + 'px Arial, sans-serif'
    ctx.textAlign = centered ? 'center' : 'left'
    ctx.fillText(value, x, z)
  }
  print('TACTILE DECK', -1.037, -0.403, 0.085)
  print('TD–04', 0.82, -0.411, 0.069, true)
  ctx.fillRect(-1.035, -0.358, 2.066, 0.005)
  for (const key of keys) print(key.label, key.x, 0.502, 0.06, true)
  pipePositions.forEach((x, i) => print('0' + (i + 1), x - 0.074, -0.307, 0.042))
  // Tick endpoints and the movable index use the same 270-degree arc.
  for (let tick = 0; tick <= 24; tick++) {
    const angle = (-135 + tick * 11.25) * Math.PI / 180
    const length = tick % 6 === 0 ? 0.056 : 0.025
    ctx.save()
    ctx.translate(knobX, knobZ)
    ctx.rotate(angle)
    ctx.fillRect(-0.004, -0.275 - length, 0.008, length)
    ctx.restore()
  }
  print('LIGHT', knobX, 0.499, 0.064, true)
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = 4
  return texture
}

function KeyIcon({ symbol }: { symbol: typeof keys[number]['symbol'] }) {
  const color = symbol === 'stop' ? '#d9dad3' : '#292a28'
  const rect = (x: number, z: number, w: number, d: number, rotation = 0) => (
    <mesh position={[x, 0.066, z]} rotation={[0, rotation, 0]}>
      <boxGeometry args={[w, 0.002, d]} />
      <meshBasicMaterial color={color} />
    </mesh>
  )
  if (symbol === 'pause') return <>{rect(-0.031, 0, 0.025, 0.105)}{rect(0.031, 0, 0.025, 0.105)}</>
  if (symbol === 'stop') return rect(0, 0, 0.09, 0.09)
  return <>
    {rect(0.001, 0.013, 0.119, 0.015)}{rect(0.054, -0.014, 0.015, 0.065)}
    {rect(-0.045, -0.002, 0.053, 0.016, 0.77)}{rect(-0.045, 0.028, 0.053, 0.016, -0.77)}
  </>
}

function DeckKey({ spec, model, intervention }: { spec: typeof keys[number]; model?: THREE.Object3D; intervention: boolean }) {
  const [hover, setHover] = useState(false)
  const canvas = useThree(state => state.gl.domElement)
  useCursor(hover, 'pointer', '', canvas)
  const cap = useRef<THREE.Group>(null!)
  const rim = useRef<THREE.MeshStandardMaterial>(null)
  const pressed = useRef(false)
  const holdUntil = useRef(0)
  const velocity = useRef(0)
  const capTravel = useRef(0.083)
  const authoredMotion = useMemo(() => model && {
    origin: model.position.clone(),
    axis: localUp.clone().applyQuaternion(model.quaternion),
  }, [model])
  useLayoutEffect(() => {
    if (!model || !authoredMotion) return
    return () => { model.position.copy(authoredMotion.origin) }
  }, [model, authoredMotion])
  // The graphite inlay moves with the cap. The narrow status rim carries the brighter bloom.
  const approve = spec.label === 'APPROVE' ? model : undefined
  const capEmitters = useAssetEmitters(approve, false)
  const rimEmitters = useAssetEmitters(approve?.getObjectByName('Deck_Key_Approve_StatusRim'), false)
  const pending = intervention && spec.label === 'APPROVE'
  const pressedApproval = useRef<string>()
  useEffect(() => {
    if (spec.label !== 'APPROVE') return
    const animate = () => {
      holdUntil.current = performance.now() + 120
      playKeyPress()
    }
    window.addEventListener('mattie:animate-approve-key', animate)
    return () => window.removeEventListener('mattie:animate-approve-key', animate)
  }, [spec.label])
  useFrame(({ clock }, delta) => {
    const dt = Math.min(delta, 0.025)
    const target = pressed.current || performance.now() < holdUntil.current ? 0.041 : 0.083
    velocity.current += ((target - capTravel.current) * 780 - velocity.current * 40) * dt
    capTravel.current += velocity.current * dt
    if (model && authoredMotion) {
      model.position.copy(authoredMotion.origin).addScaledVector(authoredMotion.axis, capTravel.current - 0.083)
    } else if (cap.current) cap.current.position.y = capTravel.current
    const wave = Math.sin(clock.elapsedTime * 3.7)
    const pulse = 4.6 + 0.28 * wave
    if (rim.current) rim.current.emissiveIntensity = pending ? pulse : 0
    for (const emitter of capEmitters.current) {
      emitter.emissive.set('#ff4f00')
      emitter.emissiveIntensity = pending ? 1.1 + 0.16 * wave : 0
    }
    for (const emitter of rimEmitters.current) {
      emitter.emissive.set('#ff4f00')
      emitter.emissiveIntensity = pending ? pulse : 0
    }
  })
  const activate = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation()
    if (event.button !== 0 || event.delta > 6) return
    const state = useDeskStore.getState()
    const active = state.slots[state.activeSlotIndex]
    if (spec.label === 'APPROVE') {
      const pendingId = active.pendingApproval?.id
      const pressedId = pressedApproval.current
      pressedApproval.current = undefined
      if (pendingId && pendingId === pressedId && (!state.armedApprovalId || state.armedApprovalId === pendingId)) {
        useDeskStore.setState({ armedApprovalId: null })
        state.triggerDeskApproval(pendingId)
      }
    } else if (spec.label === 'PAUSE') {
      if (isDeckPauseTarget(active)) state.pause(active.id)
      else if (state.focus.phase === 'paused') void state.resumeFocus()
      else if (state.focus.phase !== 'idle') void state.pauseFocus()
    } else {
      state.abort(active.id)
    }
  }
  const events = {
    onPointerOver: (e: ThreeEvent<PointerEvent>) => { e.stopPropagation(); setHover(true) },
    onPointerOut: () => { pressed.current = false; setHover(false) },
    onPointerDown: (e: ThreeEvent<PointerEvent>) => {
      e.stopPropagation()
      if (e.button !== 0) return
      takeLocalControl(true)
      if (spec.label === 'APPROVE') {
        const state = useDeskStore.getState()
        pressedApproval.current = state.slots[state.activeSlotIndex].pendingApproval?.id
      }
      pressed.current = true
      holdUntil.current = performance.now() + 100
      playKeyPress()
    },
    onPointerUp: () => { pressed.current = false },
    onPointerCancel: () => { pressed.current = false; pressedApproval.current = undefined },
    onClick: activate,
  }
  if (model) return <AssetHitTarget node={model} {...events} />
  return <group position={[spec.x, 0, 0.176]} name={spec.label.toLowerCase() + '-key'} {...events}>
    <RoundedBox args={[0.421, 0.019, 0.461]} radius={0.008} bevelSegments={2} position-y={0.005}>
      <meshStandardMaterial color="#292a28" roughness={0.72} />
    </RoundedBox>
    {spec.label === 'APPROVE' && <RoundedBox name="Approval light rim" visible={pending}
      args={[0.399, 0.012, 0.444]} radius={0.0055} bevelSegments={2} position-y={0.019}>
      <meshStandardMaterial ref={rim} color="#57220f" emissive="#ff4f00" emissiveIntensity={4.6}
        roughness={0.48} toneMapped={false} onBeforeCompile={encodeEmitterCoverage} userData={{ bloomEmitter: true }} />
    </RoundedBox>}
    <group ref={cap} position-y={0.083}>
      <RoundedBox args={[0.378, 0.13, 0.42]} radius={0.033} smoothness={2} bevelSegments={2} castShadow receiveShadow>
        <meshStandardMaterial color={spec.color} roughness={0.59} />
      </RoundedBox>
      <KeyIcon symbol={spec.symbol} />
    </group>
  </group>
}

function LightPipe({ index, x, model }: { index: SlotIndex; x: number; model?: THREE.Object3D }) {
  const { graphite } = useDeskMaterials()
  const [hover, setHover] = useState(false)
  const canvas = useThree(state => state.gl.domElement)
  useCursor(hover, 'pointer', '', canvas)
  const material = useRef<THREE.MeshStandardMaterial>(null!)
  const round = useDeskStore(state => resolveDeckRounds(state.focus, state.slots)?.[index])
  const color = useSlotGlow(index, material, model, model !== undefined, round)
  const events = {
    onPointerOver: (e: ThreeEvent<PointerEvent>) => { e.stopPropagation(); setHover(true) },
    onPointerOut: () => setHover(false),
    onClick: (e: ThreeEvent<MouseEvent>) => {
      e.stopPropagation()
      if (e.delta > 6) return
      useDeskStore.getState().setActiveSlot(index)
      playKnobDetent()
    },
  }
  if (model) return <AssetHitTarget node={model} {...events} />
  return <group name={'slot-pipe-' + index} position={[x, 0, -0.257]} {...events}>
    <mesh position-y={0.022} visible={false} material={graphite}><boxGeometry args={[0.25, 0.07, 0.13]} /></mesh>
    <RoundedBox args={[0.183, 0.021, 0.062]} radius={0.01} position-y={0.004} bevelSegments={1}>
      <meshStandardMaterial color="#62635e" roughness={0.59} />
    </RoundedBox>
    <RoundedBox args={[0.155, 0.029, 0.036]} radius={0.012} position-y={0.013} bevelSegments={1}>
      <meshStandardMaterial ref={material} color="#939389" emissive={color} emissiveIntensity={1.3}
        roughness={0.38} metalness={0.03} toneMapped={false} onBeforeCompile={encodeEmitterCoverage} userData={{ bloomEmitter: true }} />
    </RoundedBox>
  </group>
}

// Alternating ridges share a single geometry and draw call around the knob's circumference.
function knurlGeometry() {
  const positions: number[] = []
  const steps = 112
  const point = (i: number, y: number) => {
    const a = i * Math.PI * 2 / steps
    const r = i % 2 === 0 ? 0.229 : 0.217
    return [r * Math.cos(a), y, r * Math.sin(a)]
  }
  for (let i = 0; i < steps; i++) {
    const a = point(i, 0.035), b = point(i + 1, 0.035)
    const c = point(i, 0.185), d = point(i + 1, 0.185)
    positions.push(...a, ...c, ...b, ...b, ...c, ...d)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.computeVertexNormals()
  return geometry
}

interface KnobDrag {
  id: number
  x: number
  y: number
  start: number
  moved: boolean
  detent: number
  focus: boolean
  target: Element
  controls: { enabled: boolean } | null
  enabled: boolean
}

const focusSteps = (MAX_FOCUS_SEC - MIN_FOCUS_SEC) / FOCUS_DETENT_SEC
const focusKnobReady = (state: ReturnType<typeof useDeskStore.getState>) =>
  state.focusDial && (state.focus.phase === 'idle' || state.focus.phase === 'paused')
const focusKnobPosition = (durationSec: number) => THREE.MathUtils.clamp(
  (durationSec - MIN_FOCUS_SEC) / (MAX_FOCUS_SEC - MIN_FOCUS_SEC), 0, 1)

function nextSlot() {
  const state = useDeskStore.getState()
  state.setActiveSlot(((state.activeSlotIndex + 1) % 4) as SlotIndex)
  playKnobDetent()
}

function RotaryKnob({ model }: { model?: THREE.Object3D }) {
  const [hover, setHover] = useState(false)
  const [dragging, setDragging] = useState(false)
  const canvas = useThree(state => state.gl.domElement)
  const controls = useThree(state => state.controls) as ({ enabled: boolean } | null)
  useCursor(hover || dragging, dragging ? 'grabbing' : 'grab', '', canvas)
  const drag = useRef<KnobDrag | null>(null)
  const tapTimer = useRef<ReturnType<typeof setTimeout>>()
  const previousTapElevation = useRef<number>()
  const rotor = useRef<THREE.Group>(null!)
  const profile = useMemo(() => model ? null : knurlGeometry(), [model])
  const authoredRotation = useMemo(() => model?.quaternion.clone(), [model])
  const spin = useMemo(() => new THREE.Quaternion(), [])
  const currentAngle = useRef(0)
  useEffect(() => () => profile?.dispose(), [profile])
  useLayoutEffect(() => {
    if (!model || !authoredRotation) return
    return () => { model.quaternion.copy(authoredRotation) }
  }, [model, authoredRotation])

  useEffect(() => {
    const stop = () => {
      const current = drag.current
      if (!current) return
      drag.current = null
      if (current.controls) current.controls.enabled = current.enabled
      if (current.target.hasPointerCapture(current.id)) current.target.releasePointerCapture(current.id)
    }
    const end = (e: PointerEvent) => {
      const current = drag.current
      if (!current || e.pointerId !== current.id) return
      stop()
      setDragging(false)
      if (e.type !== 'pointerup') return
      if (current.focus) {
        const state = useDeskStore.getState()
        if (current.moved && focusKnobReady(state)) {
          const durationSec = MIN_FOCUS_SEC + current.detent * FOCUS_DETENT_SEC
          if (state.focus.focusDurationSec !== durationSec) void state.adjustFocus({ durationSec })
        }
        return
      }
      if (current.moved) return
      if (tapTimer.current !== undefined) {
        clearTimeout(tapTimer.current)
        tapTimer.current = undefined
        nextSlot()
      } else {
        tapTimer.current = setTimeout(() => {
          tapTimer.current = undefined
          const state = useDeskStore.getState()
          previousTapElevation.current = state.sunElevation
          state.setLightingPreset(state.lightingPreset === 'morning' ? 'dusk' : state.lightingPreset === 'dusk' ? 'midnight' : 'morning')
          playKnobDetent()
        }, 300)
      }
    }
    const move = (e: PointerEvent) => {
      const current = drag.current
      if (!current || current.id !== e.pointerId) return
      const dx = e.clientX - current.x, dy = current.y - e.clientY
      if (!current.moved && Math.hypot(dx, dy) < 4) return
      current.moved = true
      const value = THREE.MathUtils.clamp(current.start + (dx + dy) / 195, 0, 1)
      if (!current.focus) useDeskStore.getState().setSunElevation(value)
      const detent = Math.round(value * (current.focus ? focusSteps : 24))
      if (detent !== current.detent) playKnobDetent()
      current.detent = detent
    }
    const cancel = () => { stop(); setDragging(false) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    window.addEventListener('lostpointercapture', end)
    window.addEventListener('blur', cancel)
    return () => {
      stop()
      clearTimeout(tapTimer.current)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      window.removeEventListener('lostpointercapture', end)
      window.removeEventListener('blur', cancel)
    }
  }, [])
  useFrame((_, delta) => {
    const state = useDeskStore.getState()
    const draggingFocus = drag.current?.focus ? drag.current.detent / focusSteps : undefined
    const value = focusKnobReady(state) ? draggingFocus ?? focusKnobPosition(state.focus.focusDurationSec) : state.sunElevation
    const angle = THREE.MathUtils.degToRad(135 - value * 270)
    currentAngle.current = THREE.MathUtils.damp(currentAngle.current, angle, 23, delta)
    if (model && authoredRotation) {
      model.quaternion.copy(authoredRotation).multiply(spin.setFromAxisAngle(localUp, currentAngle.current))
    } else if (rotor.current) rotor.current.rotation.y = currentAngle.current
  })
  const events = {
    onPointerOver: (e: ThreeEvent<PointerEvent>) => { e.stopPropagation(); setHover(true) },
    onPointerOut: () => setHover(false),
    onClick: (e: ThreeEvent<MouseEvent>) => e.stopPropagation(),
    onDoubleClick: (e: ThreeEvent<MouseEvent>) => {
      e.stopPropagation()
      // Honor the OS double-click interval even when it is longer than the touch tap interval.
      if (tapTimer.current === undefined) return
      clearTimeout(tapTimer.current)
      tapTimer.current = undefined
      if (previousTapElevation.current !== undefined) useDeskStore.getState().setSunElevation(previousTapElevation.current)
      nextSlot()
    },
    onContextMenu: (e: ThreeEvent<MouseEvent>) => { e.stopPropagation(); e.nativeEvent.preventDefault(); nextSlot() },
    onPointerDown: (e: ThreeEvent<PointerEvent>) => {
      e.stopPropagation()
      if (e.button !== 0 || drag.current) return
      const state = useDeskStore.getState()
      const focus = focusKnobReady(state)
      const start = focus ? focusKnobPosition(state.focus.focusDurationSec) : state.sunElevation
      const target = e.nativeEvent.target as Element
      drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start, moved: false, focus,
        detent: Math.round(start * (focus ? focusSteps : 24)), target, controls, enabled: controls?.enabled ?? true }
      if (controls) controls.enabled = false
      target.setPointerCapture(e.pointerId)
      setDragging(true)
    },
  }
  if (model) return <AssetHitTarget node={model} {...events} />
  return <group name="lighting-knob" position={[knobX, 0, knobZ]} {...events}>
    <mesh position-y={0.018}><cylinderGeometry args={[0.25, 0.257, 0.037, 64]} />
      <meshStandardMaterial color="#4d4d48" metalness={0.52} roughness={0.39} /></mesh>
    <group ref={rotor}>
      <mesh geometry={profile!} castShadow receiveShadow><meshStandardMaterial color="#a7a69f" metalness={0.84} roughness={0.28} /></mesh>
      <mesh position-y={0.193} castShadow receiveShadow><cylinderGeometry args={[0.212, 0.229, 0.021, 72]} />
        <meshStandardMaterial color="#cac9c1" metalness={0.77} roughness={0.29} /></mesh>
      <mesh position={[0, 0.205, -0.139]}><boxGeometry args={[0.023, 0.003, 0.113]} />
        <meshStandardMaterial color="#ff4f00" roughness={0.51} /></mesh>
    </group>
  </group>
}

function focusDeck(event: ThreeEvent<MouseEvent>) {
  event.stopPropagation()
  if (event.delta < 6) useDeskStore.getState().setCameraFocus('deck')
}

export default function TactileDeck({ intervention = false }: { intervention?: boolean }) {
  const asset = usePropAsset('tactile-deck')
  if (!asset) return <ProceduralDeck intervention={intervention} />
  return <group name="tactile-deck" onClick={focusDeck}>
    <primitive object={asset.root} dispose={null} />
    {keys.map(spec => <DeckKey key={spec.label} spec={spec} model={asset.nodes.get(spec.node)!} intervention={intervention} />)}
    {pipePositions.map((x, i) => <LightPipe key={x} x={x} index={i as SlotIndex}
      model={asset.nodes.get(slotNodeName('Deck_LightPipe_', i as SlotIndex))!} />)}
    <RotaryKnob model={asset.nodes.get('Deck_Dial_Knob')!} />
  </group>
}

function ProceduralDeck({ intervention }: { intervention: boolean }) {
  const { metal, graphite, rubber } = useDeskMaterials()
  const showInk = useDeskStore(state => state.inspectorMode === 'beauty')
  const ink = useMemo(makeSilkscreen, [])
  useEffect(() => () => ink.dispose(), [ink])
  return <group name="tactile-deck" onClick={focusDeck}>
    <mesh name="Deck rubber pad" position-y={0.009} material={rubber} castShadow receiveShadow>
      <boxGeometry args={[2.23, 0.018, 1.11]} />
    </mesh>
    <RoundedBox args={[2.31, 0.074, 1.19]} position-y={0.055} radius={0.034} smoothness={2}
      bevelSegments={2} material={graphite} castShadow receiveShadow />
    <group position-y={0.149} rotation-x={0.054}>
      <RoundedBox args={[width, 0.204, depth]} radius={0.061} smoothness={2} bevelSegments={2}
        material={metal} castShadow receiveShadow />
      <group position-y={0.104}>
        <mesh rotation-x={-Math.PI / 2} renderOrder={1} visible={showInk}>
          <planeGeometry args={[width, depth]} />
          <meshBasicMaterial map={ink} transparent depthWrite={false} />
        </mesh>
        {keys.map(spec => <DeckKey key={spec.label} spec={spec} intervention={intervention} />)}
        {pipePositions.map((x, i) => <LightPipe key={x} x={x} index={i as SlotIndex} />)}
        <RotaryKnob />
        {[[-1.08, -0.513], [1.08, -0.513], [-1.08, 0.513], [1.08, 0.513]].map(([x,z], i) =>
          <group key={i} position={[x, 0, z]} rotation-y={i * 1.08}>
            <mesh><cylinderGeometry args={[0.027, 0.027, 0.008, 16]} />
              <meshStandardMaterial color="#a4a49e" roughness={0.36} metalness={0.7} /></mesh>
            <mesh position-y={0.004}><boxGeometry args={[0.032, 0.003, 0.006]} />
              <meshStandardMaterial color="#64655e" roughness={0.74} /></mesh>
          </group>)}
      </group>
    </group>
  </group>
}
