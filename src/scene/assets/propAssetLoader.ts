import { Box3, InstancedMesh, LoadingManager, Mesh, MeshStandardMaterial, Texture, Vector3 } from 'three'
import type { BufferGeometry, Group, Material, Object3D } from 'three'
import assetContract from './assetContract.json'
import type { AssetContract, ManifestEntry, PropId } from './assetTypes'

// JSON array and string literals are widened by TypeScript. The contract tests verify the narrower shape.
const sharedContract = assetContract as unknown as AssetContract
type Invalid = { ok: false; error: string }
type Bindings = { ok: true; nodes: ReadonlyMap<string, Object3D>; warnings: readonly string[] }
export type LoadedProp = {
  root: Group
  nodes: ReadonlyMap<string, Object3D>
  warnings: readonly string[]
  dispose: () => void
}

const meshMaterials = (mesh: Mesh): Material[] => Array.isArray(mesh.material) ? mesh.material : [mesh.material]
const textures = (material: Material): Texture[] => Object.values(material).filter(value => value instanceof Texture)

function hasUnitQuad(mesh: Mesh) {
  const positions = mesh.geometry.getAttribute('position')
  const uv = mesh.geometry.getAttribute('uv')
  if (!uv || uv.itemSize !== 2 || uv.count !== positions.count ||
    (mesh.geometry.index?.count ?? positions.count) !== 6) return false

  const corners = new Map<number, Vector3>()
  const tolerance = .001
  for (let i = 0; i < uv.count; i++) {
    const u = uv.getX(i), v = uv.getY(i)
    const sideU = Math.round(u), sideV = Math.round(v)
    if (!Number.isFinite(u) || !Number.isFinite(v) || sideU < 0 || sideU > 1 || sideV < 0 || sideV > 1 ||
      Math.abs(u - sideU) > tolerance || Math.abs(v - sideV) > tolerance) return false
    const key = sideU + sideV * 2
    const point = new Vector3().fromBufferAttribute(positions, i).applyMatrix4(mesh.matrixWorld)
    const placed = corners.get(key)
    if (placed && placed.distanceTo(point) > tolerance) return false
    corners.set(key, point)
  }
  if (corners.size !== 4) return false
  const [bottomLeft, bottomRight, topLeft, topRight] = [0, 1, 2, 3].map(key => corners.get(key)!)
  const right = bottomRight.clone().sub(bottomLeft)
  const up = topLeft.clone().sub(bottomLeft)
  const normal = right.clone().cross(up)
  // V must follow the desk's +Y direction. The oriented screen faces +Z in the asset frame.
  return normal.lengthSq() > 1e-12 && up.y > 0 && right.x > 0 &&
    Math.abs(topRight.clone().sub(bottomLeft).dot(normal.normalize())) <= tolerance
}

export function validateLoadedScene(propId: PropId, root: Object3D, contract: AssetContract = sharedContract): Bindings | Invalid {
  const prop = contract.props[propId]
  const needed = new Set(prop.requiredNodes)
  const names = new Set([...prop.requiredNodes, ...prop.optionalNodes])
  const nodes = new Map<string, Object3D>()
  const meshes: Mesh[] = []
  let error: string | undefined
  let triangles = 0
  root.traverse(node => {
    if (error) return
    if (names.has(node.name)) {
      if (nodes.has(node.name)) { error = 'duplicate node ' + node.name; return }
      nodes.set(node.name, node)
    }
    if (!(node instanceof Mesh)) return
    const position = node.geometry.getAttribute('position')
    const elementCount = node.geometry.index?.count ?? position?.count
    if (!position || position.itemSize !== 3 || position.count < 3 || !elementCount || elementCount % 3 !== 0) {
      error = 'empty or invalid geometry on ' + (node.name || 'an unnamed mesh')
      return
    }
    triangles += elementCount / 3 * (node instanceof InstancedMesh ? node.count : 1)
    if (node.geometry.index?.array.some((index: number) => !Number.isInteger(index) || index < 0 || index >= position.count)) {
      error = 'invalid vertex index on ' + (node.name || 'an unnamed mesh')
      return
    }
    if (meshMaterials(node).some(material => textures(material).length > 0) && !node.geometry.hasAttribute('uv')) {
      error = 'missing UV0 on textured mesh ' + (node.name || '(unnamed)')
      return
    }
    meshes.push(node)
  })
  if (error) return { ok: false, error }
  for (const name of needed) if (!nodes.has(name)) return { ok: false, error: 'missing node ' + name }
  if (!meshes.length || !triangles) return { ok: false, error: 'the scene contains no triangles' }
  if (triangles > prop.maxTriangles) return { ok: false, error: 'triangle budget exceeded (' + triangles + '/' + prop.maxTriangles + ')' }

  const bounds = new Box3().setFromObject(root, true)
  const size = bounds.getSize(new Vector3()).toArray()
  if (bounds.isEmpty() || ![...bounds.min, ...bounds.max, ...size].every(Number.isFinite) || size.some(axis => axis <= 0)) {
    return { ok: false, error: 'empty or non-finite geometry bounds' }
  }
  for (const [name, node] of nodes) {
    const expected = prop.nodes[name]
    if (!expected) continue
    if (expected.kind === 'mesh' && !(node instanceof Mesh)) {
      return { ok: false, error: name + ' must be a single mesh' }
    }
    if (expected.kind !== 'mesh' && node instanceof Mesh) return { ok: false, error: name + ' must be an empty transform' }
    if (node instanceof Mesh && expected.uv0 &&
      (!node.geometry.hasAttribute('uv') || (expected.uv0 === 'unit-quad' && !hasUnitQuad(node)))) {
      return { ok: false, error: name + ' requires a planar, upright quad with unit UV0' }
    }
  }
  const expectedSize = prop.assemblyBounds && nodes.has(prop.assemblyBounds.node) ? prop.assemblyBounds.size : prop.size
  const warnings = size.some((value, index) => Math.abs(value - expectedSize[index]) > expectedSize[index] * .2)
    ? ['bounds differ by more than 20% (expected ' + expectedSize.join(' × ') + ' m)'] : []
  return { ok: true, nodes, warnings }
}

