import { Environment, Lightformer } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import {
  BufferGeometry, Color, CustomBlending, DirectionalLight, DoubleSide, Float32BufferAttribute,
  HemisphereLight, MathUtils, Mesh, OneFactor, PointLight, ShaderMaterial, SrcAlphaFactor, Vector3, ZeroFactor,
} from 'three'
import { useDeskStore } from '../../core/deskStore'
import { shaftFragment, shaftVertex } from '../shaders/volumetricShaftShader'
import DustMotes from './DustMotes'

// Scene-linear backdrops calibrated through the final ACES pass for the original
// display swatches (#141820, #D8C3A9, #EAE7E0). They do not illuminate the room.
const backdrops = [
  new Color(0.01931, 0.02315, 0.03175),
  new Color(0.73109, 0.47657, 0.29268),
  new Color(1.32623, 1.17209, 0.89390),
]
const sunlight = [new Color('#BBD2FF'), new Color('#FFB467'), new Color('#FFF7E8')]
const bounce = [new Color('#ABC6EC'), new Color('#F9DDCB'), new Color('#FFFCF7')]
const underfill = [new Color('#353B49'), new Color('#9A806B'), new Color('#ABA298')]
const kelvinColors = [new Color('#F4B97C'), new Color('#FFFAF0'), new Color('#DCE6F4')]
const cloudyBackdrop = new Color(0.68, 0.69, 0.70)
const cloudyFill = new Color('#EFF1F0')
const cloudyGround = new Color('#A39D92')
const rainyBounce = new Color('#C4CDD2')

function between(a: number, b: number, c: number, value: number) {
  return value < 0.5 ? MathUtils.lerp(a, b, value * 2) : MathUtils.lerp(b, c, value * 2 - 1)
}

function blend(out: Color, colors: Color[], elevation: number) {
  const lo = elevation < 0.5 ? 0 : 1
  return out.lerpColors(colors[lo], colors[lo + 1], elevation * 2 - lo)
}

interface AtmosphereLight {
  elevation: number
  slope: number
  drift: number
  strength: number
  color: Color
}

function Atmosphere({ light, dust }: { light: MutableRefObject<AtmosphereLight>; dust: MutableRefObject<number> }) {
  const lightSheets = useRef<Mesh<BufferGeometry, ShaderMaterial>>(null)
  const geometry = useMemo(() => {
    const positions: number[] = []
    const uvs: number[] = []
    const indices: number[] = []
    for (let i = 0; i < 4; i++) {
      // Alternate open slats in the upper half of the window.
      const y = 0.34 + (3.04 + i * 2) * 0.208
      const base = i * 4
      positions.push(3.69, y, -1.94, 3.69, y, -1.94, 3.69, y, 1.94, 3.69, y, 1.94)
      uvs.push(0, 0, 1, 0, 1, 1, 0, 1)
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
    }
    const volume = new BufferGeometry()
    volume.setAttribute('position', new Float32BufferAttribute(positions, 3))
    volume.setAttribute('uv', new Float32BufferAttribute(uvs, 2))
    volume.setIndex(indices)
    return volume
  }, [])
  const uniforms = useMemo(() => ({
    uSlope: { value: 0.54 }, uDrift: { value: -0.28 }, uIntensity: { value: 0.04 }, uColor: { value: new Color() },
  }), [])
  useEffect(() => () => geometry.dispose(), [geometry])
  useFrame(() => {
    const { elevation, slope, drift, strength, color } = light.current
    lightSheets.current!.visible = strength * elevation > 0.025 && useDeskStore.getState().inspectorMode === 'beauty'
    if (!lightSheets.current!.visible) return
    uniforms.uSlope.value = slope
    uniforms.uDrift.value = drift
    uniforms.uIntensity.value = between(0, 0.099, 0.029, elevation) * strength
    uniforms.uColor.value.copy(color)
  })
  return <>
    <mesh ref={lightSheets} geometry={geometry} name="Window light shafts" userData={{ inspectorExempt: true }}
      frustumCulled={false} renderOrder={2} raycast={() => null}>
      <shaderMaterial uniforms={uniforms} vertexShader={shaftVertex} fragmentShader={shaftFragment}
        side={DoubleSide} blending={CustomBlending} blendSrc={SrcAlphaFactor} blendDst={OneFactor}
        blendSrcAlpha={ZeroFactor} blendDstAlpha={OneFactor} depthWrite={false} transparent />
    </mesh>
    <DustMotes strength={dust} />
  </>
}

