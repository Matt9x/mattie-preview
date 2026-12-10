import { readFileSync } from 'node:fs'

const contract = JSON.parse(readFileSync(new URL('../../src/scene/assets/assetContract.json', import.meta.url), 'utf8'))
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAG7buVgAAAABJRU5ErkJggg==', 'base64')

// Pack real accessors and an embedded texture into an in-memory GLB.
export function buildGlb({ triangleCount = 2, omitNode, ao = true } = {}) {
  const chunks = []
  const bufferViews = []
  let offset = 0
  function view(bytes, target) {
    const index = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, ...(target && { target }) })
    chunks.push(bytes)
    const padding = (4 - bytes.byteLength % 4) % 4
    if (padding) chunks.push(Buffer.alloc(padding))
    offset += bytes.byteLength + padding
    return index
  }
  function floats(values) {
    const bytes = Buffer.alloc(values.length * 4)
    values.forEach((value, i) => bytes.writeFloatLE(value, i * 4))
    return bytes
  }
  const position = view(floats([-1, -.55, 0, 1, -.55, 0, 1, .55, 0, -1, .55, 0]), 34962)
  const uv = view(floats([0, 0, 1, 0, 1, 1, 0, 1]), 34962)
  const counts = Buffer.alloc(triangleCount * 6)
  for (let i = 0; i < triangleCount * 3; i++) counts.writeUInt16LE([0, 1, 2, 0, 2, 3][i % 6], i * 2)
  const indices = view(counts, 34963)
  const screenIndices = view(Buffer.from([0, 0, 1, 0, 2, 0, 0, 0, 2, 0, 3, 0]), 34963)
  const image = ao ? view(pixel) : undefined
  const attributes = { POSITION: 0, TEXCOORD_0: 1, ...(ao && { TEXCOORD_1: 1 }) }
  const prop = contract.props['mattie-terminal']
  const nodes = prop.requiredNodes.filter(name => name !== omitNode)
    .map(name => ({ name, mesh: name === 'Terminal_OLED_Screen' ? 1 : 0, translation: prop.nodes[name].position }))
  return packGlb({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes,
    buffers: [{ byteLength: offset }], bufferViews,
    accessors: [
      { bufferView: position, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -.55, 0], max: [1, .55, 0] },
      { bufferView: uv, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: indices, componentType: 5123, count: triangleCount * 3, type: 'SCALAR' },
      { bufferView: screenIndices, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    meshes: [2, 3].map(indices => ({ primitives: [{ indices, attributes, material: 0 }] })),
    materials: [{ ...(ao && { occlusionTexture: { index: 0, texCoord: 1 } }) }],
    ...(ao && { images: [{ bufferView: image, mimeType: 'image/png' }], textures: [{ source: 0 }] }),
  }, Buffer.concat(chunks))
}

export function packGlb(document, binary = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(document))
  const jsonSize = Math.ceil(json.byteLength / 4) * 4
  const length = 12 + 8 + jsonSize + (binary.byteLength ? 8 + binary.byteLength : 0)
  const glb = Buffer.alloc(length)
  glb.writeUInt32LE(0x46546c67, 0)
  glb.writeUInt32LE(2, 4)
  glb.writeUInt32LE(length, 8)
  glb.writeUInt32LE(jsonSize, 12)
  glb.writeUInt32LE(0x4e4f534a, 16)
  glb.fill(0x20, 20, 20 + jsonSize)
  json.copy(glb, 20)
  if (binary.byteLength) {
    const offset = 20 + jsonSize
    glb.writeUInt32LE(binary.byteLength, offset)
    glb.writeUInt32LE(0x004e4942, offset + 4)
    binary.copy(glb, offset + 8)
  }
  return glb
}
