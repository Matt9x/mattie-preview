export const oledVertexShader = /* glsl */ `
  varying vec2 surfaceUV;
  varying vec3 viewRay;
  varying vec3 surfaceNormal;

  void main() {
    surfaceUV = uv;
    vec2 p = uv * 2.0 - 1.0;
    float dome = (1.0 - p.x * p.x) * (1.0 - p.y * p.y);
    vec3 glass = position + vec3(0.0, 0.0, 0.004 * dome);
    vec4 viewPosition = modelViewMatrix * vec4(glass, 1.0);
    surfaceNormal = normalize(normalMatrix * vec3(p.x * 0.045, p.y * 0.075, 1.0));
    viewRay = -viewPosition.xyz;
    gl_Position = projectionMatrix * viewPosition;
  }
`

export const oledFragmentShader = /* glsl */ `
  uniform sampler2D pixelMap;
  uniform float transitionAge;
  varying vec2 surfaceUV;
  varying vec3 viewRay;
  varying vec3 surfaceNormal;

  void main() {
    vec2 q = abs(surfaceUV - 0.5) - vec2(0.472, 0.454);
    float corner = length(max(q * vec2(1.6, 1.0), 0.0));
    if (corner > 0.046) discard;

    vec2 raster = vec2(64.0, 40.0);
    vec2 pixel = surfaceUV * raster;
    vec3 phosphor = texture2D(pixelMap, surfaceUV).rgb;
    vec2 cell = abs(fract(pixel) - 0.5) * 2.0;
    vec2 footprint = fwidth(pixel);
    float resolvable = 1.0 - smoothstep(0.28, 0.90, max(footprint.x, footprint.y));
    float gap = smoothstep(0.72, 0.98, max(cell.x, cell.y)) * resolvable;
    vec2 offset = 1.0 / raster;
    vec3 spill = texture2D(pixelMap, surfaceUV + vec2(offset.x, 0.0)).rgb;
    vec3 previousPixel = texture2D(pixelMap, surfaceUV - vec2(offset.x, 0.0)).rgb;
    spill += previousPixel;
    spill += texture2D(pixelMap, surfaceUV + vec2(0.0, offset.y)).rgb;
    spill += texture2D(pixelMap, surfaceUV - vec2(0.0, offset.y)).rgb;
    float fresnel = pow(1.0 - abs(dot(normalize(viewRay), normalize(surfaceNormal))), 2.3);
    float pulse = exp(-36.0 * abs(surfaceUV.y - (1.0 - transitionAge * 1.6)))
                  * (1.0 - smoothstep(0.0, 0.8, transitionAge));
    float whitePixel = smoothstep(0.52, 0.82, dot(phosphor, vec3(0.2126, 0.7152, 0.0722)));
    float alertPixel = smoothstep(0.63, 0.88, phosphor.r - phosphor.g);
    vec3 driven = phosphor * (1.0 + 0.65 * whitePixel);
    // Keep the orange field saturated after ACES. Only its narrow leading edge runs
    // at peak current, so optical spill does not flatten the punctuation or fur.
    float previousAlert = smoothstep(0.63, 0.88, previousPixel.r - previousPixel.g);
    float edgeWidth = clamp(footprint.x, 0.05, 0.5);
    float leadingEdge = (1.0 - previousAlert) *
      (1.0 - smoothstep(0.25 - edgeWidth, 0.25 + edgeWidth, fract(pixel.x)));
    vec3 signal = phosphor * vec3(1.20, 0.45, 1.0);
    signal += vec3(3.85, 0.12, 0.0) * leadingEdge;
    vec3 color = mix(driven, signal, alertPixel) * (1.0 - gap * 0.23) + spill * 0.009;
    color += vec3(0.50, 0.54, 0.53) * (0.008 * surfaceUV.y + fresnel * 0.065 + pulse * 0.048);
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }
`
