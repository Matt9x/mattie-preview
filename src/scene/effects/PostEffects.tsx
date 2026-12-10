import { EffectComposer, N8AO, ToneMapping } from '@react-three/postprocessing'
import { useThree } from '@react-three/fiber'
import { ShaderMaterial } from 'three'
import { useLayoutEffect, useMemo, useRef } from 'react'
import { BlendFunction, BloomEffect, EffectComposer as Composer, EffectPass, Pass, ToneMappingMode } from 'postprocessing'
import { useDeskStore } from '../../core/deskStore'

const bloomIntensity = { morning: 0.22, afternoon: 0.26, dusk: 0.35, night: 0.55, midnight: 0.55 }

// Preserve the standard HDR threshold and restrict the highlight extraction to the
// coverage written by the physical emitters. AO and MSAA both preserve this channel.
const maskedLuminance = /* glsl */ `
  uniform sampler2D inputBuffer;
  uniform float threshold, smoothing;
  varying vec2 vUv;
  void main() {
    vec4 pixel = texture2D(inputBuffer, vUv);
    float brightness = dot(pixel.rgb, vec3(0.2126, 0.7152, 0.0722));
    float gain = smoothstep(threshold, threshold + smoothing, brightness);
    float coverage = clamp(pixel.a - 1.0, 0.0, 1.0);
    gl_FragColor = vec4(pixel.rgb * coverage * gain, 1.0);
  }
`

// A separate pass lets inspection views skip the entire blur pyramid while ACES
// continues to render. Keep GPU allocations stable across preset and mode changes.
function Bloom({ mipmapBlur, luminanceThreshold }: { mipmapBlur: boolean; luminanceThreshold: number }) {
  const camera = useThree(state => state.camera)
  const [effect, pass] = useMemo(() => {
    const effect = new BloomEffect({
      blendFunction: BlendFunction.ADD, mipmapBlur, luminanceThreshold,
      intensity: bloomIntensity.morning, levels: 4, radius: 0.45,
    })
    effect.luminanceMaterial.fragmentShader = maskedLuminance
    return [effect, new EffectPass(camera, effect)] as const
  }, [camera, mipmapBlur, luminanceThreshold])
  useLayoutEffect(() => {
    const sync = (state: ReturnType<typeof useDeskStore.getState>, previous?: ReturnType<typeof useDeskStore.getState>) => {
      const { lightingPreset, inspectorMode, sunElevation } = state
      if (previous && previous.lightingPreset === lightingPreset && previous.inspectorMode === inspectorMode && previous.sunElevation === sunElevation) return
      effect.intensity = lightingPreset === 'live' ? 0.55 - 0.33 * sunElevation : bloomIntensity[lightingPreset]
      pass.enabled = inspectorMode === 'beauty'
    }
    sync(useDeskStore.getState())
    return useDeskStore.subscribe(sync)
  }, [effect, pass])
  return <primitive object={pass} />
}

export default function PostEffects() {
  const composer = useRef<Composer>(null)
  const ao = useRef<Pass>(null)
  useLayoutEffect(() => {
    const pipeline = composer.current!
    const ambient = ao.current!
    const sync = ({ inspectorMode }: ReturnType<typeof useDeskStore.getState>) => {
      ambient.enabled = inspectorMode === 'beauty' || inspectorMode === 'clay'
    }
    sync(useDeskStore.getState())
    const unsubscribe = useDeskStore.subscribe(sync)
    // The React 18 composer removes its child passes but leaves disposal to its owner.
    const passes = [...pipeline.passes]
    return () => {
      unsubscribe()
      // R3PP v2's bundled AO owns fullscreen triangles outside Pass.dispose().
      for (const value of Object.values(ambient)) {
        if (value?.material instanceof ShaderMaterial && typeof value.dispose === 'function') {
          value.dispose()
        }
      }
      for (const pass of passes) {
        if (!pipeline.passes.includes(pass)) pass.dispose()
      }
      pipeline.dispose()
    }
  }, [])
  return <EffectComposer ref={composer} multisampling={4}>
    <N8AO ref={ao} halfRes aoRadius={0.34} distanceFalloff={0.8} intensity={1.35}
      aoSamples={8} denoiseSamples={4} denoiseRadius={5} color="#39332d" />
    <Bloom mipmapBlur luminanceThreshold={1.05} />
    <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
  </EffectComposer>
}
