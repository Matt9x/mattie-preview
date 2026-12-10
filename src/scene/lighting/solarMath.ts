export type StudioWeather = 'clear' | 'partly-cloudy' | 'overcast' | 'rain'
export type PreviewWeather = Exclude<StudioWeather, 'partly-cloudy'>

export interface SolarPosition {
  /** Elevation above the horizon and clockwise azimuth from true north, in degrees. */
  elevation: number
  azimuth: number
  /** East, up, north in a local tangent frame. */
  sunVector: [number, number, number]
}

export interface StudioSolarPreset {
  sunVector: SolarPosition['sunVector']
  colorTemperature: number
  shadowSoftness: number
  ambientFillIntensity: number
  directIntensity: number
  daylight: number
  shouldAutoLamp: boolean
}

const radians = Math.PI / 180
const degrees = 1 / radians
const clampUnit = (value: number) => Math.max(0, Math.min(1, value))
const turn = (value: number) => ((value % 360) + 360) % 360

function smooth(low: number, high: number, value: number) {
  const t = clampUnit((value - low) / (high - low))
  return t * t * (3 - 2 * t)
}

/** Low-precision solar ephemeris in UTC, resolving the position at room-lighting scale. */
export function computeSolarPosition(date: Date, latitude: number, longitude: number): SolarPosition {
  const days = (date.getTime() - Date.UTC(2000, 0, 1, 12)) / 86_400_000
  const meanLongitude = turn(280.46 + 0.9856474 * days)
  const anomaly = turn(357.528 + 0.9856003 * days) * radians
  const ecliptic = (meanLongitude + 1.915 * Math.sin(anomaly) + 0.020 * Math.sin(2 * anomaly)) * radians
  const tilt = (23.439 - 0.0000004 * days) * radians
  const ascension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic))
  const declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic))
  const hourAngle = turn(280.46061837 + 360.98564736629 * days + longitude - ascension * degrees) * radians
  const lat = latitude * radians
  const east = -Math.cos(declination) * Math.sin(hourAngle)
  const up = Math.sin(lat) * Math.sin(declination) + Math.cos(lat) * Math.cos(declination) * Math.cos(hourAngle)
  const north = Math.cos(lat) * Math.sin(declination) - Math.sin(lat) * Math.cos(declination) * Math.cos(hourAngle)
  return {
    elevation: Math.asin(Math.max(-1, Math.min(1, up))) * degrees,
    azimuth: turn(Math.atan2(east, north) * degrees),
    sunVector: [east, up, north],
  }
}

export function solarToStudioPreset(
  solar: SolarPosition,
  input: StudioWeather | 'storm' | { weather: StudioWeather | 'storm'; cloudCover?: number },
): StudioSolarPreset {
  const weather = typeof input === 'string' ? input : input.weather
  const cover = typeof input === 'string' || input.cloudCover === undefined ? 0 : clampUnit(input.cloudCover / 100)
  const daylight = smooth(-12, 42, solar.elevation)
  const sunlight = smooth(-3, 40, solar.elevation)
  const wet = weather === 'rain' || weather === 'storm'
  const overcast = weather === 'overcast'
  const diffusion = wet ? 0.96 : overcast ? 0.86 : weather === 'partly-cloudy' ? 0.29 + cover * 0.24 : 0.04
  const warmDay = 2950 + 2800 * smooth(0, 58, solar.elevation)
  const twilight = 1 - smooth(-15, 3, solar.elevation)
  const clearTemperature = warmDay + (7300 - warmDay) * twilight
  const diffusedDay = 6300 - 700 * daylight
  return {
    sunVector: solar.sunVector,
    colorTemperature: clearTemperature + (diffusedDay - clearTemperature) * diffusion * daylight,
    shadowSoftness: clampUnit(0.11 + 0.82 * diffusion + 0.16 * (1 - sunlight)),
    ambientFillIntensity: 0.24 + daylight * (0.68 - 0.17 * diffusion),
    directIntensity: 0.14 + 3.9 * sunlight * (1 - diffusion * 0.90),
    daylight,
    shouldAutoLamp: solar.elevation < 12 || ((wet || overcast) && daylight * (1 - 0.68 * diffusion) < 0.47),
  }
}
