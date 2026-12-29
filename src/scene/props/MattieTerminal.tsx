import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFrame, type ThreeEvent } from '@react-three/fiber'
import { RoundedBox, useCursor } from '@react-three/drei'
import { CanvasTexture, InstancedMesh, Matrix4, ShaderMaterial, SRGBColorSpace, type Mesh, type Object3D } from 'three'
import { resolveOledMode, selectEffectiveAttentionContract, useDeskStore, type SlotIndex } from '../../core/deskStore'
import { usePropAsset } from '../assets/usePropAsset'
import { encodeEmitterCoverage } from '../effects/bloomMask'
import { useDeskMaterials } from '../materials/proceduralTextures'
import { holdsAttention } from '../../core/attention/attentionStatus'
import { createPixelCatDisplay } from '../oled/pixelCatCanvas'
import { oledFragmentShader, oledVertexShader } from '../shaders/oledShader'
import { AssetHitTarget, slotNodeName, useSlotGlow } from './assetPropBindings'

function CoolingVents() {
  const vents = useRef<InstancedMesh>(null)
  useLayoutEffect(() => {
    if (!vents.current) return
    const transform = new Matrix4()
    for (let i = 0; i < 22; i++) {
      transform.makeTranslation((i - 10.5) * 0.084, 0.754, -0.12)
      vents.current.setMatrixAt(i, transform)
    }
    vents.current.instanceMatrix.needsUpdate = true
    vents.current.computeBoundingSphere()
  }, [])

  return (
    <instancedMesh ref={vents} args={[undefined, undefined, 22]} receiveShadow>
      <boxGeometry args={[0.034, 0.010, 0.38]} />
      <meshStandardMaterial color="#323330" roughness={0.80} />
    </instancedMesh>
  )
}

function Nameplate() {
  const print = useMemo(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 768
    canvas.height = 68
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Mattie requires a 2D canvas for chassis markings.')
    ctx.fillStyle = '#343531'
    ctx.font = 'bold 44px Arial, sans-serif'
    ctx.fillText('mattie', 7, 49)
    ctx.textAlign = 'right'
    ctx.font = 'bold 19px monospace'
    ctx.fillText('T–01   /   TERMINAL', 760, 44)
    const map = new CanvasTexture(canvas)
    map.colorSpace = SRGBColorSpace
    map.anisotropy = 4
    return map
  }, [])
  useEffect(() => () => print.dispose(), [print])
  return (
    <mesh position={[0, -0.615, 0.547]}>
      <planeGeometry args={[1.95, 0.172]} />
      <meshStandardMaterial map={print} transparent depthWrite={false} roughness={0.92} />
    </mesh>
  )
}

function PixelDisplay({ screen }: { screen?: Mesh }) {
  const display = useMemo(createPixelCatDisplay, [])
  const uniforms = useMemo(() => ({
    pixelMap: { value: display.texture },
    transitionAge: { value: 2 },
  }), [display])
  const previous = useRef({ mode: '', slot: -1, since: 0, frame: -1 })
  const focus = useDeskStore(state => state.setCameraFocus)
  const [hovered, setHovered] = useState(false)
  useCursor(hovered)
  useEffect(() => () => display.dispose(), [display])
  useLayoutEffect(() => {
    if (!screen) return
    const original = screen.material
    const shader = new ShaderMaterial({
      uniforms, vertexShader: oledVertexShader, fragmentShader: oledFragmentShader, toneMapped: false,
      userData: { bloomEmitter: true },
    })
    shader.onBeforeCompile = encodeEmitterCoverage
    screen.material = shader
    return () => {
      screen.material = original
      shader.dispose()
    }
  }, [screen, uniforms])

  useFrame(({ clock, gl }) => {
    const desk = useDeskStore.getState()
    const { slots, activeSlotIndex, voiceState, voiceMicHot, voiceAudioLevel, voiceAudioBands, oledUrgentAlert, oledDeadline } = desk
    const now = Date.now()
    const mode = resolveOledMode(desk, now)
    const status = mode === 'HOLD' ? 'NEEDS_APPROVAL' : mode
    const matches = (slot: typeof slots[number]) => mode === 'HOLD'
      ? holdsAttention(slot, desk.focus, now, selectEffectiveAttentionContract(desk)) : slot.status === status
    const owner = matches(slots[activeSlotIndex]) ? slots[activeSlotIndex] : slots.find(matches)
    const slot = mode === 'IDLE' ? activeSlotIndex : owner?.slotIndex ?? activeSlotIndex
    const state = previous.current
    const t = clock.elapsedTime
    if (mode !== state.mode || slot !== state.slot) {
      state.since = state.slot < 0 || mode === 'VOICE' ? t - 1 : t
      state.slot = slot
      state.mode = mode
      state.frame = -1
    }
    const age = Math.max(0, t - state.since)
    uniforms.transitionAge.value = age
    const frame = Math.floor(age * (mode === 'VOICE' ? 24 : 7))
    if (frame !== state.frame) {
      const readout = display.draw({
        mode, voiceState, micHot: voiceMicHot, level: voiceAudioLevel, bands: voiceAudioBands,
        deadline: oledUrgentAlert ?? oledDeadline, now, focus: desk.focus,
        deliveredSlots: slots.reduce((mask, item) => item.status === 'COMPLETED' &&
          item.verificationState !== 'ready_unverified' ? mask | (1 << item.slotIndex) : mask, 0),
      }, frame, slot)
      if (gl.domElement.dataset.oledMode !== mode) gl.domElement.dataset.oledMode = mode
      if (gl.domElement.dataset.oledReadout !== readout) gl.domElement.dataset.oledReadout = readout
      state.frame = frame
    }
  })

  const events = {
    onPointerOver: (event: ThreeEvent<PointerEvent>) => { event.stopPropagation(); setHovered(true) },
    onPointerOut: () => setHovered(false),
    onClick: (event: ThreeEvent<MouseEvent>) => { event.stopPropagation(); if (event.delta < 5) focus('terminal') },
  }
  if (screen) return <AssetHitTarget node={screen} {...events} />

  return (
    <mesh
      name="Terminal OLED"
      position={[0, 0.102, 0.610]}
      {...events}
    >
      <planeGeometry args={[2.03, 1.19, 16, 12]} />
      <shaderMaterial onBeforeCompile={encodeEmitterCoverage} userData={{ bloomEmitter: true }} uniforms={uniforms} vertexShader={oledVertexShader} fragmentShader={oledFragmentShader} toneMapped={false} />
    </mesh>
  )
}

