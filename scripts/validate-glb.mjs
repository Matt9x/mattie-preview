import { readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const contract = JSON.parse(readFileSync(new URL('../src/scene/assets/assetContract.json', import.meta.url), 'utf8'))
const props = contract.props
const manifestFile = fileURLToPath(new URL('../public/models/manifest.json', import.meta.url))
const number = new Intl.NumberFormat('en-US')
const jsonChunk = 0x4e4f534a
const binChunk = 0x004e4942
const magic = 0x46546c67
const meshopt = 'EXT_meshopt_compression'
const record = value => value != null && typeof value === 'object' && !Array.isArray(value)
const integer = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum
const indexed = (list, i) => integer(i) ? list[i] : undefined

function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}

export function validateManifest(manifest) {
  if (!record(manifest) || manifest.schemaVersion !== contract.schemaVersion || !record(manifest.props)) {
    return ['Expected a schemaVersion 1 manifest with a props object.']
  }
  const errors = []
  for (const id of Object.keys(manifest.props)) {
    if (!Object.hasOwn(props, id)) errors.push('Unknown prop ' + id + '.')
  }
  for (const [id, spec] of Object.entries(props)) {
    const entry = manifest.props[id]
    if (!record(entry)) { errors.push('Missing manifest entry for ' + id + '.'); continue }
    if (typeof entry.enabled !== 'boolean') errors.push(id + ': enabled must be a boolean.')
    if (entry.file !== spec.file) errors.push(id + ': file must be ' + spec.file + '.')
    if (!integer(entry.version, 1)) errors.push(id + ': version must be a positive integer.')
    const { min, max } = contract.uv.aoIntensity
    const [low, high] = spec.aoIntensityRange ?? [min, max]
    if (!Number.isFinite(entry.aoIntensity) || entry.aoIntensity < low || entry.aoIntensity > high) {
      errors.push(id + ': aoIntensity must be between ' + low + ' and ' + high + '.')
    }
  }
  return errors
}

export function parseGlb(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
  requireValue(bytes.length >= 20, 'Incomplete GLB header or JSON chunk.')
  requireValue(bytes.readUInt32LE(0) === magic, 'Invalid GLB magic.')
  requireValue(bytes.readUInt32LE(4) === 2, 'Expected GLB version 2.')
  requireValue(bytes.readUInt32LE(8) === bytes.length, 'GLB header length does not match file size.')
  let offset = 12
  let document, binary
  let hasBin = false
  while (offset < bytes.length) {
    requireValue(offset + 8 <= bytes.length, 'Incomplete GLB chunk header.')
    const length = bytes.readUInt32LE(offset)
    const type = bytes.readUInt32LE(offset + 4)
    const end = offset + 8 + length
    requireValue(length % 4 === 0 && end <= bytes.length, 'Invalid GLB chunk length or alignment.')
    const chunk = bytes.subarray(offset + 8, end)
    if (offset === 12) requireValue(type === jsonChunk, 'The first GLB chunk must be JSON.')
    if (type === jsonChunk) {
      requireValue(!document, 'GLB has more than one JSON chunk.')
      try { document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(chunk)) }
      catch { throw new Error('GLB JSON is invalid UTF-8 or malformed JSON.') }
      requireValue(record(document) && document.asset?.version === '2.0', 'Expected a glTF 2.0 JSON asset.')
    } else if (type === binChunk) {
      requireValue(!hasBin && offset === 20 + bytes.readUInt32LE(12), 'GLB BIN must follow the JSON chunk once.')
      binary = chunk
      hasBin = true
    }
    offset = end
  }
  return { document, binary: binary ?? Buffer.alloc(0) }
}

function array(document, field) {
  if (document[field] === undefined) return []
  requireValue(Array.isArray(document[field]), 'Invalid glTF ' + field + ' array.')
  return document[field]
}

