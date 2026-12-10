import { useFrame } from '@react-three/fiber'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Color, DoubleSide, InstancedMesh, MathUtils, Mesh, Object3D, ShaderMaterial, Shape } from 'three'
import { useDeskStore } from '../../core/deskStore'
import { useAssetStore } from '../assets/assetStore'
import { propPlacements } from '../assets/propPlacements'
import { rainGlassStyle, rainGlassTint, rainGlassVisible } from '../assets/rainGlassStyle'
import { usePropAsset } from '../assets/usePropAsset'
import { useDeskMaterials } from '../materials/proceduralTextures'

const bladeCount = 10
const sill = 0.34
const lintel = 2.42
const frameDepth = 0.21
const openingLength = 4.24
const dryBladeAngle = -0.22

function smoothAngle(current: number, target: number, dt: number) {
  const next = MathUtils.damp(current, target, 7.5, Math.min(dt, 0.12))
  return Math.abs(next - target) < 0.0001 ? target : next
}

// The formed aluminium section has a shallow crown that catches a narrow highlight.
function Blades() {
  const ref = useRef<InstancedMesh>(null)
  const tilt = useRef(0)
  const blade = useMemo(() => new Object3D(), [])
  const section = useMemo(() => {
    const shape = new Shape()
    shape.moveTo(-0.088, -0.014)
    shape.quadraticCurveTo(0, 0.018, 0.088, 0.002)
    shape.lineTo(0.088, 0.018)
    shape.quadraticCurveTo(0, 0.034, -0.088, 0.002)
    shape.closePath()
    return shape
  }, [])
  const extrude = useMemo(() => ({ depth: openingLength, bevelEnabled: false, curveSegments: 5 }), [])
  const setBlades = useCallback((offset: number) => {
    blade.rotation.z = dryBladeAngle + offset
    for (let i = 0; i < bladeCount; i++) {
      blade.position.set(0, sill + (i + 0.55) * (lintel - sill) / bladeCount, -openingLength / 2)
      blade.updateMatrix()
      ref.current!.setMatrixAt(i, blade.matrix)
    }
    ref.current!.instanceMatrix.needsUpdate = true
    ref.current!.boundingSphere = null
  }, [blade])
  useLayoutEffect(() => {
    tilt.current = rainGlassStyle(useDeskStore.getState().weather, false).slatOffset
    setBlades(tilt.current)
  }, [setBlades])
  useFrame((_, dt) => {
    const target = rainGlassStyle(useDeskStore.getState().weather, false).slatOffset
    const next = smoothAngle(tilt.current, target, dt)
    if (tilt.current === next) return
    tilt.current = next
    if (ref.current) setBlades(next)
  })
  return (
    <instancedMesh ref={ref} name="Formed venetian blades" args={[undefined, undefined, bladeCount]} castShadow receiveShadow>
      <extrudeGeometry args={[section, extrude]} />
      <meshStandardMaterial color="#DAD6CA" metalness={0.28} roughness={0.43} side={DoubleSide} />
    </instancedMesh>
  )
}

const skyTop = [new Color('#253247'), new Color('#EED5B3'), new Color('#F7F7F1')]
const skyBottom = [new Color('#19232F'), new Color('#DDA67A'), new Color('#E4E2D8')]
const cloudTop = new Color('#DDE0DE')
const cloudBottom = new Color('#AEB4B0')
const warmReflection = new Color('#E3B585')
const rainTop = new Color(rainGlassTint)
const rainBottom = new Color('#8796A1')

const glazingVertex = `varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`
const glazingFragment = `varying vec2 vUv;
  uniform vec3 uTop, uBottom;
  void main() {
    float sky = smoothstep(0.0, 1.12, vUv.y + 0.13 * vUv.x);
    gl_FragColor = vec4(mix(uBottom, uTop, sky), 1.0);
    #include <colorspace_fragment>
  }`

function useGlazingUniforms() {
  const elevation = useRef(useDeskStore.getState().sunElevation)
  const diffuse = useRef(0)
  const slate = useRef(0)
  const uniforms = useMemo(() => ({ uTop: { value: new Color() }, uBottom: { value: new Color() } }), [])
  useFrame((_, dt) => {
    const state = useDeskStore.getState()
    const wet = state.weather === 'rain' || state.weather === 'overcast'
    const step = Math.min(dt, 0.12)
    diffuse.current = MathUtils.damp(diffuse.current, wet ? 0.93 : state.weather === 'partly-cloudy' ? 0.3 : 0, 6, step)
    slate.current = smoothAngle(slate.current, state.weather === 'rain' ? 0.66 : 0, dt)
    elevation.current = MathUtils.damp(elevation.current, state.sunElevation, 7.5, step)
    const lo = elevation.current < 0.5 ? 0 : 1
    const t = elevation.current * 2 - lo
    const cloud = diffuse.current * elevation.current
    uniforms.uTop.value.lerpColors(skyTop[lo], skyTop[lo + 1], t).lerp(cloudTop, cloud).lerp(rainTop, slate.current * elevation.current)
    uniforms.uBottom.value.lerpColors(skyBottom[lo], skyBottom[lo + 1], t).lerp(cloudBottom, cloud).lerp(rainBottom, slate.current * elevation.current)
  })
  return uniforms
}

