import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { BoxGeometry, BufferAttribute, Group, Mesh, MeshStandardMaterial, PlaneGeometry, Texture, Vector3 } from 'three'
import type { BufferGeometry } from 'three'
import { buildGlb } from './helpers/buildGlb.mjs'
import { isProceduralAssetOverride, parseAssetManifest, shouldLoadAsset } from '../src/scene/assets/assetStore'
import { parsePropAsset, prepareLoadedScene, validateLoadedScene } from '../src/scene/assets/propAssetLoader'
import { rainGlassStyle, rainGlassVisible } from '../src/scene/assets/rainGlassStyle'
import type { AssetContract, PropId } from '../src/scene/assets/assetTypes'

const contract = JSON.parse(readFileSync(new URL('../src/scene/assets/assetContract.json', import.meta.url), 'utf8')) as AssetContract
const manifest = JSON.parse(readFileSync(new URL('../public/models/manifest.json', import.meta.url), 'utf8'))
const terminal = contract.props['mattie-terminal']
const budgets = {
  'mattie-terminal': [25_000, 4_000_000],
  'tactile-deck': [20_000, 3_000_000],
  'cantilever-lamp': [15_000, 2_500_000],
  'flip-clock': [12_000, 2_000_000],
  'blinds-wall': [12_000, 2_500_000],
} as const

function mesh(name: string, geometry: BufferGeometry = new BoxGeometry(.05, .05, .05)) {
  const object = new Mesh(geometry, new MeshStandardMaterial())
  object.name = name
  return object
}

function terminalRoot() {
  const root = new Group()
  const [x, y, z] = terminal.size
  const chassis = mesh('Terminal_Chassis', new BoxGeometry(x, y, z))
  chassis.position.set(...terminal.boundsMin)
  chassis.position.addScaledVector(new Vector3(x, y, z), .5)
  root.add(chassis)
  const screen = mesh('Terminal_OLED_Screen', new PlaneGeometry(x / 2, y / 2))
  screen.position.set(0, y / 2, terminal.boundsMax[2])
  root.add(screen)
  for (const name of ['Terminal_SlotLED_01', 'Terminal_SlotLED_02', 'Terminal_SlotLED_03', 'Terminal_SlotLED_04']) {
    const led = mesh(name)
    led.position.y = .05
    root.add(led)
  }
  return { root, chassis, screen }
}

test('all five contract props describe explicit placement, exact node roles and finite physical budgets', () => {
  assert.equal(contract.schemaVersion, 1)
  assert.deepEqual(Object.keys(contract.props).sort(), Object.keys(budgets).sort())
  for (const id of Object.keys(budgets) as PropId[]) {
    const prop = contract.props[id]
    assert.equal(prop.file, id + '.glb')
    assert.deepEqual([prop.maxTriangles, prop.maxBytes], budgets[id])
    for (const vector of [prop.position, prop.rotation, prop.size, prop.boundsMin, prop.boundsMax]) {
      assert.equal(vector.length, 3)
      vector.forEach(value => assert(Number.isFinite(value)))
    }
    prop.size.forEach((value, axis) => {
      assert(value > 0)
      assert(Math.abs(value - (prop.boundsMax[axis] - prop.boundsMin[axis])) < .002)
    })
    assert.equal(new Set(prop.requiredNodes).size, prop.requiredNodes.length)
    prop.requiredNodes.forEach(name => assert(prop.nodes[name], id + ' has no reference for ' + name))
  }
  assert.equal(terminal.nodes.Terminal_OLED_Screen.uv0, 'unit-quad')
  assert.equal(contract.props['blinds-wall'].nodes.Window_Glass_Rain.uv0, 'unit-quad')
})

