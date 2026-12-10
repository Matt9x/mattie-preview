export const propIds = ['mattie-terminal', 'tactile-deck', 'cantilever-lamp', 'flip-clock', 'blinds-wall'] as const
export type PropId = typeof propIds[number]
export type AssetMode = 'auto' | 'procedural'

export interface ManifestEntry {
  enabled: boolean
  file: string
  version: number
  aoIntensity: number
}

type Triple = readonly [number, number, number]
interface NodeSpec {
  kind: 'mesh' | 'group' | 'anchor'
  shape: 'box' | 'plane' | 'cylinder' | 'empty'
  position: Triple
  rotation?: Triple
  size?: Triple
  uv0?: true | 'unit-quad'
}

export interface PropContract {
  file: string
  size: Triple
  boundsMin: Triple
  boundsMax: Triple
  position: Triple
  rotation: Triple
  maxTriangles: number
  maxBytes: number
  aoIntensityRange?: readonly [number, number]
  assemblyBounds?: { node: string; size: Triple; boundsMin: Triple; boundsMax: Triple }
  requiredNodes: readonly string[]
  optionalNodes: readonly string[]
  nodes: Readonly<Record<string, NodeSpec>>
}

export interface AssetContract {
  schemaVersion: number
  props: Readonly<Record<PropId, PropContract>>
}