function Glazing() {
  const uniforms = useGlazingUniforms()
  return (
    <mesh name="Window glazing" position={[0.1, (sill + lintel) / 2, 0]} rotation-y={-Math.PI / 2}>
      <planeGeometry args={[openingLength, lintel - sill]} />
      <shaderMaterial uniforms={uniforms} vertexShader={glazingVertex} fragmentShader={glazingFragment} />
    </mesh>
  )
}

function useRainShaders() {
  const wet = useDeskStore(state => state.weather === 'rain' || state.weather === 'overcast')
  const [shaders, setShaders] = useState<typeof import('../shaders/rainGlassShader')>()
  useEffect(() => {
    if (!wet || shaders) return
    let mounted = true
    void import('../shaders/rainGlassShader').then(module => {
      if (mounted) setShaders(module)
    }, () => {})
    return () => { mounted = false }
  }, [shaders, wet])
  return shaders
}

function useRainUniforms(pane: { readonly current: Mesh | null }, shaderReady: boolean) {
  const uniforms = useMemo(() => ({
    uTime: { value: 0 },
    uRainIntensity: { value: 0 },
    uSkyColor: { value: new Color() },
    uWarmAccent: { value: new Color() },
    uOpacity: { value: 0.9 },
  }), [])
  useFrame(({ clock }, dt) => {
    const { weather, weatherOverride, liveEnvironment, sunElevation, lampOn, inspectorMode } = useDeskStore.getState()
    const style = rainGlassStyle(weather, weatherOverride !== null, liveEnvironment.precipitation)
    const strength = uniforms.uRainIntensity
    strength.value = style.intensity > 0 ? MathUtils.damp(strength.value, style.intensity, 6, Math.min(dt, 0.12)) : 0
    if (!pane.current) return
    pane.current.visible = shaderReady && rainGlassVisible(strength.value, inspectorMode)
    if (!pane.current.visible) return
    uniforms.uTime.value = clock.elapsedTime
    uniforms.uOpacity.value = 0.68 + 0.27 * strength.value
    uniforms.uSkyColor.value.lerpColors(skyTop[0], cloudTop, sunElevation)
    if (style.tint) uniforms.uSkyColor.value.lerp(rainTop, 0.44 * sunElevation)
    uniforms.uWarmAccent.value.copy(warmReflection).multiplyScalar(lampOn ? 1 : 0)
  })
  return uniforms
}

function RainGlass() {
  const pane = useRef<Mesh>(null)
  const shaders = useRainShaders()
  const uniforms = useRainUniforms(pane, Boolean(shaders))
  if (!shaders) return null
  return <mesh ref={pane} name="Rain on recessed glazing" position={[0.095, (sill + lintel) / 2, 0]}
    rotation-y={-Math.PI / 2} visible={false} renderOrder={1} userData={{ inspectorExempt: true }} raycast={() => null}>
    <planeGeometry args={[openingLength, lintel - sill]} />
    <shaderMaterial uniforms={uniforms} vertexShader={shaders.rainGlassVertex} fragmentShader={shaders.rainGlassFragment}
      transparent depthWrite={false} />
  </mesh>
}

type WallAsset = NonNullable<ReturnType<typeof usePropAsset>>

