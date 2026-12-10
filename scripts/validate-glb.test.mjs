import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildGlb, packGlb } from '../tests/helpers/buildGlb.mjs'
import { assetManifestSummary, parseGlb, validateGlb, validateManifest } from './validate-glb.mjs'

const here = new URL('./validate-glb.mjs', import.meta.url)
const tmp = mkdtempSync(path.join(tmpdir(), 'mattie-glb-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const manifest = JSON.parse(readFileSync(new URL('../public/models/manifest.json', import.meta.url), 'utf8'))
const run = (...args) => spawnSync(process.execPath, [fileURLToPath(here), ...args], { encoding: 'utf8', windowsHide: true })

function proceduralManifest() {
  const sample = structuredClone(manifest)
  for (const prop of Object.values(sample.props)) prop.enabled = false
  return sample
}

test('a self-contained GLB with the OLED UVs, UV1 and AO passes binary and CLI validation', () => {
  const buffer = buildGlb()
  const result = validateGlb('mattie-terminal', buffer)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.hasAo, true)
  assert.equal(result.hasUv1, true)
  const file = path.join(tmp, 'terminal.glb')
  writeFileSync(file, buffer)
  const cli = run('--file', file, '--prop', 'mattie-terminal')
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /AO present/)
})

test('omitted nodes and active-scene-only names fail with exact diagnostics', () => {
  const missing = validateGlb('mattie-terminal', buildGlb({ omitNode: 'Terminal_OLED_Screen' }))
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.includes('Missing required node Terminal_OLED_Screen.'))
  const { document, binary } = parseGlb(buildGlb())
  document.scenes[0].nodes.splice(1, 1)
  const detached = validateGlb('mattie-terminal', packGlb(document, binary))
  assert.ok(detached.errors.includes('Missing required node Terminal_OLED_Screen.'))
})

test('over-budget triangles, corrupt headers and short embedded buffers fail cleanly', () => {
  assert.match(validateGlb('mattie-terminal', buildGlb({ triangleCount: 25_001 })).errors.join(' '), /25,000.*triangle budget/)
  const corrupt = buildGlb()
  corrupt[0] = 0
  assert.match(validateGlb('mattie-terminal', corrupt).errors.join(' '), /GLB magic/)
  const { document, binary } = parseGlb(buildGlb())
  document.buffers[0].byteLength += 128
  assert.match(validateGlb('mattie-terminal', packGlb(document, binary)).errors.join(' '), /BIN chunk/)
})

test('AO texture channel and interactive UV0 cannot reference absent UVs', () => {
  const { document, binary } = parseGlb(buildGlb())
  delete document.meshes[1].primitives[0].attributes.TEXCOORD_0
  delete document.meshes[1].primitives[0].attributes.TEXCOORD_1
  const { errors } = validateGlb('mattie-terminal', packGlb(document, binary))
  assert.match(errors.join(' '), /Terminal_OLED_Screen.*TEXCOORD_0/)
  assert.match(errors.join(' '), /TEXCOORD_1.*occlusion texture/)
})

test('an all-procedural manifest requires no GLB and reports zero active assets', async () => {
  const sample = proceduralManifest()
  const file = path.join(tmp, 'all-procedural.json')
  writeFileSync(file, JSON.stringify(sample))
  assert.deepEqual(validateManifest(sample), [])
  assert.equal(await assetManifestSummary(file), '3D Assets: 0/5 GLB active (5 procedural fallback)')
  const cli = run('--manifest', file)
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /0\/5 GLB active/)
})

test('all five shipped models use their calibrated AO settings and embed second-channel AO', () => {
  const active = Object.entries(manifest.props).filter(([, prop]) => prop.enabled)
  assert.deepEqual(active.map(([id, prop]) => [id, prop.version, prop.aoIntensity]), [
    ['mattie-terminal', 2, .54],
    ['tactile-deck', 2, .55],
    ['cantilever-lamp', 1, .52],
    ['flip-clock', 1, .54],
    ['blinds-wall', 1, .45],
  ])
  const cli = run()
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /5\/5 GLB active/)
  for (const [id] of active) assert.match(cli.stdout, new RegExp(id + ': [\\d,]+ triangles · AO present · UV1 present'))
})

test('calibrated AO is validated per prop, including the lighter architectural wall value', () => {
  const sample = proceduralManifest()
  sample.props['mattie-terminal'].aoIntensity = .52
  sample.props['tactile-deck'].aoIntensity = .56
  sample.props['blinds-wall'].aoIntensity = .45
  assert.deepEqual(validateManifest(sample), [])
  sample.props['mattie-terminal'].aoIntensity = .51
  sample.props['cantilever-lamp'].aoIntensity = .59
  sample.props['blinds-wall'].aoIntensity = .44
  assert.deepEqual(validateManifest(sample), [
    'mattie-terminal: aoIntensity must be between 0.52 and 0.56.',
    'cantilever-lamp: aoIntensity must be between 0.52 and 0.58.',
    'blinds-wall: aoIntensity must be between 0.45 and 0.58.',
  ])
})

test('all five GLBs ship the same textured satin silver material calibration', () => {
  const finishes = Object.keys(manifest.props).map(id => {
    const { document } = parseGlb(readFileSync(new URL('../public/models/' + manifest.props[id].file, import.meta.url)))
    const silver = document.materials.find(material => material.name === 'Mat_Mattie_AnodizedAlu')
    assert(silver, id + ' lacks the shared silver material.')
    assert.equal(silver.occlusionTexture.texCoord, 1)
    const { baseColorFactor, metallicFactor, roughnessFactor, metallicRoughnessTexture } = silver.pbrMetallicRoughness
    assert(Math.abs(metallicFactor - .64) < 1e-5)
    assert(metallicRoughnessTexture && (metallicRoughnessTexture.texCoord ?? 0) === 0)
    return { baseColorFactor, metallicFactor, roughnessFactor }
  })
  for (const finish of finishes.slice(1)) assert.deepEqual(finish, finishes[0])
})

test('an enabled missing asset and a non-contract filename fail without probing disabled entries', () => {
  const sample = proceduralManifest()
  sample.props['mattie-terminal'].enabled = true
  const file = path.join(tmp, 'manifest.json')
  // The earlier fixture uses terminal.glb, so the canonical filename is absent.
  writeFileSync(file, JSON.stringify(sample))
  const cli = run('--manifest', file)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /mattie-terminal\.glb: file not found/)
  sample.props['tactile-deck'].file = '../tactile-deck.glb'
  assert.match(validateManifest(sample).join(' '), /tactile-deck\.glb/)
})