function TerminalLed({ index, node }: { index: SlotIndex; node: Object3D }) {
  useSlotGlow(index, undefined, node)
  return null
}

const terminalSlots = [0, 1, 2, 3] as const

export default function MattieTerminal() {
  const asset = usePropAsset('mattie-terminal')
  if (!asset) return <ProceduralTerminal />
  return <group name="Mattie terminal">
    <primitive object={asset.root} dispose={null} />
    <PixelDisplay screen={asset.nodes.get('Terminal_OLED_Screen') as Mesh} />
    {terminalSlots.map(index => <TerminalLed key={index} index={index}
      node={asset.nodes.get(slotNodeName('Terminal_SlotLED_', index))!} />)}
  </group>
}

function ProceduralTerminal() {
  const { metal, graphite, rubber, glass } = useDeskMaterials()
  const beauty = useDeskStore(state => state.inspectorMode === 'beauty')
  return (
    <group name="Mattie terminal">
      <mesh name="Recessed terminal pad" position={[0, 0.009, -0.024]} material={rubber} castShadow receiveShadow>
        <boxGeometry args={[1.91, 0.018, 0.84]} />
      </mesh>
      <RoundedBox args={[1.99, 0.174, 0.91]} radius={0.058} smoothness={2} position={[0, 0.105, -0.024]} material={graphite} castShadow receiveShadow />
      <group position={[0, 0.897, 0]} rotation={[-0.075, 0, 0]}>
        <RoundedBox args={[2.45, 1.50, 1.09]} radius={0.105} smoothness={4} material={metal} castShadow receiveShadow />
        <CoolingVents />
        <RoundedBox args={[2.28, 1.32, 0.093]} radius={0.046} smoothness={4} position={[0, 0.097, 0.544]} material={graphite} castShadow receiveShadow />
        <RoundedBox args={[2.105, 1.247, 0.044]} radius={0.020} smoothness={3} position={[0, 0.102, 0.581]} receiveShadow>
          <meshStandardMaterial color="#101213" roughness={0.35} metalness={0.21} />
        </RoundedBox>
        <PixelDisplay />
        <RoundedBox name="OLED mineral glass" visible={beauty} material={glass} raycast={() => null}
          args={[2.035, 1.193, 0.016]} radius={0.0075} bevelSegments={2} position={[0, 0.102, 0.616]} />
        <Nameplate />
        {[-1.104, 1.104].map(x => (
          <group key={x} position={[x, -0.615, 0.543]}>
            <mesh rotation={[Math.PI / 2, 0, 0]} receiveShadow>
              <cylinderGeometry args={[0.023, 0.023, 0.009, 12]} />
              <meshStandardMaterial color="#858782" metalness={0.72} roughness={0.4} />
            </mesh>
            <mesh position={[0, 0, 0.006]} rotation={[0, 0, x]}>
              <boxGeometry args={[0.027, 0.004, 0.002]} />
              <meshStandardMaterial color="#50524f" roughness={0.65} />
            </mesh>
          </group>
        ))}
      </group>
    </group>
  )
}
