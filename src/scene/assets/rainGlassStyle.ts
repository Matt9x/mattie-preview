import type { InspectorMode, StudioWeather } from '../../core/deskStore'

export const rainGlassTint = '#9EAAB4'
const rainSlatOffset = -Math.PI / 18

export function rainGlassStyle(weather: StudioWeather, override: boolean, precipitation?: number | null) {
  if (weather === 'rain') {
    const rainfall = override ? 0.9 : Math.max(0, precipitation ?? 0.7)
    return { intensity: Math.min(1, 0.55 + 0.13 * rainfall), slatOffset: rainSlatOffset, tint: rainGlassTint }
  }
  return { intensity: weather === 'overcast' ? 0.12 : 0, slatOffset: 0, tint: null }
}

export function rainGlassVisible(intensity: number, inspectorMode: InspectorMode) {
  return intensity > 0.01 && inspectorMode === 'beauty'
}