function validateEmbeddedData(document, binary) {
  const buffers = array(document, 'buffers')
  const views = array(document, 'bufferViews')
  requireValue(buffers.length > 0 && binary.length > 0, 'GLB must contain embedded binary mesh data.')
  for (const [i, buffer] of buffers.entries()) {
    requireValue(record(buffer) && integer(buffer.byteLength, 1) && buffer.uri === undefined,
      'Buffer ' + i + ' must declare a byte length and be embedded in the GLB.')
    if (i === 0) {
      requireValue(buffer.byteLength <= binary.length && binary.length - buffer.byteLength <= 3,
        'GLB BIN chunk does not match the declared buffer length.')
    } else requireValue(buffer.extensions?.[meshopt]?.fallback === true && document.extensionsRequired?.includes(meshopt),
      'Additional buffers are supported only as required Meshopt fallback buffers.')
  }

  for (const [i, view] of views.entries()) {
    const buffer = indexed(buffers, view?.buffer)
    const offset = view?.byteOffset ?? 0
    requireValue(buffer && integer(offset) && integer(view.byteLength, 1) && offset + view.byteLength <= buffer.byteLength,
      'Buffer view ' + i + ' is outside its declared buffer.')
    const compressed = view.extensions?.[meshopt]
    if (compressed) {
      requireValue(compressed.buffer === 0 && integer(compressed.byteOffset ?? 0) &&
        integer(compressed.byteLength, 1) && (compressed.byteOffset ?? 0) + compressed.byteLength <= buffers[0].byteLength,
      'Meshopt payload for buffer view ' + i + ' is outside the GLB BIN chunk.')
    }
    requireValue(view.buffer === 0 || compressed, 'Buffer view ' + i + ' has no embedded Meshopt payload.')
  }
  for (const [i, image] of array(document, 'images').entries()) {
    const view = indexed(views, image?.bufferView)
    const dataUri = typeof image?.uri === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(image.uri)
    requireValue((view && image.uri === undefined && typeof image.mimeType === 'string') || dataUri,
      'Image ' + i + ' must be embedded (no external texture files).')
  }
  return views
}

const componentBytes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const componentCount = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }

function verifyAccessors(document, views) {
  const accessors = array(document, 'accessors')
  for (const [i, accessor] of accessors.entries()) {
    const width = componentBytes[accessor?.componentType] * componentCount[accessor?.type]
    const offset = accessor?.byteOffset ?? 0
    requireValue(width && integer(accessor.count, 1) && integer(offset), 'Invalid accessor ' + i + '.')
    if (accessor.bufferView === undefined) {
      // glTF zero-fills accessors without a bufferView (often paired with sparse overrides).
      requireValue(!offset, 'Accessor ' + i + ' has an offset without a buffer view.')
    } else {
      const view = indexed(views, accessor.bufferView)
      const stride = view?.byteStride ?? width
      requireValue(view && integer(stride, width) && offset + stride * (accessor.count - 1) + width <= view.byteLength,
        'Accessor ' + i + ' extends past its buffer view.')
    }
    const sparse = accessor.sparse
    if (sparse !== undefined) {
      const indexView = indexed(views, sparse.indices?.bufferView)
      const valueView = indexed(views, sparse.values?.bufferView)
      const indexOffset = sparse.indices?.byteOffset ?? 0
      const valueOffset = sparse.values?.byteOffset ?? 0
      const indexWidth = componentBytes[sparse.indices?.componentType]
      requireValue(indexView && valueView && [5121, 5123, 5125].includes(sparse.indices?.componentType) &&
        integer(sparse.count, 1) && sparse.count <= accessor.count && integer(indexOffset) && integer(valueOffset) &&
        indexOffset + sparse.count * indexWidth <= indexView.byteLength && valueOffset + sparse.count * width <= valueView.byteLength,
      'Invalid sparse data on accessor ' + i + '.')
    }
  }
  return accessors
}

function readActiveNodes(document, meshes) {
  const nodes = array(document, 'nodes')
  const selected = indexed(array(document, 'scenes'), document.scene ?? 0)
  requireValue(Array.isArray(selected?.nodes), 'GLB has no default scene nodes.')
  const names = new Map()
  const active = new Set()
  function visit(index) {
    const node = indexed(nodes, index)
    requireValue(record(node) && !active.has(index), 'Invalid, shared or cyclic node in the default scene.')
    active.add(index)
    if (typeof node.name === 'string') {
      const matches = names.get(node.name) ?? []
      matches.push(node)
      names.set(node.name, matches)
    }
    requireValue(node.mesh === undefined || indexed(meshes, node.mesh), 'Node ' + (node.name ?? index) + ' references an invalid mesh.')
    const children = node.children ?? []
    requireValue(Array.isArray(children), 'Invalid children on node ' + (node.name ?? index) + '.')
    children.forEach(visit)
  }
  selected.nodes.forEach(visit)
  return { names, active: [...active].map(i => nodes[i]) }
}