function ownResources(scenes: readonly Object3D[]) {
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<Material>()
  const maps = new Set<Texture>()
  const bitmaps = new Set<ImageBitmap>()
  for (const scene of scenes) scene.traverse(node => {
    if (!(node instanceof Mesh)) return
    geometries.add(node.geometry)
    for (const material of meshMaterials(node)) {
      materials.add(material)
      for (const texture of textures(material)) {
        maps.add(texture)
        if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) bitmaps.add(texture.image)
      }
    }
  })
  // Capture resources before interactive props can replace any authored material.
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    geometries.forEach(geometry => geometry.dispose())
    materials.forEach(material => material.dispose())
    maps.forEach(texture => texture.dispose())
    bitmaps.forEach(bitmap => bitmap.close())
  }
}

export function prepareLoadedScene(propId: PropId, root: Group, aoIntensity: number, scenes: readonly Object3D[] = [root]):
  { ok: true; asset: LoadedProp } | Invalid {
  const dispose = ownResources(scenes)
  try {
    const validation = validateLoadedScene(propId, root)
    if (!validation.ok) { dispose(); return validation }
    root.traverse(node => {
      if (!(node instanceof Mesh)) return
      const glazing = propId === 'blinds-wall' && (node.name === 'Window_Glass_Rain' || node.name === 'Window_Glazing')
      node.castShadow = !glazing
      node.receiveShadow = !glazing
      if (glazing && node.name === 'Window_Glass_Rain') node.visible = false
      for (const material of meshMaterials(node)) {
        if (!(material instanceof MeshStandardMaterial) || !material.aoMap) continue
        material.aoMapIntensity = aoIntensity
        const uv0 = node.geometry.getAttribute('uv')
        if (uv0 && !node.geometry.hasAttribute('uv1')) node.geometry.setAttribute('uv1', uv0)
      }
    })
    return { ok: true, asset: { root, nodes: validation.nodes, warnings: validation.warnings, dispose } }
  } catch (error) {
    dispose()
    throw error
  }
}

function readGlbDocument(bytes: ArrayBuffer) {
  if (bytes.byteLength < 20) throw new Error('GLB header is incomplete')
  const header = new DataView(bytes)
  const jsonLength = header.getUint32(12, true)
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
    header.getUint32(8, true) !== bytes.byteLength || header.getUint32(16, true) !== 0x4e4f534a ||
    !jsonLength || jsonLength % 4 !== 0 || jsonLength + 20 > bytes.byteLength) {
    throw new Error('Invalid GLB 2.0 header or JSON chunk')
  }
  const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes, 20, jsonLength)))
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Invalid GLB JSON document')
  return json as { nodes?: { name?: string }[]; extensionsUsed?: string[]; extensionsRequired?: string[] }
}

export async function parsePropAsset(propId: PropId, bytes: ArrayBuffer, aoIntensity: number, signal?: AbortSignal) {
  const { maxBytes, requiredNodes } = sharedContract.props[propId]
  if (bytes.byteLength > maxBytes) throw new Error('GLB exceeds its size budget of ' + maxBytes + ' bytes')
  signal?.throwIfAborted()
  const document = readGlbDocument(bytes)
  const names = Array.isArray(document.nodes) ? document.nodes.map(node => node?.name) : []
  // GLTFLoader sanitizes names and assigns suffixes, so verify exact authored names before decoding.
  for (const name of requiredNodes) {
    const count = names.filter(value => value === name).length
    if (count !== 1) throw new Error((count > 1 ? 'duplicate node ' : 'missing node ') + name)
  }
  const needsMeshopt = [document.extensionsUsed, document.extensionsRequired].some(
    entries => Array.isArray(entries) && entries.includes('EXT_meshopt_compression'),
  )
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js')
  const manager = new LoadingManager()
  manager.setURLModifier(url => {
    if (!/^(data|blob):/i.test(url)) throw new Error('Embed textures and buffers inside the GLB.')
    return url
  })
  const loader = new GLTFLoader(manager)
  if (needsMeshopt) {
    const { MeshoptDecoder } = await import('three/examples/jsm/libs/meshopt_decoder.module.js')
    await MeshoptDecoder.ready
    loader.setMeshoptDecoder(MeshoptDecoder)
  }
  signal?.throwIfAborted()
  const gltf = await loader.parseAsync(bytes, '')
  const result = prepareLoadedScene(propId, gltf.scene, aoIntensity, gltf.scenes)
  if (!result.ok) throw new Error(result.error)
  if (signal?.aborted) {
    result.asset.dispose()
    signal.throwIfAborted()
  }
  return result.asset
}

export async function loadPropAsset(propId: PropId, entry: ManifestEntry, url: string, signal: AbortSignal) {
  const { file, maxBytes } = sharedContract.props[propId]
  if (entry.file !== file) throw new Error('manifest file does not match the prop contract')
  const response = await fetch(url, { signal, credentials: 'same-origin', redirect: 'error' })
  if (!response.ok) throw new Error('GLB returned HTTP ' + response.status)
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw new Error('GLB exceeds its size budget of ' + maxBytes + ' bytes')
  }
  return parsePropAsset(propId, await response.arrayBuffer(), entry.aoIntensity, signal)
}
