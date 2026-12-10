export const shaftVertex = /* glsl */ `
  uniform float uSlope;
  uniform float uDrift;
  varying vec2 vUv;
  varying float vFacing;
  void main() {
    vUv = uv;
    float distance = min((position.y - 0.025) / uSlope, 6.0) * uv.x;
    vec3 world = position + vec3(-1.0, -uSlope, uDrift) * distance;
    vec3 sight = normalize(cameraPosition - world);
    vFacing = abs(dot(sight, normalize(vec3(-uSlope, 1.0, 0.0))));
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`

export const shaftFragment = /* glsl */ `
  uniform float uIntensity;
  uniform vec3 uColor;
  varying vec2 vUv;
  varying float vFacing;
  void main() {
    float sideFade = smoothstep(0.0, 0.19, vUv.y) * smoothstep(0.0, 0.19, 1.0 - vUv.y);
    float depthFade = smoothstep(0.0, 0.09, vUv.x) * (1.0 - smoothstep(0.05, 1.0, vUv.x));
    float fresnel = 1.0 - clamp(vFacing, 0.0, 1.0);
    float softEdge = smoothstep(0.02, 0.35, vFacing);
    gl_FragColor = vec4(uColor, uIntensity * sideFade * depthFade * softEdge * (0.42 + 0.58 * fresnel));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`