function countTriangles(primitive, accessors, label) {
  const attributes = primitive?.attributes
  const position = indexed(accessors, attributes?.POSITION)
  requireValue(position?.type === 'VEC3', label + ' has no POSITION VEC3 accessor.')
  const indices = primitive.indices === undefined ? undefined : indexed(accessors, primitive.indices)
  requireValue(primitive.indices === undefined || (indices?.type === 'SCALAR' && [5121, 5123, 5125].includes(indices.componentType)),
    label + ' has invalid triangle indices.')
  for (const channel of ['TEXCOORD_0', 'TEXCOORD_1']) {
    if (attributes[channel] === undefined) continue
    const uv = indexed(accessors, attributes[channel])
    requireValue(uv?.type === 'VEC2' && uv.count === position.count, label + ' has invalid ' + channel + '.')
  }
  const count = indices?.count ?? position.count
  const mode = primitive.mode ?? 4
  requireValue([4, 5, 6].includes(mode) && count >= 3 && (mode !== 4 || count % 3 === 0),
    label + ' must contain complete triangle faces.')
  return mode === 4 ? count / 3 : count - 2
}

function hasMeshBelow(node, nodes) {
  return node?.mesh !== undefined || Boolean(node?.children?.some(index => hasMeshBelow(nodes[index], nodes)))
}

export function validateGlb(propId, bytes) {
  const errors = []
  const result = { ok: false, errors, triangles: 0, hasAo: false, hasUv1: false }
  const spec = Object.hasOwn(props, propId) ? props[propId] : undefined
  if (!spec) { errors.push('Unknown prop ' + propId + '.'); return result }
  try {
    const size = bytes.byteLength
    requireValue(size <= spec.maxBytes, 'File exceeds the ' + number.format(spec.maxBytes) + ' byte budget (' + number.format(size) + ' bytes).')
    const { document, binary } = parseGlb(bytes)
    const accessors = verifyAccessors(document, validateEmbeddedData(document, binary))
    const meshes = array(document, 'meshes')
    const materials = array(document, 'materials')
    const textures = array(document, 'textures')
    const { names, active } = readActiveNodes(document, meshes)
    const meshTriangles = meshes.map((mesh, i) => {
      requireValue(Array.isArray(mesh?.primitives) && mesh.primitives.length, 'Mesh ' + i + ' has no primitives.')
      return mesh.primitives.reduce((total, primitive, j) => {
        const label = 'Mesh ' + i + ', primitive ' + j
        const triangles = countTriangles(primitive, accessors, label)
        const material = indexed(materials, primitive.material)
        requireValue(primitive.material === undefined || record(material), label + ' references an invalid material.')
        const ao = material?.occlusionTexture
        const textured = ao || material?.normalTexture || material?.emissiveTexture ||
          material?.pbrMetallicRoughness?.baseColorTexture || material?.pbrMetallicRoughness?.metallicRoughnessTexture
        const hasUv1 = primitive.attributes.TEXCOORD_1 !== undefined
        result.hasUv1 ||= hasUv1
        if (textured && primitive.attributes.TEXCOORD_0 === undefined) errors.push(label + ' needs TEXCOORD_0 for textures.')
        if (ao) {
          result.hasAo = true
          const channel = ao.extensions?.KHR_texture_transform?.texCoord ?? ao.texCoord ?? 0
          if (!indexed(textures, ao.index)) errors.push(label + ' has an invalid occlusion texture index.')
          if (![0, 1].includes(channel) || primitive.attributes['TEXCOORD_' + channel] === undefined) {
            errors.push(label + ' needs TEXCOORD_' + channel + ' for its occlusion texture.')
          }
        }
        return total + triangles
      }, 0)
    })
    const total = meshTriangles.reduce((sum, count) => sum + count, 0)
    const drawn = active.reduce((sum, node) => sum + (meshTriangles[node.mesh] ?? 0), 0)
    result.triangles = Math.max(total, drawn)
    if (!drawn) errors.push('The default scene contains no drawable triangle meshes.')
    if (result.triangles > spec.maxTriangles) errors.push('Exceeds the ' + number.format(spec.maxTriangles) + ' triangle budget (' + number.format(result.triangles) + ' triangles).')
    for (const name of spec.requiredNodes) {
      const matches = names.get(name) ?? []
      if (matches.length === 0) { errors.push('Missing required node ' + name + '.'); continue }
      if (matches.length !== 1) { errors.push('Required node ' + name + ' occurs more than once.'); continue }
      const [node] = matches
      const rule = spec.nodes[name]
      if (rule.kind === 'mesh' && node.mesh === undefined) errors.push(name + ' must be a mesh.')
      if (rule.kind === 'anchor' && node.mesh !== undefined) errors.push(name + ' must be an empty anchor.')
      if (rule.kind === 'group' && (!node.children?.length || !hasMeshBelow(node, document.nodes))) errors.push(name + ' must contain child mesh geometry.')
      if (rule.uv0 && meshes[node.mesh]?.primitives.some(primitive => primitive.attributes.TEXCOORD_0 === undefined)) {
        errors.push(name + ' requires TEXCOORD_0 on each primitive.')
      }
    }
  } catch (error) {
    errors.push(error.message)
  }
  result.ok = errors.length === 0
  return result
}

