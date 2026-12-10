import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { sandboxPrompts, VoiceEngine, type VoiceOptions } from '../audio/voiceEngine'
import { useDeskStore } from '../core/deskStore'
import './voicePill.css'

interface VoicePillProps extends VoiceOptions {
  toggleToken: number
  hotkey?: string
  cue?: { id?: string; text: string; category: 'briefing' | 'ddl' | 'approval' | 'nudge'; urgent?: boolean } | null
  onOpenComms: (messageId?: string, roomId?: string) => void
  portalHost?: HTMLElement | null
}

function Spectrum() {
  const bands = useDeskStore(state => state.voiceAudioBands)
  return <span className="voice-spectrum" aria-hidden="true">
    {Array.from({ length: 8 }, (_, index) => <i key={index}
      style={{ height: (3 + Math.round((bands[index] || 0) * 5) * 3) + 'px' }} />)}
  </span>
}

export default function VoicePill(props: VoicePillProps) {
  const { toggleToken, hotkey = 'Alt+Space', cue, onOpenComms, portalHost, enabled, sandbox, sttMode, ttsMode, ttsVoice, transport } = props
  const [engine] = useState(() => new VoiceEngine())
  const view = useSyncExternalStore(engine.subscribe, engine.snapshot)
  const muted = useDeskStore(state => state.audioMuted)
  const lastToggle = useRef(0)
  const lastCue = useRef<typeof cue>(null)

  useEffect(() => () => engine.dispose(), [engine])
  useEffect(() => {
    engine.configure({ enabled, sandbox, sttMode, ttsMode, ttsVoice, transport })
  }, [engine, enabled, sandbox, sttMode, ttsMode, ttsVoice, transport])
  useEffect(() => {
    const shouldToggle = (toggleToken - lastToggle.current) % 2 === 1
    lastToggle.current = toggleToken
    if (shouldToggle) engine.toggle()
  }, [engine, toggleToken])
  useEffect(() => {
    if (!cue) { lastCue.current = null; return }
    if (cue === lastCue.current || (cue.id && cue.id === lastCue.current?.id)) return
    lastCue.current = cue
    engine.cue(cue.text)
  }, [engine, cue])
  useEffect(() => { if (muted) engine.silence() }, [engine, muted])
  useEffect(() => {
    if (view.state === 'idle') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopImmediatePropagation()
      engine.stop()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [engine, view.state])

  if (!enabled || view.state === 'idle') return null
  const label = view.state === 'speaking' ? 'Speak' : view.state === 'listening' ? 'Listen' : view.reply ? 'Reply' : 'Think'
  const pill = <section className="voice-pill" aria-label={view.sandbox ? 'Voice Sandbox' : 'Mattie Voice'}>
    <div className="voice-pill-readout">
      <div className="voice-pill-status" data-hot={view.micHot}>
        <i aria-hidden="true" />
        <span>{view.sandbox ? 'Voice Sandbox' : label}</span>
        <Spectrum />
      </div>
      <p className="voice-pill-caption" role="status">{view.caption}</p>
      {view.reply?.requiresApproval && <p className="voice-pill-approval">Signal Orange key approval required</p>}
    </div>
    <div className="voice-pill-actions">
      <button type="button" title={hotkey} onClick={() => {
        if (view.micHot) engine.finish()
        else engine.stop()
      }}>Stop</button>
      <button type="button" aria-pressed={muted} onClick={() => {
        useDeskStore.getState().toggleAudio()
        if (!muted) engine.silence()
      }}>{muted ? 'Muted' : 'Mute'}</button>
      <button type="button" className="voice-pill-comms" onClick={() => {
        const reply = view.reply
        engine.stop()
        onOpenComms(reply?.messageId, reply?.roomId ?? (view.sandbox ? undefined : 'dm-lead'))
      }}>Open in Comms</button>
    </div>
    {view.sandbox && <div className="voice-pill-prompts">
      {(Object.keys(sandboxPrompts) as (keyof typeof sandboxPrompts)[]).map(prompt =>
        <button type="button" key={prompt} onClick={() => engine.prompt(prompt)}>{sandboxPrompts[prompt]}</button>)}
    </div>}
  </section>

  return portalHost ? createPortal(pill, portalHost) : pill
}
