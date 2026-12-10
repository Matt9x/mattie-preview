import { useEffect, useMemo, useRef } from 'react'
import { RoundedBox } from '@react-three/drei'
import { createPortal, useFrame } from '@react-three/fiber'
import { CanvasTexture, LinearFilter, SRGBColorSpace } from 'three'
import { useDeskStore } from '../../core/deskStore'
import { displayedFocusPhase, formatFocusCountdown, type RunningFocusPhase } from '../../core/focusState'
import { usePropAsset } from '../assets/usePropAsset'
import { useDeskMaterials } from '../materials/proceduralTextures'

const WIDTH = 768
const HEIGHT = 244
const CARD_W = 156
const CARD_H = 214
const CARD_Y = 15
const HALF = CARD_H / 2
const POSITIONS = [36, 204, 408, 576]
const FLIP_MS = 245
const pair = (number: number) => String(number).padStart(2, '0')

function readout(now: number, remainingSec?: number) {
  if (remainingSec !== undefined) return formatFocusCountdown(remainingSec).replace(':', '')
  const time = new Date(now)
  return pair(time.getHours()) + pair(time.getMinutes())
}

function createClockFace() {
  const digits = document.createElement('canvas')
  digits.width = CARD_W * 10
  digits.height = CARD_H
  const glyph = digits.getContext('2d')!
  glyph.textAlign = 'center'
  glyph.textBaseline = 'middle'
  glyph.font = '700 187px Arial, Helvetica, sans-serif'
  for (let digit = 0; digit < 10; digit++) {
    const x = digit * CARD_W
    const finish = glyph.createLinearGradient(0, 0, 0, CARD_H)
    finish.addColorStop(0, '#32332f')
    finish.addColorStop(0.49, '#252622')
    finish.addColorStop(0.5, '#31322d')
    finish.addColorStop(1, '#292a26')
    glyph.fillStyle = finish
    glyph.beginPath()
    glyph.roundRect(x + 1, 1, CARD_W - 2, CARD_H - 2, 7)
    glyph.fill()
    glyph.fillStyle = '#f3f0df'
    glyph.fillText(String(digit), x + CARD_W / 2, HALF + 7)
  }

  const canvas = document.createElement('canvas')
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const ctx = canvas.getContext('2d')!

  function half(value: string, x: number, lower: boolean, scale = 1) {
    if (scale < 0.001) return
    const height = HALF * scale
    ctx.drawImage(digits, Number(value) * CARD_W, lower ? HALF : 0, CARD_W, HALF,
      x, lower ? CARD_Y + HALF : CARD_Y + HALF - height, CARD_W, height)
  }

  function paint(previous: string, current: string, progress: number, focusPhase: RunningFocusPhase | null = null, paused = false) {
    ctx.fillStyle = '#1a1b18'
    ctx.fillRect(0, 0, WIDTH, HEIGHT)
    for (let i = 0; i < POSITIONS.length; i++) {
      const x = POSITIONS[i]
      const flipping = progress < 1 && previous[i] !== current[i]
      half(current[i], x, false)
      half(flipping ? previous[i] : current[i], x, true)
      if (flipping) {
        // First the printed upper leaf falls toward the lens; then its reverse
        // unfolds over the previous lower digit on the same central spindle.
        const angle = progress * Math.PI
        const lower = progress >= 0.5
        const scale = Math.abs(Math.cos(angle))
        half(lower ? current[i] : previous[i], x, lower, scale)
        ctx.fillStyle = 'rgba(7,8,7,' + (0.44 * Math.sin(angle)).toFixed(3) + ')'
        const h = HALF * scale
        ctx.fillRect(x, CARD_Y + HALF - (lower ? 0 : h), CARD_W, h)
      }
      ctx.fillStyle = '#111310'
      ctx.fillRect(x, CARD_Y + HALF - 1, CARD_W, 4)
      ctx.fillStyle = '#62635b'
      ctx.fillRect(x + 1, CARD_Y + HALF, 6, 3)
      ctx.fillRect(x + CARD_W - 7, CARD_Y + HALF, 6, 3)
    }
    ctx.fillStyle = '#d4d2c4'
    for (const y of [HEIGHT * 0.37, HEIGHT * 0.63]) {
      ctx.beginPath()
      ctx.arc(WIDTH / 2, y, 6, 0, 2 * Math.PI)
      ctx.fill()
    }
    if (focusPhase) {
      ctx.fillStyle = focusPhase === 'break' ? '#b8aea0' : '#f5f0e6'
      ctx.globalAlpha = paused ? 0.5 : 1
      ctx.beginPath()
      ctx.arc(WIDTH / 2, 24, 4, 0, 2 * Math.PI)
      ctx.fill()
      ctx.globalAlpha = 1
    }
  }

  const initialTime = readout(Date.now())
  paint(initialTime, initialTime, 1)
  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  texture.magFilter = LinearFilter
  texture.anisotropy = 4
  return { texture, paint, initialTime }
}