const groundVertex = /* glsl */ `
  varying vec2 vFloor;
  void main() {
    vFloor = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`
const groundFragment = /* glsl */ `
  varying vec2 vFloor;
  void main() {
    vec2 q = abs(vFloor) - vec2(3.35, 1.81);
    float edge = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
    float occlusion = 0.205 * exp(-1.65 * pow(max(edge, 0.0), 2.0));
    gl_FragColor = vec4(0.062, 0.054, 0.043, occlusion);
    #include <colorspace_fragment>
  }
`

export default function StudioLighting({ focusDimFactor = 0 }: { focusDimFactor?: number }) {
  const sun = useRef<DirectionalLight>(null)
  const fill = useRef<DirectionalLight>(null)
  const sky = useRef<HemisphereLight>(null)
  const windowBounce = useRef<PointLight>(null)
  const scene = useThree(state => state.scene)
  const background = useMemo(() => new Color(), [])
  const aim = useMemo(() => new Vector3(), [])
  const shadowPosition = useMemo(() => new Vector3(11, 5.83, 3.08), [])
  const targetColor = useMemo(() => new Color(), [])
  const liveColor = useMemo(() => new Color(), [])
  const elevation = useRef(useDeskStore.getState().sunElevation)
  const dim = useRef(focusDimFactor)
  const wetness = useRef(0)
  const live = useRef(0)
  const dust = useRef(0)
  const atmosphere = useRef<AtmosphereLight>({
    elevation: 1, slope: 0.53, drift: -0.28, strength: 1, color: sunlight[2],
  })
  const lastShadow = useRef(-10)
  useEffect(() => {
    const previous = scene.background
    scene.background = background
    return () => { scene.background = previous }
  }, [scene, background])
  useFrame(({ clock }, dt) => {
    const state = useDeskStore.getState()
    const step = Math.min(dt, 0.12)
    const blendStep = 1 - Math.exp(-6.5 * step)
    dim.current = MathUtils.lerp(dim.current, focusDimFactor, blendStep)
    const fillBalance = 1 - dim.current
    const next = MathUtils.damp(elevation.current, state.sunElevation, 7.5, step)
    elevation.current = Math.abs(next - state.sunElevation) < 0.001 ? state.sunElevation : next
    const value = elevation.current
    const solar = state.solarPreset
    const cloud = state.weather === 'rain' ? 1 : state.weather === 'overcast' ? 0.88 : state.weather === 'partly-cloudy' ? 0.25 : 0
    wetness.current = MathUtils.lerp(wetness.current, cloud, blendStep)
    live.current = MathUtils.lerp(live.current, Number(state.lightingPreset === 'live'), blendStep)
    const wet = wetness.current
    const realTime = live.current
    const sunlightStrength = 1 - 0.93 * wet
    const source = sun.current!
    const ambient = sky.current!
    const reflected = windowBounce.current!
    blend(background, backdrops, value)
    background.lerp(cloudyBackdrop, wet * value * 0.88)
    background.multiplyScalar(fillBalance)
    blend(ambient.color, bounce, value).lerp(cloudyFill, wet * value)
    blend(ambient.groundColor, underfill, value).lerp(cloudyGround, wet * value * 0.5)
    blend(targetColor, sunlight, value).lerp(cloudyFill, wet)
    const kelvin = solar.colorTemperature
    if (kelvin < 5500) liveColor.lerpColors(kelvinColors[0], kelvinColors[1], MathUtils.clamp((kelvin - 2800) / 2700, 0, 1))
    else liveColor.lerpColors(kelvinColors[1], kelvinColors[2], MathUtils.clamp((kelvin - 5500) / 1800, 0, 1))
    targetColor.lerp(liveColor, realTime)
    source.color.lerp(targetColor, blendStep)
    const slope = between(0.4, 0.31, 0.53, value)
    const drift = between(-0.18, -0.35, -0.28, value)
    const [east, up, north] = solar.sunVector
    // Keep the key outside the model's east-facing aperture. Bounce supplies the studio
    // when the actual sun is behind the opening or below the horizon.
    const aperture = Math.max(0.42, east)
    const liveSlope = MathUtils.clamp(up / aperture, 0.16, 1.10)
    const liveDrift = MathUtils.clamp(-north / aperture, -0.67, 0.67)
    aim.set(11, 11 * MathUtils.lerp(slope, liveSlope, realTime), -11 * MathUtils.lerp(drift, liveDrift, realTime))
    source.position.lerp(aim, blendStep)
    const elapsed = clock.elapsedTime - lastShadow.current
    if ((elapsed > 0.095 && shadowPosition.distanceToSquared(source.position) > 0.000003) || (elapsed > 0.33 && state.demoRunning)) {
      source.shadow.needsUpdate = true
      lastShadow.current = clock.elapsedTime
      shadowPosition.copy(source.position)
    }
    const softness = MathUtils.lerp(wet * 0.89, solar.shadowSoftness, realTime)
    source.shadow.radius = 0.75 + 4.25 * softness
    source.shadow.intensity = 1 - 0.57 * softness
    const key = MathUtils.lerp(between(0.56, 3.55, 3.95, value) * (1 - 0.80 * wet), solar.directIntensity, realTime)
    source.intensity = MathUtils.lerp(source.intensity, key, blendStep)
    const fillTarget = MathUtils.lerp(between(0.25, 0.78, 0.93, value) * (1 - 0.14 * wet), solar.ambientFillIntensity, realTime)
    ambient.intensity = MathUtils.lerp(ambient.intensity, fillTarget * fillBalance, blendStep)
    fill.current!.intensity = between(0.13, 0.40, 0.55, value) * (1 + 0.15 * wet) * fillBalance
    scene.environmentIntensity = between(0.14, 0.57, 0.76, value) * (1 - 0.17 * wet) * (1 - 0.6 * dim.current)
    reflected.intensity = between(0.12, 4.1, 5.7, value) * (1 - 0.50 * wet) * fillBalance
    reflected.color.copy(source.color).lerp(cloudyFill, wet * 0.65)
    if (state.weather === 'rain') reflected.color.lerp(rainyBounce, wet * 0.18)
    atmosphere.current.elevation = value
    atmosphere.current.slope = MathUtils.clamp(source.position.y / source.position.x, 0.16, 0.85)
    atmosphere.current.drift = -source.position.z / source.position.x
    atmosphere.current.strength = sunlightStrength
    atmosphere.current.color = source.color
    dust.current = value * sunlightStrength
  })
  return <>
    <Environment resolution={256} frames={1}>
      <color attach="background" args={['#777571']} />
      <Lightformer position={[-3.6, 6, 3.2]} scale={[8, 5, 1]} intensity={3.2} color="#FFF8ED" />
      <Lightformer position={[5, 2.8, -1.2]} scale={[1.8, 6, 1]} intensity={4.0} color="#FEFEF9" />
      <Lightformer position={[-4, 1.2, 2]} scale={[2.7, 0.65, 1]} intensity={1.6} color="#DEE7EA" />
      <Lightformer position={[1, 1.2, 6]} scale={[6, 2, 1]} intensity={1.15} color="#FFEEE1" />
    </Environment>
    <pointLight ref={windowBounce} position={[2.95, 2.75, 0.7]} color="#FFF3DC" intensity={5.7} distance={12} />
    <hemisphereLight ref={sky} args={['#FFFCF7', '#ABA298', 0.93]} />
    <directionalLight ref={fill} position={[-4.2, 5.2, 5.8]} color="#F4F3EF" intensity={0.55} />
    <directionalLight ref={sun} position={[11, 5.83, 3.08]} intensity={3.95} castShadow
      shadow-mapSize-width={2048} shadow-mapSize-height={2048}
      shadow-camera-left={-4.45} shadow-camera-right={4.45} shadow-camera-top={4.5} shadow-camera-bottom={-4.5}
      shadow-camera-near={3} shadow-camera-far={22} shadow-bias={-0.00016} shadow-normalBias={0.012}
      shadow-autoUpdate={false} shadow-needsUpdate />
    <mesh name="Studio contact shadow" rotation-x={-Math.PI / 2} position={[-0.12, -0.84, 0.085]}
      userData={{ inspectorExempt: true }} renderOrder={-2} raycast={() => null}>
      <planeGeometry args={[16, 12]} />
      <shaderMaterial vertexShader={groundVertex} fragmentShader={groundFragment} transparent depthWrite={false} />
    </mesh>
    <Atmosphere light={atmosphere} dust={dust} />
  </>
}
