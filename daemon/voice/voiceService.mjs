const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const localHosts = ['localhost', '127.0.0.1', '[::1]']
const defaultQuietHours = Object.freeze({ enabled: true, start: '23:00', end: '07:30' })
export const defaultVoice = Object.freeze({ enabled: true, hotkey: 'Alt+Space',
  sttMode: 'browser', sttBaseUrl: '', sttModel: 'whisper-1',
  ttsMode: 'browser', ttsVoice: 'alloy', ttsBaseUrl: '', ttsModel: 'tts-1',
  announceBriefing: false, announceDdl: false, announceApproval: false, quietHours: defaultQuietHours,
})

const fail = (status, message) => Object.assign(new Error(message), { status })
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
const inputTypes = { 'audio/webm': 'webm', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/ogg': 'ogg', 'audio/mp4': 'mp4' }
const outputTypes = new Set(['audio/mpeg', ...Object.keys(inputTypes), 'audio/aac', 'audio/flac'])
const cueToggles = { briefing: 'announceBriefing', ddl: 'announceDdl', approval: 'announceApproval' }
const sentenceSplitter = new Intl.Segmenter(undefined, { granularity: 'sentence' })
export const maxVoiceAudioBytes = 8 * 1024 * 1024
export const supportsVoiceAudio = mime => Object.hasOwn(inputTypes, mime)
const chordModifiers = { alt: 'Alt', option: 'Alt', shift: 'Shift', ctrl: 'Ctrl', control: 'Ctrl',
  cmd: 'Super', command: 'Super', meta: 'Super', super: 'Super', cmdorctrl: 'CmdOrCtrl', commandorcontrol: 'CmdOrCtrl' }

export function voiceHotkey(value) {
  const parts = typeof value === 'string' && value.length <= 64 ? value.split('+').map(part => part.trim().toLowerCase()) : []
  const rawKey = parts.pop()
  const modifiers = parts.map(part => Object.hasOwn(chordModifiers, part) ? chordModifiers[part] : undefined)
  const key = rawKey?.replace(/^(?:key([a-z])|digit([0-9]))$/, (_, letter, digit) => letter ?? digit)
  if (!modifiers.length || modifiers.some(modifier => !modifier) || new Set(modifiers).size !== modifiers.length ||
      !key || !/^(?:space|[a-z0-9]|f(?:[1-9]|1[0-2]))$/.test(key) ||
      modifiers.includes('CmdOrCtrl') && (modifiers.includes('Ctrl') || modifiers.includes('Super'))) {
    throw fail(400, 'Use a modifier and a key, such as Alt+Space or Alt+Shift+V.')
  }
  return [...modifiers, key === 'space' ? 'Space' : key.toUpperCase()].join('+')
}

export function publicVoiceSettings(voice) {
  const settings = Object.fromEntries(Object.entries(defaultVoice).map(([key, value]) => [key, voice?.[key] ?? value]))
  const quietHours = Object.fromEntries(Object.entries(defaultQuietHours).map(([key, value]) => [key, voice?.quietHours?.[key] ?? value]))
  return { ...settings, quietHours }
}

export function voiceBaseUrl(input, localOnly = false) {
  if (input === '') return ''
  if (typeof input !== 'string' || input.length > 2048) throw fail(400, 'Invalid voice endpoint.')
  let url
  try { url = new URL(input) } catch { throw fail(400, 'Invalid voice endpoint.') }
  const local = localHosts.includes(url.hostname)
  if ((localOnly && !local) || !(url.protocol === 'https:' || url.protocol === 'http:' && local) ||
      url.search || url.hash || url.username || url.password) {
    throw fail(400, localOnly ? 'Use a loopback Whisper endpoint without credentials.' : 'Use HTTPS or a loopback voice endpoint without credentials.')
  }
  return url.href.replace(/\/+$/, '')
}

export function validQuietTime(value) {
  return typeof value === 'string' && timePattern.test(value)
}

function profileQuietHours(profile) {
  const range = /(\d{2}:\d{2})\s*(?:–|—|-|to)\s*(\d{2}:\d{2})/i
  const text = typeof profile === 'string' ? profile : ''
  const inline = text.match(/^\s*(?:[-*]\s*)?quiet\s*hours\s*:[^\r\n]*/im)?.[0]
  const section = text.split(/^\s*#{1,6}\s+/m).find(part => /^[^\r\n]*quiet\s*hours/i.test(part))
  const match = (inline ?? section ?? '').match(range)
  if (match && validQuietTime(match[1]) && validQuietTime(match[2])) return { enabled: true, start: match[1], end: match[2] }
  return undefined
}

export function isQuietHours(now, quietHours, profileMd) {
  const base = profileQuietHours(profileMd) ?? defaultQuietHours
  const settings = { ...base, ...quietHours }
  if (settings.enabled === false || !validQuietTime(settings.start) || !validQuietTime(settings.end)) return false
  const date = new Date(now)
  const current = date.getHours() * 60 + date.getMinutes()
  const start = minutes(settings.start), end = minutes(settings.end)
  return start <= end ? current >= start && current < end : current >= start || current < end
}

export function spokenSummary(value) {
  const text = value.replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s*\[[^\]\r\n]+(?:\.pdf · p\.\d+|\.(?:md|markdown) § [^\]\r\n]+)\]/gi, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '').replace(/[`*_#]+/g, '').replace(/\s+/g, ' ').trim()
  const summary = [...sentenceSplitter.segment(text)].slice(0, 2).map(({ segment }) => segment).join('').trim()
  if (!summary) return 'The full response is in Comms.'
  return summary.length <= 280 ? summary : summary.slice(0, 277).replace(/\s+\S*$/, '').trim() + '…'
}

function providerEndpoint(base, operation, localOnly = false) {
  const safe = voiceBaseUrl(base, localOnly)
  if (!safe) throw fail(503, 'Voice endpoint is unconfigured.')
  return safe + (safe.endsWith('/v1') ? '' : '/v1') + '/audio/' + operation
}

async function responseBytes(response, limit) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw fail(502, 'Voice provider returned an error.')
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > limit) throw fail(502, 'Voice provider response exceeded its limit.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function createVoiceService({ getSettings, getSecret, getProfile, command, emitCue = () => {},
  fetchImpl = globalThis.fetch, now = Date.now, testMode = false, sanitize = String }) {
  async function send(endpoint, body, { key, json = false, signal }) {
    const headers = {}
    if (key) headers.Authorization = 'Bearer ' + key
    if (json) headers['Content-Type'] = 'application/json'
    const timeout = AbortSignal.timeout(25000)
    try {
      return await fetchImpl(endpoint, { method: 'POST', redirect: 'error', headers, body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    } catch { throw fail(502, 'Voice provider could not be reached.') }
  }

  async function enabledSettings() {
    const settings = await getSettings()
    if (!publicVoiceSettings(settings.voice).enabled) throw fail(403, 'Voice is disabled.')
    return settings
  }

  return {
    async transcribe({ audio, mime, mockTranscript, signal }) {
      const settings = await enabledSettings()
      if (mockTranscript !== undefined) {
        if (!testMode) throw fail(415, 'Send recorded audio.')
        if (typeof mockTranscript !== 'string' || !mockTranscript.trim() || mockTranscript.length > 12000) {
          throw fail(400, 'Provide a valid mock transcript.')
        }
        return { text: sanitize(mockTranscript.trim()), engine: 'mock' }
      }
      const { sttMode, sttBaseUrl, sttModel } = publicVoiceSettings(settings.voice)
      if (sttMode === 'browser') throw fail(503, 'Browser recognition is selected.')
      if (!supportsVoiceAudio(mime) || !audio?.length) throw fail(415, 'Send WebM or WAV audio.')
      const local = sttMode === 'local-whisper'
      const endpoint = providerEndpoint(sttBaseUrl, 'transcriptions', local)
      const key = local ? undefined : await getSecret('voiceSttApiKey') || await getSecret('plannerApiKey')
      const form = new FormData()
      form.append('file', new Blob([audio], { type: mime }), 'voice.' + inputTypes[mime])
      form.append('model', sttModel || defaultVoice.sttModel)
      const bytes = await responseBytes(await send(endpoint, form, { key, signal }), 64 * 1024)
      let payload
      try { payload = JSON.parse(bytes.toString('utf8')) } catch { throw fail(502, 'Voice provider returned an invalid transcript.') }
      if (typeof payload?.text !== 'string') throw fail(502, 'Voice provider returned an invalid transcript.')
      return { text: sanitize(payload.text.trim()).slice(0, 12000), engine: local ? 'local-whisper' : 'api' }
    },
    async command({ transcript, roomId }) {
      await enabledSettings()
      if (typeof transcript !== 'string' || !transcript.trim() || transcript.length > 12000 ||
          roomId !== undefined && (typeof roomId !== 'string' || !roomId.trim() || roomId.length > 128)) {
        throw fail(400, 'Provide a transcript and an optional room ID.')
      }
      const result = await command({ transcript: sanitize(transcript.trim()), roomId })
      return { ...result, spokenSummary: spokenSummary(result.replyText) }
    },
    async speak({ text, signal }) {
      const settings = await enabledSettings()
      const { ttsMode, ttsBaseUrl, ttsModel, ttsVoice } = publicVoiceSettings(settings.voice)
      if (ttsMode !== 'api') throw fail(503, 'API speech is not configured.')
      if (typeof text !== 'string' || !text.trim() || text.length > 4096) throw fail(400, 'Provide text for speech.')
      const endpoint = providerEndpoint(ttsBaseUrl, 'speech')
      const key = await getSecret('voiceTtsApiKey') || await getSecret('plannerApiKey')
      const response = await send(endpoint, JSON.stringify({ input: sanitize(text.trim()), model: ttsModel || defaultVoice.ttsModel,
        voice: ttsVoice || defaultVoice.ttsVoice, response_format: 'mp3' }), { key, signal, json: true })
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      const contentType = mime === 'application/octet-stream' ? 'audio/mpeg' : mime
      if (response.ok && !outputTypes.has(contentType)) {
        await response.body?.cancel()
        throw fail(502, 'Voice provider returned an invalid audio type.')
      }
      const bytes = await responseBytes(response, maxVoiceAudioBytes)
      if (!bytes.length) throw fail(502, 'Voice provider returned empty audio.')
      return { bytes, contentType }
    },
    async cue(category, text, urgent = false) {
      if (!Object.hasOwn(cueToggles, category)) return
      const { voice } = await getSettings()
      const config = publicVoiceSettings(voice)
      if (!config.enabled || config.ttsMode === 'off' || !config[cueToggles[category]]) return
      const profile = voice?.quietHours?.start && voice?.quietHours?.end ? '' : await getProfile()
      if (isQuietHours(now(), voice?.quietHours, profile)) return
      emitCue({ type: 'jarvis_voice_cue', category, text: spokenSummary(sanitize(text)), urgent })
    },
  }
}
