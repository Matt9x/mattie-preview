import { createContext, createElement, type ReactNode, useContext, useEffect, useState } from 'react'
import { CanvasTexture, CustomBlending, MeshPhysicalMaterial, MeshStandardMaterial, OneFactor, RepeatWrapping, SrcAlphaFactor, SRGBColorSpace, ZeroFactor } from 'three'

function randomSequence(seed: number) {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function canvasMap(width: number, height: number, paint: (data: Uint8ClampedArray) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')!
  const image = context.createImageData(width, height)
  paint(image.data)
  context.putImageData(image, 0, 0)
  const texture = new CanvasTexture(canvas)
  texture.wrapS = texture.wrapT = RepeatWrapping
  texture.anisotropy = 4
  return texture
}

// Long pores follow a gently wandering ring pattern along the desk's X axis.
function oakMaps() {
  const width = 1024
  const height = 512
  const random = randomSequence(3029)
  const pores = new Float32Array(width * height)
  const grain = new Float32Array(height)
  for (let y = 0; y < height; y++) grain[y] = random() ** 3
  for (let i = 0; i < 6100; i++) {
    const x = Math.floor(random() * width)
    const y = Math.floor(random() * height)
    const length = 2 + Math.floor(random() ** 2 * 32)
    const depth = 0.2 + 0.8 * random()
    for (let j = 0; j < length; j++) {
      pores[y * width + (x + j) % width] += depth * Math.sin(Math.PI * j / length)
    }
  }
  const heights = new Uint8ClampedArray(width * height)
  const color = canvasMap(width, height, data => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x
        const warp = 3.6 * Math.sin(x * 0.006 + 1.3 * Math.sin(y * 0.013)) + 1.7 * Math.sin(x * 0.017 + y * 0.011)
        const row = (Math.round(y + warp) + height) % height
        const ring = Math.sin((y + warp) * 0.154 + 0.72 * Math.sin(y * 0.044))
        const cut = 14 * grain[row] + 8 * Math.max(0, ring) ** 4 + 15 * pores[p]
        const ribbon = Math.sin(y * 0.025 + 1.7 * Math.sin(x * 0.0054))
        const value = 240 - cut + ribbon * 3 + (random() - 0.5) * 4
        data[p * 4] = value
        data[p * 4 + 1] = value - 12 - cut * 0.13
        data[p * 4 + 2] = value - 28 - cut * 0.19
        data[p * 4 + 3] = 255
        heights[p] = 168 - cut * 2.8
      }
    }
  })
  color.colorSpace = SRGBColorSpace
  // Three reads bump height from red and varnish roughness from green.
  const finish = canvasMap(width, height, data => {
    for (let p = 0; p < heights.length; p++) {
      data[p * 4] = heights[p]
      data[p * 4 + 1] = 217 + (168 - heights[p]) * 0.38
      data[p * 4 + 3] = 255
    }
  })
  return { color, finish }
}

function micrograin(seed: number, minimum: number, maximum: number, repeat: number, brush = 0) {
  const random = randomSequence(seed)
  const map = canvasMap(128, 128, data => {
    for (let i = 0; i < data.length; i += 4) {
      const row = Math.floor(i / (4 * 128))
      const brushed = 0.5 + 0.5 * Math.sin(row * 1.19 + Math.sin(row * 0.27))
      const value = minimum + (maximum - minimum) * ((1 - brush) * random() + brush * brushed)
      data[i] = data[i + 1] = data[i + 2] = value
      data[i + 3] = 255
    }
  })
  map.repeat.setScalar(repeat)
  return map
}

// Soft indirect occlusion in the two inside corners of the plaster assembly.
function wallOcclusion() {
  const width = 256, height = 96
  const map = canvasMap(width, height, data => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const floorDistance = 1 - y / (height - 1)
        const jambDistance = 1 - x / (width - 1)
        const base = 0.23 * Math.exp(-floorDistance * 9.4)
        const corner = 0.29 * Math.exp(-jambDistance * 10)
        const pixel = (width * y + x) * 4
        data[pixel] = data[pixel + 1] = data[pixel + 2] = 255 * (1 - base) * (1 - corner)
        data[pixel + 3] = 255
      }
    }
  })
  return map
}

function makeDeskMaterials() {
  const wood = oakMaps()
  const plasterGrain = micrograin(215, 205, 255, 5)
  const beadBlast = micrograin(142, 176, 253, 3, 0.32)
  const jointOcclusion = wallOcclusion()
  const surfaces = {
    oak: new MeshStandardMaterial({ color: '#C8C1B6', map: wood.color, bumpMap: wood.finish, bumpScale: 0.010, roughnessMap: wood.finish, roughness: 0.89 }),
    plaster: new MeshStandardMaterial({ color: '#EAE7E1', bumpMap: plasterGrain, bumpScale: 0.006, roughness: 0.92 }),
    rearPlaster: new MeshStandardMaterial({ color: '#EAE7E1', aoMap: jointOcclusion, bumpMap: plasterGrain, bumpScale: 0.006, roughness: 0.92 }),
    metal: new MeshStandardMaterial({ color: '#D4D3CE', roughness: 0.42, roughnessMap: beadBlast, bumpMap: beadBlast, bumpScale: 0.0011, metalness: 0.78 }),
    rubber: new MeshStandardMaterial({ color: '#242421', roughness: 0.94 }),
    // Only the IOR-dependent specular lobe is added to the display under the coating.
    glass: new MeshPhysicalMaterial({
      color: '#000000', ior: 1.48, roughness: 0.13, specularIntensity: 0.65,
      transparent: true, opacity: 0.23, depthWrite: false,
      // Add the reflection in RGB while preserving the OLED coverage used by bloom.
      blending: CustomBlending, blendSrc: SrcAlphaFactor, blendDst: OneFactor,
      blendSrcAlpha: ZeroFactor, blendDstAlpha: OneFactor,
    }),
    graphite: new MeshStandardMaterial({ color: '#1D1E21', roughness: 0.62, metalness: 0.08 }),
  }
  return {
    surfaces,
    dispose() {
      for (const material of Object.values(surfaces)) material.dispose()
      for (const map of [wood.color, wood.finish, plasterGrain, beadBlast, jointOcclusion]) map.dispose()
    },
  }
}

const MaterialContext = createContext<ReturnType<typeof makeDeskMaterials>['surfaces'] | null>(null)

export function DeskMaterialsProvider({ children }: { children: ReactNode }) {
  const [resources] = useState(makeDeskMaterials)
  useEffect(() => () => resources.dispose(), [resources])
  return createElement(MaterialContext.Provider, { value: resources.surfaces }, children)
}

export function useDeskMaterials() {
  const materials = useContext(MaterialContext)
  if (!materials) throw new Error('DeskMaterialsProvider must enclose desk geometry')
  return materials
}
