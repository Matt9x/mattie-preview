import { useDeskStore } from '../core/deskStore'
import { playVoiceChime } from './synthAudio'

export type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking'
export type VoiceReply = {
  replyText: string
  spokenSummary: string
  messageId: string
  requiresApproval: boolean
  roomId?: string
}
export interface VoiceTransport {
  transcribe(audio: Blob, signal: AbortSignal): Promise<{ text: string; engine: string }>
  command(transcript: string, signal: AbortSignal): Promise<VoiceReply>
  speak(text: string, signal: AbortSignal): Promise<Blob | null>
}
export interface VoiceOptions {
  enabled: boolean
  sandbox: boolean
  sttMode: 'browser' | 'api' | 'local-whisper'
  ttsMode: 'browser' | 'api' | 'off'
  ttsVoice?: string
  transport?: VoiceTransport
}
interface VoiceView {
  state: VoiceState
  caption: string
  micHot: boolean
  sandbox: boolean
  reply?: VoiceReply
}

type SpeechResult = { isFinal: boolean; 0: { transcript: string } }
type SpeechRecognizer = {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((event: { results: ArrayLike<SpeechResult> }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
type VoiceWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognizer
  webkitSpeechRecognition?: new () => SpeechRecognizer
  webkitAudioContext?: typeof AudioContext
}

export const sandboxPrompts = {
  due: 'What’s due in the next 24 hours?',
  rain: 'Switch to rainy studio',
  slots: 'Summarize active slots',
} as const
type SandboxPrompt = keyof typeof sandboxPrompts

const idle: VoiceView = { state: 'idle', caption: '', micHot: false, sandbox: false, reply: undefined }
const captureLimit = 30_000
const emptyBands = Object.freeze(Array<number>(8).fill(0))

function stopStream(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop()
}

function previewAnswer(prompt: SandboxPrompt) {
  const desk = useDeskStore.getState()
  switch (prompt) {
    case 'rain':
      desk.setWeatherOverride('rain')
      return 'Rain preview is on. The window light is softer.'
    case 'due': {
      const deadline = desk.oledDeadline
      const remaining = deadline ? deadline.dueAt - Date.now() : -1
      if (!deadline || remaining < 0 || remaining > 24 * 60 * 60_000) {
        return desk.dataSource === 'mock'
          ? 'The showcase includes a sample workspace review due at the end of the demo.'
          : 'There are no upcoming deadlines on this desk in the next 24 hours.'
      }
      const totalMinutes = Math.ceil(remaining / 60_000)
      const hours = Math.floor(totalMinutes / 60)
      const minutes = totalMinutes % 60
      return `${deadline.label} is next, due in ${hours ? hours + ' hours and ' : ''}${minutes} minutes.`
    }
    case 'slots': {
      const active = desk.slots.filter(slot => !['IDLE', 'COMPLETED', 'ERROR'].includes(slot.status))
      return active.length
        ? active.map(slot => slot.name + ': ' + slot.taskLabel).join('. ') + '.'
        : 'All four slots are at rest. Start the showcase to see an active desk.'
    }
  }
}

export class VoiceEngine {
  private options: VoiceOptions = { enabled: false, sandbox: false, sttMode: 'browser', ttsMode: 'browser' }
  private view: VoiceView = idle
  private readonly listeners = new Set<() => void>()
  private session?: AbortController
  private context?: AudioContext
  private capture?: { finish: () => void; dispose: () => void }
  private playback?: () => void
  private meter?: number
  private detachAnalyser?: () => void
  private timer?: ReturnType<typeof setTimeout>
  private cueActive = false

  snapshot = () => this.view
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  configure(options: VoiceOptions) {
    const previous = this.options
    this.options = options
    if (!options.enabled || options.sandbox !== previous.sandbox || options.sttMode !== previous.sttMode ||
      (this.cueActive && options.ttsMode === 'off')) this.stop()
    else if (options.ttsMode === 'off' && previous.ttsMode !== 'off') this.silence()
  }

  private update(patch: Partial<VoiceView>) {
    const before = this.view
    this.view = { ...this.view, ...patch }
    const desk = useDeskStore.getState()
    if (before.state !== this.view.state) desk.setVoiceState(this.view.state)
    if (before.micHot !== this.view.micHot) desk.setVoiceMicHot(this.view.micHot)
    for (const listener of this.listeners) listener()
  }

  private newSession() {
    this.stop()
    this.session = new AbortController()
    return this.session.signal
  }

  toggle() {
    if (!this.options.enabled) return
    if (this.view.state === 'listening' && this.capture) {
      this.finish()
    } else if (this.view.state !== 'idle') {
      this.stop()
    } else if (this.options.sandbox || !this.options.transport) {
      this.openSandbox('Choose a sample question.')
    } else {
      const signal = this.newSession()
      this.unlock()
      void this.listen(signal)
    }
  }

  stop() {
    this.session?.abort()
    this.session = undefined
    clearTimeout(this.timer)
    this.capture?.dispose()
    this.capture = undefined
    this.stopMeter()
    this.playback?.()
    this.playback = undefined
    this.cueActive = false
    if (this.view.micHot) playVoiceChime(false)
    if (this.view.state !== 'idle') this.update(idle)
    const context = this.context
    this.context = undefined
    if (context && context.state !== 'closed') void context.close().catch(() => {})
  }

  dispose() {
    this.stop()
    this.listeners.clear()
  }

  finish() {
    if (!this.capture) { this.stop(); return }
    const capture = this.capture
    this.endListening()
    try { capture.finish() } catch {
      capture.dispose()
      this.capture = undefined
      this.captionOnly('Recording ended early. Try the mic again.')
    }
  }

  silence() {
    if (this.view.state !== 'speaking' && !this.playback) return
    this.stopMeter()
    this.playback?.()
    this.playback = undefined
    this.update({ state: 'thinking' })
    this.dismissAfterCaption()
  }

  prompt(prompt: SandboxPrompt) {
    if (!this.view.sandbox || !this.options.enabled) return
    const signal = this.newSession()
    this.unlock()
    this.update({ state: 'speaking', caption: previewAnswer(prompt), sandbox: true, micHot: false })
    void this.speak(this.view.caption, signal, true)
  }

  cue(text: string) {
    if (!text.trim() || !this.options.enabled || this.options.sandbox || this.options.ttsMode === 'off' ||
      this.view.state !== 'idle' || useDeskStore.getState().audioMuted) return
    const signal = this.newSession()
    this.cueActive = true
    this.update({ state: 'speaking', caption: text })
    void this.speak(text, signal)
  }

  private unlock() {
    try {
      if (typeof window === 'undefined') return
      const Context = window.AudioContext ?? (window as VoiceWindow).webkitAudioContext
      if (!this.context && Context) this.context = new Context()
      if (this.context?.state === 'suspended') void this.context.resume().catch(() => {})
    } catch {
      // A blocked audio context does not prevent dictation or text replies.
    }
  }

  private openSandbox(caption: string) {
    this.newSession()
    this.update({ state: 'listening', caption, sandbox: true })
  }

  private async listen(signal: AbortSignal) {
    this.update({ state: 'listening', caption: 'Opening microphone…' })
    const Recognition = (window as VoiceWindow).SpeechRecognition ?? (window as VoiceWindow).webkitSpeechRecognition
    if (!navigator.mediaDevices?.getUserMedia || (this.options.sttMode === 'browser' ? !Recognition : typeof MediaRecorder === 'undefined')) {
      this.openSandbox('Microphone or speech recognition unavailable. Try a sample question.')
      return
    }
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      if (signal.aborted) { stopStream(stream); return }
      if (this.options.sttMode === 'browser' && Recognition) this.captureRecognition(stream, new Recognition(), signal)
      else this.captureRecording(stream, signal)
      this.update({ caption: 'Listening…', micHot: true })
      playVoiceChime(true)
      try {
        if (this.context) {
          const source = this.context.createMediaStreamSource(stream)
          this.startMeter(source)
        }
      } catch { /* The microphone can continue without an analyser. */ }
      this.timer = setTimeout(() => this.finish(), captureLimit)
    } catch {
      if (stream) stopStream(stream)
      if (!signal.aborted) this.openSandbox('Microphone unavailable. Try a sample question.')
    }
  }

  private captureRecognition(stream: MediaStream, recognition: SpeechRecognizer, signal: AbortSignal) {
    let transcript = ''
    let final = ''
    recognition.continuous = false
    recognition.interimResults = true
    recognition.lang = navigator.language || 'en-US'
    recognition.onresult = ({ results }) => {
      transcript = Array.from(results, result => result[0].transcript).join(' ').trim()
      final = Array.from(results).filter(result => result.isFinal).map(result => result[0].transcript).join(' ').trim()
      if (transcript && !signal.aborted) this.update({ caption: transcript })
    }
    const drop = () => {
      recognition.onend = null
      recognition.onresult = null
      recognition.onerror = null
      stopStream(stream)
    }
    recognition.onend = () => {
      drop()
      if (signal.aborted) return
      this.capture = undefined
      this.endListening()
      void this.submit(final || transcript, signal)
    }
    recognition.onerror = ({ error }) => {
      drop()
      if (signal.aborted) return
      this.capture = undefined
      if (error === 'no-speech') this.captionOnly('No speech detected. Try the mic again.')
      else this.openSandbox('Browser speech recognition is unavailable. Try a sample question.')
    }
    this.capture = {
      finish: () => {
        try { recognition.stop() } catch { recognition.onend?.() }
        stopStream(stream)
        if (this.capture) this.timer = setTimeout(() => recognition.onend?.(), 1800)
      },
      dispose: () => {
        drop()
        try { recognition.abort() } catch { /* Recognition already ended. */ }
      },
    }
    recognition.start()
  }

  private captureRecording(stream: MediaStream, signal: AbortSignal) {
    const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/wav', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type))
    if (!mimeType) throw new Error('This browser does not provide a supported recording format.')
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 48_000 })
    const chunks: Blob[] = []
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
    recorder.onstop = () => {
      stopStream(stream)
      if (signal.aborted) return
      this.capture = undefined
      this.endListening()
      void this.transcribe(new Blob(chunks, { type: recorder.mimeType }), signal)
    }
    recorder.onerror = () => {
      if (!signal.aborted) this.openSandbox('Recording failed. Try a sample question.')
    }
    this.capture = {
      finish: () => { if (recorder.state !== 'inactive') recorder.stop(); stopStream(stream) },
      dispose: () => {
        recorder.onstop = null
        recorder.ondataavailable = null
        recorder.onerror = null
        if (recorder.state !== 'inactive') recorder.stop()
        stopStream(stream)
      },
    }
    recorder.start()
  }

  private endListening() {
    clearTimeout(this.timer)
    this.stopMeter()
    if (this.view.micHot) playVoiceChime(false)
    this.update({ state: 'thinking', micHot: false, caption: this.view.caption === 'Listening…' ? 'Processing…' : this.view.caption })
  }

  private async transcribe(audio: Blob, signal: AbortSignal) {
    if (!audio.size) { this.captionOnly('No audio captured. Try the mic again.'); return }
    try {
      const result = await this.options.transport!.transcribe(audio, signal)
      if (!signal.aborted) await this.submit(result.text, signal)
    } catch {
      if (!signal.aborted) this.captionOnly('Transcription failed. Check the speech input connection in System.')
    }
  }

  private async submit(transcript: string, signal: AbortSignal) {
    if (!transcript.trim()) { this.captionOnly('No speech detected. Try the mic again.'); return }
    this.update({ state: 'thinking', caption: transcript, micHot: false })
    try {
      const reply = await this.options.transport!.command(transcript, signal)
      if (signal.aborted) return
      const spoken = reply.spokenSummary || reply.replyText
      this.update({ caption: spoken, reply })
      await this.speak(spoken, signal)
    } catch {
      if (!signal.aborted) this.captionOnly('Mattie Lead could not answer. Open Comms to check the connection.')
    }
  }

  private captionOnly(caption: string) {
    this.update({ state: 'thinking', caption, micHot: false })
    this.dismissAfterCaption()
  }

  private dismissAfterCaption() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.stop(), Math.max(2600, Math.min(8500, this.view.caption.length * 55)))
  }

  private async speak(text: string, signal: AbortSignal, preview = false) {
    const muted = () => this.options.ttsMode === 'off' || useDeskStore.getState().audioMuted
    if (!preview && !muted() && this.options.ttsMode === 'api') {
      try {
        const blob = await this.options.transport?.speak(text, signal)
        if (signal.aborted) return
        if (blob?.size && !muted() && await this.playAudio(blob, signal)) return
      } catch { /* Speak locally if the API is unavailable. */ }
    }
    if (signal.aborted) return
    if (!muted() && this.speakLocally(text, preview)) return
    if (preview) {
      this.simulateMeter()
      this.dismissAfterCaption()
    } else this.captionOnly(text)
  }

  private async playAudio(blob: Blob, signal: AbortSignal) {
    this.unlock()
    const context = this.context
    if (!context || context.state !== 'running') return false
    const data = await context.decodeAudioData(await blob.arrayBuffer())
    if (signal.aborted || context.state !== 'running' || useDeskStore.getState().audioMuted || this.options.ttsMode === 'off') return false
    const source = context.createBufferSource()
    source.buffer = data
    const volume = context.createGain()
    volume.gain.value = .78
    source.connect(volume).connect(context.destination)
    this.playback = () => {
      source.onended = null
      try { source.stop() } catch { /* Audio finished. */ }
      source.disconnect()
      volume.disconnect()
    }
    source.onended = () => this.speechEnded()
    this.update({ state: 'speaking' })
    this.startMeter(source)
    source.start()
    return true
  }

  private speakLocally(text: string, offline: boolean) {
    if (typeof window === 'undefined' || !window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') return false
    const synthesis = window.speechSynthesis
    const language = /[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en'
    const available = synthesis.getVoices().filter(voice => !offline || voice.localService)
    const preferred = this.options.ttsVoice?.trim().toLowerCase()
    const chosen = available.find(voice => preferred && [voice.name, voice.voiceURI].some(item => item.toLowerCase() === preferred)) ??
      available.find(voice => voice.localService && voice.lang.startsWith(language)) ??
      available.find(voice => voice.lang.startsWith(language))
    if (offline && !chosen) return false
    const utterance = new SpeechSynthesisUtterance(text)
    if (chosen) utterance.voice = chosen
    utterance.lang = chosen?.lang ?? (language === 'zh' ? 'zh-CN' : 'en-US')
    utterance.rate = .94
    utterance.volume = .7
    this.playback = () => {
      utterance.onstart = null
      utterance.onend = null
      utterance.onerror = null
      synthesis.cancel()
    }
    utterance.onstart = () => {
      this.update({ state: 'speaking' })
      this.simulateMeter()
    }
    utterance.onend = () => this.speechEnded()
    utterance.onerror = () => this.speechEnded()
    try { synthesis.speak(utterance) } catch { this.playback = undefined; return false }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.speechEnded(), Math.max(12_000, Math.min(45_000, text.length * 130)))
    return true
  }

  private speechEnded() {
    this.stopMeter()
    this.playback?.()
    this.playback = undefined
    if (this.view.sandbox) {
      this.update({ state: 'listening' })
    } else {
      this.update({ state: 'thinking' })
    }
    this.dismissAfterCaption()
  }

  private stopMeter() {
    clearInterval(this.meter)
    this.meter = undefined
    this.detachAnalyser?.()
    this.detachAnalyser = undefined
    const desk = useDeskStore.getState()
    if (desk.voiceAudioLevel || desk.voiceAudioBands.some(value => value > 0)) desk.setVoiceAudio(0, emptyBands)
  }

  private startMeter(source: AudioNode) {
    this.stopMeter()
    const analyser = source.context.createAnalyser()
    analyser.fftSize = 1024
    analyser.smoothingTimeConstant = .58
    analyser.minDecibels = -72
    analyser.maxDecibels = -19
    source.connect(analyser)
    this.detachAnalyser = () => { source.disconnect(analyser); analyser.disconnect() }
    const data = new Uint8Array(analyser.frequencyBinCount)
    const limits = [120, 240, 410, 640, 950, 1400, 2100, 3100, 4800]
      .map(hz => Math.min(data.length, Math.max(1, Math.round(hz * analyser.fftSize / source.context.sampleRate))))
    this.meter = window.setInterval(() => {
      analyser.getByteFrequencyData(data)
      const bands = limits.slice(1).map((end, index) => {
        let total = 0
        for (let bin = limits[index]; bin < end; bin++) total += data[bin]
        return total / (Math.max(1, end - limits[index]) * 255)
      })
      this.updateMeter(bands)
    }, 45)
  }

  private simulateMeter() {
    this.stopMeter()
    if (typeof window === 'undefined') return
    const start = performance.now()
    const tick = () => {
      const age = (performance.now() - start) / 1000
      this.updateMeter(emptyBands.map((_, index) => .12 + .68 * Math.abs(Math.sin(age * (5 + index * .18) + index * .86)) * (1 - index * .065)))
    }
    tick()
    this.meter = window.setInterval(tick, 65)
  }

  private updateMeter(bands: readonly number[]) {
    const average = bands.reduce((sum, value) => sum + value, 0) / bands.length
    useDeskStore.getState().setVoiceAudio(average, bands)
  }
}