test('disabled model entries and the procedural query both suppress GLB requests', () => {
  const parsed = parseAssetManifest(manifest)
  const enabled = parsed['mattie-terminal']
  assert.equal(enabled.enabled, true)
  assert.equal(shouldLoadAsset({ ...enabled, enabled: false }, 'auto'), false)
  assert.equal(shouldLoadAsset(enabled, 'auto'), true)
  assert.equal(isProceduralAssetOverride('?x=1&assets=procedural'), true)
  assert.equal(isProceduralAssetOverride('?assets=auto'), false)
  assert.equal(shouldLoadAsset(enabled, 'procedural'), false)
  assert.throws(() => parseAssetManifest({ ...manifest, props: {
    ...manifest.props, 'mattie-terminal': { ...enabled, file: '../mattie-terminal.glb' },
  } }), /mattie-terminal/)
})

test('valid named meshes produce a binding map without changing author materials during validation', () => {
  const { root, chassis, screen } = terminalRoot()
  const material = chassis.material
  const result = validateLoadedScene('mattie-terminal', root, contract)
  assert(result.ok)
  assert.equal(result.nodes.get('Terminal_OLED_Screen'), screen)
  assert.equal(result.nodes.size, 6)
  assert.deepEqual(result.warnings, [])
  assert.equal(chassis.material, material)
  assert.equal(chassis.castShadow, false)
})

test('missing, ambiguously named and broken geometry yield a deterministic fallback error', () => {
  const missing = terminalRoot()
  missing.root.remove(missing.screen)
  const failed = validateLoadedScene('mattie-terminal', missing.root, contract)
  assert(!failed.ok)
  assert.match(failed.error, /missing node Terminal_OLED_Screen/)

  const duplicate = terminalRoot()
  duplicate.root.add(mesh('Terminal_Chassis'))
  const ambiguous = validateLoadedScene('mattie-terminal', duplicate.root, contract)
  assert(!ambiguous.ok)
  assert.match(ambiguous.error, /duplicate node Terminal_Chassis/)

  const corrupt = terminalRoot()
  corrupt.chassis.geometry.setAttribute('position', new BufferAttribute(new Float32Array(0), 3))
  assert.equal(validateLoadedScene('mattie-terminal', corrupt.root, contract).ok, false)

  const invalid = terminalRoot()
  invalid.chassis.geometry.attributes.position.setX(0, NaN)
  assert.equal(validateLoadedScene('mattie-terminal', invalid.root, contract).ok, false)

  const badIndex = terminalRoot()
  badIndex.chassis.geometry.index!.setX(0, 65_535)
  assert.equal(validateLoadedScene('mattie-terminal', badIndex.root, contract).ok, false)
})

test('unusable screen UVs are rejected and a large size deviation remains a warning', () => {
  const untextured = terminalRoot()
  untextured.screen.geometry.deleteAttribute('uv')
  const invalid = validateLoadedScene('mattie-terminal', untextured.root, contract)
  assert(!invalid.ok)
  assert.match(invalid.error, /Terminal_OLED_Screen.*UV0/)

  const folded = terminalRoot()
  folded.screen.geometry.attributes.position.setZ(0, .02)
  assert.equal(validateLoadedScene('mattie-terminal', folded.root, contract).ok, false)

  const oversized = terminalRoot()
  oversized.chassis.scale.x *= 1.3
  const result = validateLoadedScene('mattie-terminal', oversized.root, contract)
  assert(result.ok)
  assert(result.warnings.some(warning => warning.includes('bounds')))
})

test('GLB preparation sets shadows, preserves PBR maps and disposes original resources exactly once', () => {
  const { root, chassis } = terminalRoot()
  const authored = chassis.material
  const shared = new Texture()
  authored.aoMap = shared
  authored.roughnessMap = shared
  let geometryDisposals = 0
  let materialDisposals = 0
  let textureDisposals = 0
  chassis.geometry.addEventListener('dispose', () => geometryDisposals++)
  authored.addEventListener('dispose', () => materialDisposals++)
  shared.addEventListener('dispose', () => textureDisposals++)
  const ready = prepareLoadedScene('mattie-terminal', root, .77)
  assert(ready.ok)
  assert.equal(chassis.castShadow, true)
  assert.equal(chassis.receiveShadow, true)
  assert.equal(authored.aoMap, shared)
  assert.equal(authored.roughnessMap, shared)
  assert.equal(authored.aoMapIntensity, .77)
  assert.equal(chassis.geometry.getAttribute('uv1'), chassis.geometry.getAttribute('uv'))

  const temporary = new MeshStandardMaterial()
  let temporaryDisposals = 0
  temporary.addEventListener('dispose', () => temporaryDisposals++)
  chassis.material = temporary
  ready.asset.dispose()
  ready.asset.dispose()
  assert.deepEqual([geometryDisposals, materialDisposals, textureDisposals, temporaryDisposals], [1, 1, 1, 0])
  temporary.dispose()
})

