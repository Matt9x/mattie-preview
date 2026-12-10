import { useEffect, useState } from 'react'
import type { Settings, WorkbenchClient } from '../workbenchClient'
import {
  defaultEnvironment, defaultVoice, livingSettingsChanged, locations, type EnvironmentSettings, type VoiceSettings,
} from '../phase7Client'
import { SystemFeedback, useSystemAction } from './systemFields'

const announcements = [
  ['announceBriefing', 'Morning briefing'],
  ['announceDdl', 'Deadline alerts'],
  ['announceApproval', 'Approval requests'],
] as const

function environmentDraft(settings: Settings) {
  const values = { ...defaultEnvironment, ...settings.environment }
  return { ...values, latitude: String(values.latitude), longitude: String(values.longitude) }
}
function voiceDraft(settings: Settings) {
  return { ...defaultVoice, ...settings.voice, quietHours: { ...defaultVoice.quietHours, ...settings.voice?.quietHours } }
}

export default function VoiceAtmosphere({ settings, client }: { settings: Settings; client: WorkbenchClient }) {
  const [environment, setEnvironment] = useState(() => environmentDraft(settings))
  const [voice, setVoice] = useState(() => voiceDraft(settings))
  const [dirty, setDirty] = useState(false)
  const action = useSystemAction()
  const place = (Object.keys(locations) as (keyof typeof locations)[]).find(key => {
    const point = locations[key]
    return key === environment.locationLabel && point.latitude === Number(environment.latitude) &&
      point.longitude === Number(environment.longitude)
  }) ?? 'manual'

  useEffect(() => {
    if (dirty) return
    setEnvironment(environmentDraft(settings))
    setVoice(voiceDraft(settings))
  }, [settings, dirty])

  function updateEnvironment(patch: Partial<typeof environment>) {
    setEnvironment(current => ({ ...current, ...patch }))
    setDirty(true)
  }
  function updateVoice(patch: Partial<VoiceSettings>) {
    setVoice(current => ({ ...current, ...patch }))
    setDirty(true)
  }
  function pickLocation(key: string) {
    if (key === 'manual') { updateEnvironment({ locationLabel: 'Manual location' }); return }
    const point = locations[key as keyof typeof locations]
    updateEnvironment({ locationLabel: key, latitude: String(point.latitude), longitude: String(point.longitude) })
  }
  async function detect() {
    if (!navigator.geolocation) throw new Error('Location detection is unavailable in this browser.')
    const position = await new Promise<GeolocationPosition>((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, () => reject(new Error('Location could not be detected. Enter coordinates manually.')),
        { maximumAge: 60_000, timeout: 12_000 }))
    updateEnvironment({
      locationLabel: 'Detected location', latitude: position.coords.latitude.toFixed(4), longitude: position.coords.longitude.toFixed(4),
    })
    return 'Coordinates detected.'
  }
  async function save() {
    const saved = {
      environment: { ...environment, latitude: Number(environment.latitude), longitude: Number(environment.longitude) },
      voice: { ...voice, hotkey: voice.hotkey.trim() },
    }
    await client.request('PATCH', '/api/settings', saved)
    window.dispatchEvent(new Event(livingSettingsChanged))
    await client.refresh()
    setDirty(false)
    return 'Voice and atmosphere settings saved.'
  }

  return <form className="wb-editor wb-voice-settings" aria-label="Voice & Atmosphere" onSubmit={e => { e.preventDefault(); void action.run(save) }}>
    <h3>Voice &amp; Atmosphere</h3>
    <fieldset disabled={action.busy}>
      <legend>Atmosphere</legend>
      <div className="wb-cols">
        <label>Weather source<select aria-label="Weather source" value={environment.mode}
          onChange={e => updateEnvironment({ mode: e.target.value as EnvironmentSettings['mode'] })}>
          <option value="auto">Auto Live</option><option value="clear">Clear</option>
          <option value="overcast">Overcast</option><option value="rain">Rain</option>
        </select></label>
        <label>Location<select aria-label="Location" value={place} onChange={e => pickLocation(e.target.value)}>
          {Object.keys(locations).map(location => <option key={location}>{location}</option>)}
          <option value="manual">Manual coordinates</option>
        </select></label>
      </div>
      {place === 'manual' && <label>Location label<input required maxLength={80} value={environment.locationLabel}
        onChange={e => updateEnvironment({ locationLabel: e.target.value })}/></label>}
      <div className="wb-cols">
        <label>Latitude<input required type="number" min="-90" max="90" step="any" value={environment.latitude}
          onChange={e => updateEnvironment({ latitude: e.target.value })} /></label>
        <label>Longitude<input required type="number" min="-180" max="180" step="any" value={environment.longitude}
          onChange={e => updateEnvironment({ longitude: e.target.value })} /></label>
      </div>
      <div className="wb-actions">
        <button type="button" onClick={() => void action.run(detect)}>Detect location</button>
        <label className="wb-inline-check"><input type="checkbox" checked={environment.rainAudio === true}
          onChange={e => updateEnvironment({ rainAudio: e.target.checked })}/>Quiet rain audio</label>
      </div>
    </fieldset>
    <fieldset disabled={action.busy}>
      <legend>Voice</legend>
      <label className="wb-inline-check"><input type="checkbox" checked={voice.enabled}
        onChange={e => updateVoice({ enabled: e.target.checked })}/>Enable voice</label>
      <label>Voice hotkey<input required maxLength={48} value={voice.hotkey} placeholder="Alt+Space"
        onChange={e => updateVoice({ hotkey: e.target.value })}/></label>
      <div className="wb-cols">
        <label>Speech recognition<select aria-label="Speech recognition" value={voice.sttMode}
          onChange={e => updateVoice({ sttMode: e.target.value as VoiceSettings['sttMode'] })}>
          <option value="browser">Browser</option><option value="api">Model API</option><option value="local-whisper">Local Whisper</option>
        </select></label>
        <label>Text to speech<select aria-label="Text to speech" value={voice.ttsMode} onChange={e => updateVoice({ ttsMode: e.target.value as VoiceSettings['ttsMode'] })}>
          <option value="browser">Browser</option><option value="api">Model API</option><option value="off">Off</option>
        </select></label>
      </div>
      {voice.sttMode !== 'browser' && <div className="wb-cols">
        <label>Recognition API base URL<input type="url" value={voice.sttBaseUrl} placeholder="http://127.0.0.1:8080"
          onChange={e => updateVoice({ sttBaseUrl: e.target.value })}/></label>
        <label>Recognition model<input value={voice.sttModel} onChange={e => updateVoice({ sttModel: e.target.value })}/></label>
      </div>}
      {voice.ttsMode === 'api' && <div className="wb-cols">
        <label>Speech API base URL<input type="url" value={voice.ttsBaseUrl} placeholder="https://…"
          onChange={e => updateVoice({ ttsBaseUrl: e.target.value })}/></label>
        <label>Speech model<input value={voice.ttsModel} onChange={e => updateVoice({ ttsModel: e.target.value })}/></label>
      </div>}
      {voice.ttsMode !== 'off' && <label>Preferred voice<input value={voice.ttsVoice} placeholder="Automatic"
        onChange={e => updateVoice({ ttsVoice: e.target.value })}/></label>}
    </fieldset>
    <fieldset disabled={action.busy}>
      <legend>Announcements</legend>
      {announcements.map(([key, label]) => <label className="wb-inline-check" key={key}>
        <input type="checkbox" checked={voice[key]} onChange={e => updateVoice({ [key]: e.target.checked })}/>{label}
      </label>)}
      <label className="wb-inline-check"><input type="checkbox" checked={voice.quietHours.enabled}
        onChange={e => updateVoice({ quietHours: { ...voice.quietHours, enabled: e.target.checked } })}/>Quiet hours</label>
      {voice.quietHours.enabled && <div className="wb-cols">
        <label>From<input type="time" required value={voice.quietHours.start}
          onChange={e => updateVoice({ quietHours: { ...voice.quietHours, start: e.target.value } })}/></label>
        <label>Until<input type="time" required value={voice.quietHours.end}
          onChange={e => updateVoice({ quietHours: { ...voice.quietHours, end: e.target.value } })}/></label>
      </div>}
    </fieldset>
    <div className="wb-actions"><button type="submit" className="wb-primary" disabled={!dirty || action.busy}>Save voice &amp; atmosphere</button></div>
    <SystemFeedback {...action}/>
  </form>
}