function summary(manifest) {
  const total = Object.keys(props).length
  const active = Object.values(manifest.props).filter(({ enabled }) => enabled).length
  return '3D Assets: ' + active + '/' + total + ' GLB active (' + (total - active) + ' procedural fallback)'
}

export async function assetManifestSummary(file = manifestFile) {
  try {
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    return validateManifest(manifest).length ? '3D Assets: invalid manifest' : summary(manifest)
  } catch (error) {
    return '3D Assets: manifest ' + (error.code === 'ENOENT' ? 'missing' : 'unreadable')
  }
}

async function checkFile(file, propId) {
  try {
    const size = await stat(file)
    requireValue(size.isFile(), 'expected a regular file.')
    requireValue(size.size <= props[propId].maxBytes, 'file exceeds the ' + number.format(props[propId].maxBytes) + ' byte budget.')
    const result = validateGlb(propId, await readFile(file))
    if (!result.ok) {
      for (const error of result.errors) console.error(propId + ' · ' + path.basename(file) + ': ' + error)
      return false
    }
    console.log(propId + ': ' + number.format(result.triangles) + ' triangles · AO ' + (result.hasAo ? 'present' : 'absent') +
      ' · UV1 ' + (result.hasUv1 ? 'present' : 'absent'))
    return true
  } catch (error) {
    console.error(propId + ' · ' + path.basename(file) + ': ' + (error.code === 'ENOENT' ? 'file not found' : error.message))
    return false
  }
}

async function main(args) {
  const options = {}
  const flags = { '--file': 'file', '--prop': 'prop', '--manifest': 'manifest' }
  for (let i = 0; i < args.length; i += 2) {
    const key = Object.hasOwn(flags, args[i]) && flags[args[i]]
    requireValue(key && options[key] === undefined && args[i + 1] && !args[i + 1].startsWith('--'),
      'Usage: npm run assets:validate -- [--manifest <path> | --file <path> --prop <prop_id>]')
    options[key] = args[i + 1]
  }
  if (options.file || options.prop) {
    requireValue(options.file && options.prop && !options.manifest && Object.hasOwn(props, options.prop),
      'Use --file with --prop (' + Object.keys(props).join(', ') + ').')
    return await checkFile(options.file, options.prop)
  }
  const file = options.manifest ?? manifestFile
  const manifest = JSON.parse(await readFile(file, 'utf8'))
  const errors = validateManifest(manifest)
  if (errors.length) { for (const error of errors) console.error(error); return false }
  console.log(summary(manifest))
  const checks = Object.entries(manifest.props).filter(([, entry]) => entry.enabled)
    .map(([id, entry]) => checkFile(path.resolve(path.dirname(file), entry.file), id))
  return (await Promise.all(checks)).every(Boolean)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { if (!await main(process.argv.slice(2))) process.exitCode = 1 }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
