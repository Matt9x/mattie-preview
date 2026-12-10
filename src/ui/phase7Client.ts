import type { VoiceTransport } from '../audio/voiceEngine'

export type WeatherPreview = 'clear' | 'overcast' | 'rain'
export type EnvironmentSettings = {
  latitude: number; longitude: number; locationLabel: string; mode: 'auto' | WeatherPreview; rainAudio?: boolean
}
export type VoiceSettings = {
  enabled: boolean; hotkey: string; sttMode: 'browser' | 'api' | 'local-whisper'; sttBaseUrl: string; sttModel: string
  ttsMode: 'browser' | 'api' | 'off'; ttsVoice: string; ttsBaseUrl: string; ttsModel: string
  announceBriefing: boolean; announceDdl: boolean; announceApproval: boolean
  quietHours: { enabled: boolean; start: string; end: string }
}
export type LivingSettings = { environment?: EnvironmentSettings; voice?: VoiceSettings }
export type LiveWeather = {
  latitude: number; longitude: number; weather: WeatherPreview | 'partly-cloudy'
  cloudCover?: number | null; precipitation?: number | null
}
export type VoiceCue = { id: string; text: string; category: 'briefing' | 'ddl' | 'approval' | 'nudge'; urgent: boolean }
export const locations = {
  Guangzhou: { latitude: 23.1291, longitude: 113.2644 },
  Aberdeen: { latitude: 57.1497, longitude: -2.0943 },
}
export const defaultEnvironment: EnvironmentSettings = { ...locations.Guangzhou, locationLabel: 'Guangzhou', mode: 'auto' }
export const defaultVoice: VoiceSettings = {
  enabled: true, hotkey: 'Alt+Space', sttMode: 'browser', sttBaseUrl: '', sttModel: 'whisper-1',
  ttsMode: 'browser', ttsVoice: '', ttsBaseUrl: '', ttsModel: 'tts-1',
  announceBriefing: false, announceDdl: false, announceApproval: false,
  quietHours: { enabled: true, start: '23:00', end: '07:30' },
}
export const livingSettingsChanged = 'mattie:living-settings-changed'

export function bridgeHttpOrigin(endpoint: string) {
  try {
    const url = new URL(endpoint)
    if (!['ws:', 'wss:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) return undefined
    return (url.protocol === 'wss:' ? 'https://' : 'http://') + url.host
  } catch { return undefined }
}

async function localResponse(origin: string, path: string, init: RequestInit) {
  return fetch(origin + path, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store' })
}
async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null)
  if (!response.ok || body == null) {
    throw new Error(typeof body?.error === 'string' ? body.error : 'The local bridge could not complete the request.')
  }
  return body as T
}
export async function readLivingSettings(origin: string, signal: AbortSignal) {
  return readJson<LivingSettings>(await localResponse(origin, '/api/settings', { signal }))
}
export async function readLiveWeather(origin: string, signal: AbortSignal) {
  return readJson<LiveWeather>(await localResponse(origin, '/api/environment/live', { signal }))
}

export function createVoiceTransport(origin: string): VoiceTransport {
  const jsonPost = (path: string, body: object, signal: AbortSignal) => localResponse(origin, '/api/voice/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  })
  return {
    transcribe: async (audio, signal) => readJson(await localResponse(origin, '/api/voice/transcribe', {
      method: 'POST', headers: { 'Content-Type': audio.type || 'audio/webm' }, body: audio, signal,
    })),
    command: async (transcript, signal) => readJson(await jsonPost('command', { transcript }, signal)),
    speak: async (text, signal) => {
      const response = await jsonPost('speak', { text }, signal)
      if (!response.ok || !response.headers.get('Content-Type')?.startsWith('audio/')) return null
      return response.blob()
    },
  }
}
