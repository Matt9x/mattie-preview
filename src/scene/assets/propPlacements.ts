import type { EulerTuple, Vector3Tuple } from 'three'

type PropPlacement = { position: Vector3Tuple; rotation: EulerTuple }
type PlacedProp = 'mattie-terminal' | 'tactile-deck' | 'cantilever-lamp' | 'flip-clock' | 'blinds-wall'

// Vite inlines only the placement fields. Full validation data stays in the asset chunk.
declare const __MATTIE_PROP_PLACEMENTS__: Record<PlacedProp, PropPlacement>
export const propPlacements = __MATTIE_PROP_PLACEMENTS__
