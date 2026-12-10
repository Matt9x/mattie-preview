const cacheMs = 15 * 60_000
const retryMs = 60_000
const forecast = 'https://api.open-meteo.com/v1/forecast'
const currentFields = 'temperature_2m,weather_code,cloud_cover,precipitation,is_day'
export const manualWeather = ['clear', 'overcast', 'rain']
export const defaultEnvironment = Object.freeze({
  latitude: 23.1291, longitude: 113.2644, locationLabel: 'Guangzhou', mode: 'auto', rainAudio: false,
})

export function mapWmoWeatherCode(code) {
  if (code === 1 || code === 2) return 'partly-cloudy'
  if (code === 3 || code === 45 || code === 48) return 'overcast'
  // The studio uses one precipitation atmosphere for rain, showers, snow and storms.
  if (Number.isInteger(code) && code >= 51 && code <= 99) return 'rain'
  return 'clear'
}

export function createWeatherService({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let selected = null
  let cached
  let pending

  async function getCurrent(latitude, longitude) {
    const url = new URL(forecast)
    url.search = new URLSearchParams({ latitude, longitude, current: currentFields })
    const observedAt = new Date(now()).toISOString()
    try {
      const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error('Forecast unavailable.')
      const { current } = await response.json()
      if (!Number.isInteger(current?.weather_code)) throw new Error('Invalid current forecast.')
      return { weather: mapWmoWeatherCode(current.weather_code), source: 'live', observedAt,
        cloudCover: Number.isFinite(current.cloud_cover) ? Math.max(0, Math.min(100, current.cloud_cover)) : null,
        temperature: Number.isFinite(current.temperature_2m) ? current.temperature_2m : null,
        precipitation: Number.isFinite(current.precipitation) ? Math.max(0, current.precipitation) : null,
        isDay: current.is_day === 1 ? true : current.is_day === 0 ? false : null }
    } catch {
      return { weather: 'clear', source: 'offline', observedAt, cloudCover: null, temperature: null,
        precipitation: null, isDay: null }
    }
  }

  return {
    override(weather) {
      if (weather !== null && !manualWeather.includes(weather)) throw Object.assign(new Error('Use clear, overcast, rain, or null.'), { status: 400 })
      selected = weather
    },
    async live(environment = defaultEnvironment) {
      const { latitude, longitude, locationLabel, mode } = { ...defaultEnvironment, ...environment }
      const location = { latitude, longitude, locationLabel }
      const manual = selected ?? (manualWeather.includes(mode) ? mode : null)
      if (manual) return { ...location, weather: manual, source: 'manual', observedAt: new Date(now()).toISOString(),
        cloudCover: manual === 'clear' ? 0 : 100, temperature: null, precipitation: null, isDay: null }
      const key = JSON.stringify([latitude, longitude])
      if (cached?.key === key && now() < cached.expiresAt) return { ...location, ...cached.current }
      if (pending?.key === key) return { ...location, ...await pending.request }
      const entry = { key, request: getCurrent(latitude, longitude) }
      pending = entry
      const current = await entry.request
      if (pending === entry) {
        cached = { key, current, expiresAt: now() + (current.source === 'live' ? cacheMs : retryMs) }
        pending = undefined
      }
      return { ...location, ...current }
    },
  }
}
