export const rainGlassVertex = /* glsl */ `
  varying vec2 vUv;

  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

export const rainGlassFragment = /* glsl */ `
  varying vec2 vUv;
  uniform float uTime;
  uniform float uRainIntensity;
  uniform vec3 uSkyColor;
  uniform vec3 uWarmAccent;
  uniform float uOpacity;

  float noise(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }

  // Each lane has its own gravity speed. The optical highlight hugs one edge
  // of the bead, and the taper behind it is a weaker trace of the same sky.
  vec3 streaks(vec2 uv, vec2 cells, float salt) {
    vec2 p = uv * cells;
    float lane = floor(p.x);
    float speed = mix(0.28, 0.68, noise(vec2(lane, salt)));
    p.y += uTime * speed + 14.0 * noise(vec2(lane, salt + 3.0));
    vec2 cell = floor(p);
    float variation = noise(cell + salt);
    vec2 f = fract(p);
    float x = f.x - mix(0.19, 0.81, noise(cell + salt + 8.0));
    float y = f.y - 0.15;
    float size = mix(0.063, 0.142, variation);
    float antialias = min(fwidth(p.x) * 0.32, 0.082);
    float d = length(vec2(x, y * size * 11.0));
    float bead = 1.0 - smoothstep(max(0.0, size - antialias), size + antialias, d);
    float tailWidth = mix(0.065, 0.016, clamp(y, 0.0, 1.0));
    float tail = (1.0 - smoothstep(tailWidth, tailWidth + antialias + 0.008, abs(x)))
      * smoothstep(-0.01, 0.10, y) * (1.0 - smoothstep(0.13, 0.62, y));
    float rim = smoothstep(size * 0.42, size * 0.85, d) * bead;
    float shine = rim * smoothstep(-size * 0.2, size, x + size * 0.22) * smoothstep(-0.14, 0.08, y);
    float present = step(0.27, variation);
    return vec3(bead, tail, shine) * present;
  }

  void main() {
    float fall = smoothstep(0.16, 0.46, uRainIntensity);
    vec3 drops = vec3(0.0);
    if (uRainIntensity > 0.16) {
      drops = streaks(vUv, vec2(33.0, 6.8), 2.0);
      drops += streaks(vUv + vec2(0.027, 0.014), vec2(67.0, 10.5), 19.0) * 0.62;
    }
    float grain = noise(floor(vUv * vec2(170.0, 81.0))) - 0.5;
    float mist = (0.047 + 0.019 * grain) * (1.1 - smoothstep(0.0, 0.85, vUv.y));
    float bend = (drops.x * 0.13 + drops.y * 0.043) * fall;
    float sky = smoothstep(0.0, 1.0, vUv.y + bend);
    float lamp = exp(-9.0 * length((vUv - vec2(0.43, 0.17)) * vec2(1.0, 1.5)));
    vec3 glass = uSkyColor * (0.84 + 0.24 * sky + 0.85 * drops.z * fall)
      + vec3(0.12, 0.13, 0.14) * drops.z * fall
      + uWarmAccent * lamp * (0.08 + 0.15 * drops.z * fall);
    float coverage = mist * min(1.0, 2.5 * uRainIntensity)
      + fall * (drops.x * 0.46 + drops.y * 0.17 + drops.z * 0.26);
    gl_FragColor = vec4(glass, clamp(coverage * uOpacity, 0.0, 0.62));
    #include <colorspace_fragment>
  }
`
