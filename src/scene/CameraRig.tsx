import { OrbitControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ElementRef } from 'react'
import { MathUtils, PerspectiveCamera, Vector2, Vector3 } from 'three'
import { initialCalmCameraGlide, reduceCalmCameraGlide, type CalmChoreography } from '../core/attention/calmChoreography'
import { useDeskStore, takeLocalControl, type CameraFocus } from '../core/deskStore'

const overviewDirection = new Vector3(-0.53, 0.70, 1).normalize()
const terminalDirection = new Vector3(-0.24, 0.30, 1).normalize()
const deckDirection = new Vector3(-0.30, 0.91, 1).normalize()
const interventionDirection = new Vector3(-0.30, 0.52, 1).normalize()
const interventionGlideSeconds = 0.65

interface CameraFraming {
  target: Vector3
  offset: Vector2
  position: Vector3
}

// Shifting the projection keeps the orbit pivot on the OLED as the user turns the model.
function shiftFrame(camera: PerspectiveCamera, width: number, height: number, shift: Vector2) {
  if (shift.lengthSq() > 1e-10) {
    camera.setViewOffset(width, height, shift.x * width, shift.y * height, width, height)
  } else if (camera.view?.enabled) {
    camera.clearViewOffset()
  }
}

export default function CameraRig({ onTerminalFramed, phase = 'ambient', cameraTarget = 'ambient',
  choreographyBlocked = false }: Partial<Pick<CalmChoreography, 'phase' | 'cameraTarget'>> & {
  onTerminalFramed: (framed: boolean) => void
  choreographyBlocked?: boolean
}) {
  const controls = useRef<ElementRef<typeof OrbitControls>>(null)
  const camera = useThree(s => s.camera) as PerspectiveCamera
  const { width, height } = useThree(s => s.size)
  const focus = useDeskStore(s => s.cameraFocus)
  const lastFocus = useRef<CameraFocus>()
  const explicitMove = useRef(false)
  const manualControl = useRef(false)
  const orbiting = useRef(false)
  const shift = useRef(new Vector2())
  const glide = useRef(initialCalmCameraGlide)
  const glideElapsed = useRef(0)
  const beautyPose = useRef<CameraFraming>()
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() =>
    window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setPrefersReducedMotion(media.matches)
    media.addEventListener('change', onChange)
    onChange()
    return () => media.removeEventListener('change', onChange)
  }, [])
  const framing = useMemo(() => {
    const aspect = width / Math.max(1, height)
    const sheet = width <= 700 && height > width
    const target = new Vector3()
    const offset = new Vector2()
    let direction = overviewDirection
    let frameHeight: number
    if (focus === 'terminal') {
      direction = terminalDirection
      target.set(-0.75, 1.04, 0.52)
      // Match the right-side HUD panel's width and inset so all three props fit beside it.
      const stageWidth = width - Math.min(390, width * 0.42) - MathUtils.clamp(width * 0.036, 15, 64)
      const narrowStageShift = Math.max(0, (0.65 - stageWidth / Math.max(1, width)) / 2)
      offset.set(sheet ? 0 : 0.285 + narrowStageShift, sheet ? 0.21 : 0.035)
      frameHeight = sheet ? Math.max(5.55, 3.05 / aspect)
        : Math.max(5.3, 9.1 / aspect, 5.75 * height / Math.max(1, stageWidth))
    } else if (focus === 'deck') {
      direction = deckDirection
      target.set(1.64, 0.12, 1.02)
      frameHeight = Math.max(3.65, 3.65 / aspect)
    } else {
      target.set(0, sheet ? 0.68 : 0.20, 0)
      // Retain the landscape composition and let horizontal fit take precedence in portrait.
      const landscape = MathUtils.smoothstep(aspect, 0.85, 1.65)
      frameHeight = Math.max(8.9, MathUtils.lerp(10.6, 12.6, landscape) / aspect)
    }
    const distance = frameHeight / (2 * Math.tan(MathUtils.degToRad(camera.fov / 2)))
    return { target, offset, position: target.clone().addScaledVector(direction, distance) }
  }, [camera.fov, focus, width, height])
  const interventionFraming = useMemo(() => {
    const aspect = width / Math.max(1, height)
    const sheet = width <= 700 && height > width
    const target = new Vector3(0.36, 0.72, 0.44)
    const offset = new Vector2(sheet ? 0 : 0.18, sheet ? 0.10 : 0.025)
    const frameHeight = sheet ? Math.max(6.4, 6.2 / aspect) : Math.max(6.05, 9.3 / aspect)
    const distance = frameHeight / (2 * Math.tan(MathUtils.degToRad(camera.fov / 2)))
    return { target, offset, position: target.clone().addScaledVector(interventionDirection, distance) }
  }, [camera.fov, width, height])
  const maxDistance = Math.max(34, 34 * height / Math.max(1, width), framing.position.distanceTo(framing.target))

  useLayoutEffect(() => {
    if (!controls.current || !width || !height) return
    const initializing = lastFocus.current === undefined
    const focusChanged = focus !== lastFocus.current
    lastFocus.current = focus
    if (focusChanged) {
      glide.current = { phase: glide.current.phase, target: null, returnToAmbient: false }
      beautyPose.current = undefined
      manualControl.current = false
    } else if (manualControl.current || glide.current.target || glide.current.returnToAmbient) {
      shiftFrame(camera, width, height, shift.current)
      return
    }
    if (initializing || prefersReducedMotion) {
      camera.position.copy(framing.position)
      controls.current.target.copy(framing.target)
      shift.current.copy(framing.offset)
      shiftFrame(camera, width, height, shift.current)
      controls.current.update()
      onTerminalFramed(focus === 'terminal')
      explicitMove.current = false
    } else {
      onTerminalFramed(false)
      explicitMove.current = true
    }
  }, [camera, focus, framing, width, height, onTerminalFramed, prefersReducedMotion])

  useLayoutEffect(() => {
    if (!controls.current || !width || !height) return
    const previous = glide.current
    const next = reduceCalmCameraGlide(previous, { type: 'phase', phase, cameraTarget, prefersReducedMotion,
      orbiting: orbiting.current, blocked: choreographyBlocked || focus !== 'overview' })
    glide.current = next
    if (!next.returnToAmbient) beautyPose.current = undefined
    if (next.phase !== previous.phase && !orbiting.current) manualControl.current = false
    if (!next.target || next.target === previous.target) return
    if (next.target === 'intervention' && !beautyPose.current) {
      // Keep the user's Beauty pose, including a manual orbit or pan before the interruption.
      beautyPose.current = explicitMove.current ? framing : {
        target: controls.current.target.clone(), offset: shift.current.clone(), position: camera.position.clone(),
      }
    }
    explicitMove.current = false
    glideElapsed.current = 0
  }, [camera, cameraTarget, choreographyBlocked, focus, framing, height, phase, prefersReducedMotion, width])

  useFrame((_, delta) => {
    const autoTarget = glide.current.target
    if ((!explicitMove.current && !autoTarget) || !controls.current) return
    const destination = autoTarget === 'intervention' ? interventionFraming
      : autoTarget === 'ambient' ? beautyPose.current ?? framing : framing
    const step = 1 - Math.exp(autoTarget ? -9 * delta : -7 * Math.min(delta, 0.12))
    camera.position.lerp(destination.position, step)
    controls.current.target.lerp(destination.target, step)
    shift.current.lerp(destination.offset, step)
    if (autoTarget) glideElapsed.current += delta
    const settled = autoTarget ? glideElapsed.current >= interventionGlideSeconds
      : camera.position.distanceToSquared(destination.position) + controls.current.target.distanceToSquared(destination.target) < 0.00001
    if (settled) {
      camera.position.copy(destination.position)
      controls.current.target.copy(destination.target)
      shift.current.copy(destination.offset)
      onTerminalFramed(focus === 'terminal')
      explicitMove.current = false
      if (autoTarget === 'ambient') beautyPose.current = undefined
      glide.current = reduceCalmCameraGlide(glide.current, { type: 'finished' })
    }
    shiftFrame(camera, width, height, shift.current)
    controls.current.update()
  }, -2)

  return <OrbitControls ref={controls} makeDefault
    rotateSpeed={0.48} panSpeed={0.45} zoomSpeed={0.6} dampingFactor={0.10} minDistance={5.5} maxDistance={maxDistance}
    minAzimuthAngle={-0.87} maxAzimuthAngle={-0.08}
    minPolarAngle={0.70} maxPolarAngle={1.31}
    onStart={() => {
      takeLocalControl(true)
      orbiting.current = true
      manualControl.current = true
      if (explicitMove.current) onTerminalFramed(focus === 'terminal')
      explicitMove.current = false
      glide.current = reduceCalmCameraGlide(glide.current, { type: 'orbit-start' })
      if (!glide.current.returnToAmbient) beautyPose.current = undefined
    }} onEnd={() => { orbiting.current = false; takeLocalControl(false) }} />
}
