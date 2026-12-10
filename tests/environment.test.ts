import assert from 'node:assert/strict'
import test from 'node:test'
import { computeSolarPosition, solarToStudioPreset } from '../src/scene/lighting/solarMath'
import { useDeskStore } from '../src/core/deskStore'
import { createWeatherService, mapWmoWeatherCode } from '../daemon/environment/weatherService.mjs'

test('solar position follows local daylight and wraps dawn through night', () => {
  const at = (time: string) => computeSolarPosition(new Date('2026-03-20T' + time + ':00Z'), 23.13, 113.26)
  const dawn = at('23:00')
  const midday = at('04:30')
  const goldenHour = at('09:55')
  const midnight = at('16:30')
  assert.ok(dawn.elevation > 0 && dawn.elevation < 20)
  assert.ok(dawn.azimuth > 65 && dawn.azimuth < 110)
  assert.ok(midday.elevation > 64 && midday.elevation < 69)
  assert.ok(goldenHour.elevation > 0 && goldenHour.elevation < 15)
  assert.ok(goldenHour.azimuth > 248 && goldenHour.azimuth < 280)
  assert.ok(midnight.elevation < -60)
  for (const solar of [dawn, midday, goldenHour, midnight]) {
    assert.ok(Math.abs(Math.hypot(...solar.sunVector) - 1) < 1e-10)
  }
  const morningStudio = solarToStudioPreset(dawn, 'clear')
  const noonStudio = solarToStudioPreset(midday, 'clear')
  const eveningStudio = solarToStudioPreset(goldenHour, 'clear')
  const nightStudio = solarToStudioPreset(midnight, 'clear')
  const rainStudio = solarToStudioPreset(midday, 'rain')
  assert.ok(noonStudio.colorTemperature > morningStudio.colorTemperature)
  assert.ok(noonStudio.colorTemperature > eveningStudio.colorTemperature)
  assert.ok(nightStudio.colorTemperature > eveningStudio.colorTemperature)
  assert.ok(noonStudio.ambientFillIntensity > nightStudio.ambientFillIntensity)
  assert.ok(rainStudio.shadowSoftness > noonStudio.shadowSoftness)
  assert.ok(rainStudio.directIntensity < noonStudio.directIntensity)
  assert.equal(noonStudio.shouldAutoLamp, false)
  assert.equal(rainStudio.shouldAutoLamp, true)
  assert.equal(nightStudio.shouldAutoLamp, true)
})

test('desk weather preview preserves live input and a session lamp override', () => {
  const initial = useDeskStore.getInitialState()
  try {
    const desk = useDeskStore.getState()
    desk.setLiveEnvironment({ latitude: 23.13, longitude: 113.26, weather: 'clear' }, new Date('2026-03-20T04:30:00Z'))
    desk.setLightingPreset('live')
    assert.equal(useDeskStore.getState().lampOn, false)
    desk.setWeatherOverride('rain')
    assert.equal(useDeskStore.getState().weather, 'rain')
    assert.equal(useDeskStore.getState().lampOn, true)
    desk.toggleLamp()
    assert.equal(useDeskStore.getState().lampOn, false)
    desk.setWeatherOverride(null)
    assert.equal(useDeskStore.getState().weather, 'clear')
    desk.setLiveEnvironment({ latitude: 23.13, longitude: 113.26, weather: 'overcast' }, new Date('2026-03-20T16:30:00Z'))
    assert.equal(useDeskStore.getState().lampOn, false)
    desk.setLightingPreset('dusk')
    assert.equal(useDeskStore.getState().sunElevation, 0.5)
    desk.setLightingPreset('midnight')
    assert.equal(useDeskStore.getState().sunElevation, 0)
  } finally {
    useDeskStore.setState(initial, true)
  }
})

test('WMO weather groups and the coordinate-keyed 15-minute forecast cache', async () => {
  assert.deepEqual([0, 1, 2, 3, 61, 80, 95].map(mapWmoWeatherCode), ['clear', 'partly-cloudy', 'partly-cloudy', 'overcast', 'rain', 'rain', 'rain'])
  let time = Date.parse('2026-03-20T04:30:00Z')
  let calls = 0
  const service = createWeatherService({
    now: () => time,
    fetchImpl: async () => {
      calls += 1
      if (calls === 4) throw new Error('offline')
      return new Response(JSON.stringify({
        current: { temperature_2m: 23, weather_code: 61, cloud_cover: 98, precipitation: 0.4, is_day: 1 },
      }), { headers: { 'content-type': 'application/json' } })
    },
  })
  const settings = { latitude: 23.13, longitude: 113.26, locationLabel: 'Guangzhou', mode: 'auto' }
  const [first, same] = await Promise.all([service.live(settings), service.live(settings)])
  assert.equal(first.weather, 'rain')
  assert.equal(first.cloudCover, 98)
  assert.equal(same.weather, 'rain')
  time += 15 * 60_000 - 1
  assert.equal((await service.live(settings)).weather, 'rain')
  assert.equal(calls, 1)
  time += 1
  await service.live(settings)
  await service.live({ ...settings, latitude: 57.15, longitude: -2.11 })
  assert.equal(calls, 3)
  time += 15 * 60_000
  assert.equal((await service.live(settings)).weather, 'clear')
  assert.equal(calls, 4)
})
