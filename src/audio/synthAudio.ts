import { useDeskStore } from '../core/deskStore'
import type { AmbientLayer } from '../core/focusState'

let context: AudioContext | undefined
let output: GainNode | undefined
let noise: AudioBuffer | undefined
let rainEnabled = false
const ambience = new Map<AmbientLayer, { source: AudioBufferSourceNode; gain: GainNode }>()
const releases = new Set<() => void>()
const layers = {
  rain: { frequency: 560, q: .42, level: .095, smoothing: .94 },
  brown: { frequency: 175, q: .55, level: .087, smoothing: .99 },
  tick: { frequency: 950, q: 1.3, level: .09, smoothing: .22 },
  air: { frequency: 985, q: .32, level: .06, smoothing: .78 },
} satisfies Record<AmbientLayer, { frequency: number; q: number; level: number; smoothing: number }>

function unlock() {
  if (!context) {
    const Context = window.AudioContext ?? (window as Window & {
      webkitAudioContext?: typeof AudioContext
    }).webkitAudioContext
    if (!Context) return
    context = new Context()
    output = context.createGain()
    output.gain.value = useDeskStore.getState().audioMuted ? 0 : 0.58
    output.connect(context.destination)

    noise = context.createBuffer(1, Math.ceil(context.sampleRate * 0.09), context.sampleRate)
    const samples = noise.getChannelData(0)
    for (let i = 0; i < samples.length; i++) samples[i] = 2 * Math.random() - 1
  }
  if (context.state === 'suspended') void context.resume().catch(() => {})
  updateAmbience()
}

function createAmbience(context: AudioContext, output: AudioNode, layer: AmbientLayer) {
  const spec = layers[layer]
  const recording = context.createBuffer(1, context.sampleRate * 4, context.sampleRate)
  const samples = recording.getChannelData(0)
  let coloredNoise = 0
  for (let i = 0; i < samples.length; i++) {
    coloredNoise = spec.smoothing * coloredNoise + (Math.random() * 2 - 1) * (1 - spec.smoothing)
    const t = i / context.sampleRate
    const tickAge = t % 1 - .2
    const envelope = layer === 'tick' ? tickAge >= 0 && tickAge < .05 ? Math.exp(-140 * tickAge) : 0
      : layer === 'air' ? .82 + .17 * Math.cos(t * Math.PI / 2) : 1
    const loopFade = Math.min(1, i / 300, (samples.length - i - 1) / 300)
    samples[i] = coloredNoise * envelope * loopFade
  }
  const source = context.createBufferSource()
  const filter = context.createBiquadFilter()
  const gain = context.createGain()
  source.buffer = recording
  source.loop = true
  filter.type = 'bandpass'
  filter.frequency.value = spec.frequency
  filter.Q.value = spec.q
  gain.gain.value = 0
  source.connect(filter).connect(gain).connect(output)
  releaseOnEnd(source, filter, gain)
  source.start()
  return { source, gain }
}

function updateAmbience() {
  if (!context || !output) return
  const { ambientMix, weather, audioMuted, voiceState } = useDeskStore.getState()
  const at = context.currentTime
  for (const layer of Object.keys(layers) as AmbientLayer[]) {
    const weatherRain = layer === 'rain' && rainEnabled && weather === 'rain' ? .045 : 0
    const level = audioMuted ? 0 : Math.max(weatherRain, layers[layer].level * ambientMix[layer])
    let track = ambience.get(layer)
    if (!track && level > 0) {
      track = createAmbience(context, output, layer)
      ambience.set(layer, track)
    }
    if (!track) continue
    track.gain.gain.setTargetAtTime(level * (voiceState === 'idle' ? 1 : .27), at, .08)
    if (level === 0) {
      track.source.stop(at + .37)
      ambience.delete(layer)
    }
  }
}

export function setRainAudioEnabled(enabled: boolean) {
  if (rainEnabled === enabled) return
  rainEnabled = enabled
  updateAmbience()
}

function voice() {
  if (!context || !output || useDeskStore.getState().audioMuted || context.state === 'closed') return
  return { ctx: context, bus: output }
}

function releaseOnEnd(source: AudioScheduledSourceNode, ...nodes: AudioNode[]) {
  const release = () => {
    source.onended = null
    source.disconnect()
    for (const node of nodes) node.disconnect()
    releases.delete(release)
  }
  releases.add(release)
  source.onended = release
}

function strike(type: OscillatorType, from: number, to: number, duration: number, level: number, delay = 0) {
  const audio = voice()
  if (!audio) return
  const { ctx, bus } = audio
  const at = ctx.currentTime + delay
  const oscillator = ctx.createOscillator()
  const envelope = ctx.createGain()
  oscillator.type = type
  oscillator.frequency.setValueAtTime(from, at)
  oscillator.frequency.exponentialRampToValueAtTime(to, at + duration)
  envelope.gain.setValueAtTime(0.0001, at)
  envelope.gain.exponentialRampToValueAtTime(level, at + 0.003)
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration)
  oscillator.connect(envelope).connect(bus)
  releaseOnEnd(oscillator, envelope)
  oscillator.start(at)
  oscillator.stop(at + duration + 0.002)
}

function transient(hz: number, duration: number, level: number) {
  const audio = voice()
  if (!audio || !noise) return
  const { ctx, bus } = audio
  const at = ctx.currentTime
  const source = ctx.createBufferSource()
  const filter = ctx.createBiquadFilter()
  const envelope = ctx.createGain()
  source.buffer = noise
  filter.type = 'bandpass'
  filter.frequency.value = hz
  filter.Q.value = 0.9
  envelope.gain.setValueAtTime(level, at)
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration)
  source.connect(filter).connect(envelope).connect(bus)
  releaseOnEnd(source, filter, envelope)
  source.start(at)
  source.stop(at + duration + 0.002)
}

export function playKeyPress() {
  transient(1650, 0.022, 0.24)
  strike('triangle', 195, 86, 0.075, 0.14)
}

export function playKnobDetent() {
  transient(3300, 0.012, 0.125)
  strike('sine', 1620, 1240, 0.018, 0.045)
}

export function playVoiceChime(active: boolean) {
  if (useDeskStore.getState().audioMuted) return
  unlock()
  strike('sine', active ? 784 : 587, active ? 779 : 581, .08, .075)
  if (active) strike('sine', 1047, 1040, .092, .034, .045)
}

export function installAudio(): () => void {
  window.addEventListener('pointerdown', unlock, true)
  window.addEventListener('keydown', unlock, true)
  const unsubscribe = useDeskStore.subscribe((state, previous) => {
    if (state.audioMuted !== previous.audioMuted && context && output) {
      output.gain.setTargetAtTime(state.audioMuted ? 0 : 0.58, context.currentTime, 0.009)
    }
    if (state.ambientMix !== previous.ambientMix || state.weather !== previous.weather ||
        state.audioMuted !== previous.audioMuted || state.voiceState !== previous.voiceState) updateAmbience()
  })

  return () => {
    window.removeEventListener('pointerdown', unlock, true)
    window.removeEventListener('keydown', unlock, true)
    unsubscribe()
    for (const release of releases) release()
    output?.disconnect()
    if (context && context.state !== 'closed') void context.close().catch(() => {})
    ambience.clear()
    context = undefined
    output = undefined
    noise = undefined
  }
}