function ImportedWindow({ asset }: { asset: WallAsset }) {
  const rain = asset.nodes.get('Window_Glass_Rain') as Mesh
  const pivot = asset.nodes.get('Blinds_Slats_Pivot')!
  const rainRef = useMemo(() => ({ current: rain }), [rain])
  const shaders = useRainShaders()
  const rainUniforms = useRainUniforms(rainRef, Boolean(shaders))
  const glazingUniforms = useGlazingUniforms()
  const slatAngles = useMemo(() => pivot.children.map(object => [object, object.rotation.x] as const), [pivot])
  const tilt = useRef(0)
  useLayoutEffect(() => {
    const glassMaterial = new ShaderMaterial({
      uniforms: glazingUniforms, vertexShader: glazingVertex, fragmentShader: glazingFragment,
    })
    const oldRain = {
      visible: rain.visible, castShadow: rain.castShadow, receiveShadow: rain.receiveShadow,
      renderOrder: rain.renderOrder, raycast: rain.raycast, userData: rain.userData,
    }
    rain.visible = false
    rain.castShadow = false
    rain.receiveShadow = false
    rain.renderOrder = 1
    rain.raycast = () => null
    rain.userData = { ...rain.userData, inspectorExempt: true }

    const found = asset.root.getObjectByName('Window_Glazing')
    const authoredGlass = found instanceof Mesh ? found : undefined
    const oldGlass = authoredGlass?.material
    let backdrop: Mesh | undefined
    if (authoredGlass) authoredGlass.material = glassMaterial
    else {
      // A model needs only the required rain quad. A parallel backdrop uses the same UVs.
      backdrop = new Mesh(rain.geometry, glassMaterial)
      backdrop.name = 'Window glazing'
      backdrop.position.copy(rain.position)
      backdrop.quaternion.copy(rain.quaternion)
      backdrop.scale.copy(rain.scale)
      backdrop.translateZ(-0.005)
      rain.parent?.add(backdrop)
    }
    useAssetStore.getState().invalidateInspection()
    return () => {
      Object.assign(rain, oldRain)
      if (authoredGlass && oldGlass) authoredGlass.material = oldGlass
      backdrop?.removeFromParent()
      for (const [slat, angle] of slatAngles) slat.rotation.x = angle
      tilt.current = 0
      glassMaterial.dispose()
      useAssetStore.getState().invalidateInspection()
    }
  }, [asset, rain, glazingUniforms, slatAngles])
  useLayoutEffect(() => {
    if (!shaders) return
    const original = rain.material
    const material = new ShaderMaterial({ uniforms: rainUniforms, vertexShader: shaders.rainGlassVertex,
      fragmentShader: shaders.rainGlassFragment, transparent: true, depthWrite: false })
    rain.material = material
    return () => { rain.material = original; material.dispose() }
  }, [rain, rainUniforms, shaders])
  useFrame((_, dt) => {
    const next = smoothAngle(tilt.current, rainGlassStyle(useDeskStore.getState().weather, false).slatOffset, dt)
    if (tilt.current === next) return
    tilt.current = next
    for (const [slat, angle] of slatAngles) slat.rotation.x = angle + next
  })
  return <group name="Recessed venetian window" {...propPlacements['blinds-wall']}>
    <primitive object={asset.root} dispose={null} />
  </group>
}

function ProceduralWindow() {
  const { plaster } = useDeskMaterials()
  return (
    <group name="Recessed venetian window" position={propPlacements['blinds-wall'].position}>
      <mesh material={plaster} position-y={sill / 2} castShadow receiveShadow>
        <boxGeometry args={[frameDepth, sill, 4.6]} />
      </mesh>
      <mesh material={plaster} position-y={lintel + 0.08} castShadow receiveShadow>
        <boxGeometry args={[frameDepth, 0.16, 4.6]} />
      </mesh>
      {[-2.21, 2.21].map(z => (
        <mesh key={z} material={plaster} position={[0, (lintel + sill) / 2, z]} castShadow receiveShadow>
          <boxGeometry args={[frameDepth, lintel - sill, 0.18]} />
        </mesh>
      ))}
      <mesh position={[-0.034, sill - 0.012, 0]} castShadow receiveShadow>
        <boxGeometry args={[0.31, 0.052, 4.54]} />
        <meshStandardMaterial color="#D3CFC4" roughness={0.63} />
      </mesh>
      <mesh position={[0.006, lintel - 0.026, 0]} castShadow>
        <boxGeometry args={[0.115, 0.07, openingLength]} />
        <meshStandardMaterial color="#9D9D93" metalness={0.42} roughness={0.4} />
      </mesh>
      <Glazing />
      <RainGlass />
      <Blades />
      {[-1.55, 1.55].map(z => (
        <group key={z} position-z={z}>
          {[-0.073, 0.073].map(x => (
            <mesh key={x} position={[x, (lintel + sill) / 2, 0]}>
              <cylinderGeometry args={[0.005, 0.005, lintel - sill, 5]} />
              <meshStandardMaterial color="#AAA89D" roughness={0.94} />
            </mesh>
          ))}
        </group>
      ))}
    </group>
  )
}

function ProceduralRearWall() {
  const { rearPlaster } = useDeskMaterials()
  return <>
    <mesh name="Rear plaster wall" material={rearPlaster} position={[0, 1.05, -2.2]} castShadow receiveShadow>
      <boxGeometry args={[7.8, 2.1, 0.2]} />
    </mesh>
    <mesh name="Wall reveal" position={[0, 0.06, -2.092]} receiveShadow>
      <boxGeometry args={[7.58, 0.12, 0.018]} />
      <meshStandardMaterial color="#D5D1C8" roughness={0.9} />
    </mesh>
  </>
}

export default function BlindsWall() {
  const asset = usePropAsset('blinds-wall')
  return <>
    {!asset?.nodes.has('Wall_Rear_Return') && <ProceduralRearWall />}
    {asset ? <ImportedWindow asset={asset} /> : <ProceduralWindow />}
  </>
}