export default function FlipClock() {
  const asset = usePropAsset('flip-clock')
  const { graphite, metal, rubber, glass } = useDeskMaterials()
  const beauty = useDeskStore(state => state.inspectorMode === 'beauty')
  const face = useMemo(createClockFace, [])
  const timing = useRef({
    before: face.initialTime, current: face.initialTime, flippedAt: 0, animating: false,
    focusPhase: null as RunningFocusPhase | null, paused: false, lastUnit: -1,
  })
  useEffect(() => () => face.texture.dispose(), [face])
  useFrame(({ gl }) => {
    const now = Date.now()
    const desk = useDeskStore.getState()
    const focusPhase = displayedFocusPhase(desk.focus)
    const paused = desk.focus.phase === 'paused'
    const state = timing.current
    const unit = focusPhase ? desk.focus.remainingSec : Math.floor(now / 60_000)
    if (unit === state.lastUnit && focusPhase === state.focusPhase && paused === state.paused && !state.animating) return
    const next = readout(now, focusPhase ? desk.focus.remainingSec : undefined)
    const indicatorChanged = focusPhase !== state.focusPhase || paused !== state.paused
    state.focusPhase = focusPhase
    state.paused = paused
    if (state.lastUnit !== unit || indicatorChanged) gl.domElement.dataset.clockReadout = next.slice(0, 2) + ':' + next.slice(2)
    state.lastUnit = unit
    if (next !== state.current) {
      state.before = state.current
      state.current = next
      state.flippedAt = now
      state.animating = true
    }
    if (!state.animating && !indicatorChanged) return
    const progress = state.animating ? Math.min(1, Math.max(0, (now - state.flippedAt) / FLIP_MS)) : 1
    face.paint(state.before, state.current, progress, focusPhase, paused)
    face.texture.needsUpdate = true
    state.animating = progress < 1
  })

  const display = (position: [number, number, number]) => <mesh position={position} name="Flip clock digits">
    <planeGeometry args={[1.343, 0.427]} />
    <meshStandardMaterial map={face.texture} roughness={0.86} emissiveMap={face.texture}
      emissive="#ffffff" emissiveIntensity={0.10} />
  </mesh>

  if (asset) return <group name="Flip clock">
    <primitive object={asset.root} dispose={null} />
    {createPortal(display([0, 0, 0.001]), asset.nodes.get('Clock_Face_Anchor')!)}
  </group>

  return (
    <group name="Flip clock">
      {[-0.50, 0.50].map(x => (
        <group key={x} position={[x, 0, -0.015]}>
          <mesh position-y={0.009} material={rubber} castShadow receiveShadow>
            <boxGeometry args={[0.165, 0.018, 0.30]} />
          </mesh>
          <mesh position-y={0.052} material={graphite} castShadow>
            <boxGeometry args={[0.17, 0.069, 0.31]} />
          </mesh>
        </group>
      ))}
      <group position={[0, 0.382, 0]} rotation={[-0.11, 0, 0]}>
        <RoundedBox args={[1.50, 0.61, 0.54]} radius={0.061} smoothness={3} material={metal} castShadow receiveShadow />
        <RoundedBox args={[1.414, 0.517, 0.042]} radius={0.029} smoothness={3}
          position={[0, 0.01, 0.266]} material={graphite} />
        {display([0, 0.013, 0.289])}
        <RoundedBox name="Clock mineral glass" visible={beauty} material={glass} raycast={() => null}
          args={[1.36, 0.447, 0.014]} radius={0.0065} bevelSegments={2} position={[0, 0.013, 0.296]} />
        <group position={[-0.754, -0.025, -0.07]} rotation={[0, 0, Math.PI / 2]}>
          <mesh material={graphite} castShadow>
            <cylinderGeometry args={[0.092, 0.092, 0.038, 32]} />
          </mesh>
          <mesh position={[0, 0.018, 0]} material={metal}>
            <cylinderGeometry args={[0.071, 0.086, 0.022, 32]} />
          </mesh>
          <mesh position={[0, 0.031, 0]} material={graphite} rotation={[0, 0.7, 0]}>
            <boxGeometry args={[0.071, 0.004, 0.009]} />
          </mesh>
        </group>
      </group>
    </group>
  )
}