test('the real GLTFLoader decodes a fixture GLB before binding its contract nodes', async () => {
  const bytes = new Uint8Array(buildGlb({ ao: false })).buffer
  const asset = await parsePropAsset('mattie-terminal', bytes, .75)
  try {
    assert(asset.nodes.get('Terminal_OLED_Screen') instanceof Mesh)
    assert.equal(asset.nodes.get('Terminal_Chassis')?.name, 'Terminal_Chassis')
    assert(asset.root.children.length > 0)
  } finally {
    asset.dispose()
  }
  const missing = new Uint8Array(buildGlb({ omitNode: 'Terminal_OLED_Screen', ao: false })).buffer
  await assert.rejects(parsePropAsset('mattie-terminal', missing, .75), /missing node Terminal_OLED_Screen/)
})

test('rain has a slate tint and gently opens the louvers without adding a clear-weather draw', () => {
  const clear = rainGlassStyle('clear', false)
  const rain = rainGlassStyle('rain', false, 2)
  assert.equal(clear.tint, null)
  assert.equal(clear.slatOffset, 0)
  assert.equal(rainGlassVisible(clear.intensity, 'beauty'), false)
  assert.equal(rainGlassVisible(.01, 'beauty'), false)
  assert.equal(rain.tint?.toLowerCase(), '#9eaab4')
  assert(Math.abs(rain.slatOffset) >= 8 * Math.PI / 180 && Math.abs(rain.slatOffset) <= 12 * Math.PI / 180)
  assert.equal(rainGlassVisible(rain.intensity, 'beauty'), true)
  assert.equal(rainGlassVisible(rain.intensity, 'clay'), false)
})

test('window-only and L-wall assets preserve a shadow-transmitting window and start with no rain draw', () => {
  const spec = contract.props['blinds-wall']
  for (const assembly of [false, true]) {
    const root = new Group()
    const shell = new Group()
    shell.name = 'Wall_Shell'
    const right = mesh('Right casing', new BoxGeometry(...spec.size))
    right.position.set(0, 1.29, .034)
    shell.add(right)
    if (assembly) {
      const rear = new Group()
      rear.name = spec.assemblyBounds!.node
      const panel = mesh('Rear casing', new BoxGeometry(.20, 2.10, 7.80))
      panel.position.set(-2.2, 1.05, 3.795)
      rear.add(panel)
      shell.add(rear)
    }
    const frame = new Group()
    frame.name = 'Window_Frame'
    frame.add(mesh('Frame lip'))
    const slats = new Group()
    slats.name = 'Blinds_Slats_Pivot'
    slats.add(mesh('First slat'))
    const glass = mesh('Window_Glass_Rain', new PlaneGeometry(4.24, 2.08))
    glass.position.set(0, 1.38, -.095)
    const backdrop = mesh('Window_Glazing', new PlaneGeometry(4.24, 2.08))
    backdrop.position.set(0, 1.38, -.1)
    root.add(shell, frame, slats, glass, backdrop)

    const result = prepareLoadedScene('blinds-wall', root, .45)
    assert(result.ok)
    try {
      assert.deepEqual(result.asset.warnings, [])
      assert.equal(result.asset.nodes.has('Wall_Rear_Return'), assembly)
      assert.equal(right.castShadow, true)
      assert.equal(glass.visible, false)
      assert.equal(glass.castShadow, false)
      assert.equal(backdrop.visible, true)
      assert.equal(backdrop.castShadow, false)
    } finally {
      result.asset.dispose()
    }
  }
})
