import { useEffect, useMemo, useState } from 'react'
import { selectBridgeEndpoint, useDeskStore } from '../core/deskStore'
import { setRainAudioEnabled } from '../audio/synthAudio'
import {
  bridgeHttpOrigin, createVoiceTransport, defaultEnvironment, defaultVoice, livingSettingsChanged,
  readLiveWeather, readLivingSettings, type LiveWeather, type LivingSettings,
} from './phase7Client'

export function useLivingDesk() {
  const source = useDeskStore(s => s.dataSource)
  const endpoint = useDeskStore(s => s.bridgeUrl)
  const bridgeEndpoint = useDeskStore(selectBridgeEndpoint)
  const origin = bridgeEndpoint ? bridgeHttpOrigin(bridgeEndpoint) : undefined
  const [settings, setSettings] = useState<{ origin: string; values: LivingSettings }>()
  const values = settings && settings.origin === origin ? settings.values : undefined
  const environment = values?.environment ?? defaultEnvironment
  const voice = values?.voice ?? defaultVoice
  const liveVoiceOrigin = values?.voice ? origin : undefined
  const transport = useMemo(() => liveVoiceOrigin ? createVoiceTransport(liveVoiceOrigin) : undefined, [liveVoiceOrigin])

  useEffect(() => {
    if (!origin) { setSettings(undefined); return }
    let request: AbortController | undefined
    const update = () => {
      const current = new AbortController()
      request?.abort()
      request = current
      void readLivingSettings(origin, current.signal).then(values => {
        if (!current.signal.aborted) setSettings({ origin, values })
      }).catch(() => {})
    }
    update()
    window.addEventListener(livingSettingsChanged, update)
    return () => { request?.abort(); window.removeEventListener(livingSettingsChanged, update) }
  }, [origin])

  useEffect(() => {
    useDeskStore.getState().setWeatherOverride(null)
  }, [source, endpoint, environment.mode])

  useEffect(() => {
    const controller = new AbortController()
    let live: LiveWeather = { latitude: environment.latitude, longitude: environment.longitude,
      weather: environment.mode === 'auto' ? 'clear' : environment.mode }
    function apply() {
      useDeskStore.getState().setLiveEnvironment({
        ...live, cloudCover: live.cloudCover ?? undefined, precipitation: live.precipitation ?? undefined,
      })
    }
    function refresh() {
      if (!origin) return
      void readLiveWeather(origin, controller.signal).then(weather => {
        if (controller.signal.aborted) return
        if (Number.isFinite(weather.latitude) && Number.isFinite(weather.longitude) &&
          ['clear', 'partly-cloudy', 'overcast', 'rain'].includes(weather.weather)) { live = weather; apply() }
      }).catch(() => {})
    }
    apply()
    refresh()
    const solarTimer = window.setInterval(apply, 30_000)
    const weatherTimer = origin ? window.setInterval(refresh, 15 * 60_000) : undefined
    return () => { controller.abort(); window.clearInterval(solarTimer); window.clearInterval(weatherTimer) }
  }, [environment.latitude, environment.longitude, environment.mode, origin])

  const rainAudio = source === 'mock' || environment.rainAudio === true
  useEffect(() => {
    setRainAudioEnabled(rainAudio)
    return () => setRainAudioEnabled(false)
  }, [rainAudio])

  return { voice, transport, sandbox: !liveVoiceOrigin }
}
