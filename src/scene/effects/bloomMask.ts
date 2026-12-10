import type { Material } from 'three'

// Reserve HDR alpha above one for emitter coverage. After luminance extraction,
// EffectPass clamps alpha to one, so even a premultiplied browser canvas stays opaque.
export const encodeEmitterCoverage: Material['onBeforeCompile'] = shader => {
  shader.fragmentShader = shader.fragmentShader.replace('#include <colorspace_fragment>', `
    #ifdef STANDARD
      vec3 emitted = totalEmissiveRadiance;
    #else
      vec3 emitted = gl_FragColor.rgb;
    #endif
    gl_FragColor.a = 1.0 + smoothstep(0.03, 0.35, dot(emitted, vec3(0.2126, 0.7152, 0.0722)));
    #include <colorspace_fragment>
  `)
}
