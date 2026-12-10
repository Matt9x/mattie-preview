import assert from 'node:assert/strict'
import test from 'node:test'
import { useDeskStore } from '../src/core/deskStore'
import { VoiceEngine } from '../src/audio/voiceEngine'

test('Showcase voice opens without a mic and previews rain with no bridge request', t => {
  let commands = 0
  const engine = new VoiceEngine()
  t.after(() => engine.dispose())
  engine.configure({
    enabled: true, sandbox: true, sttMode: 'api', ttsMode: 'off',
    transport: {
      async transcribe() { throw new Error('Showcase cannot upload audio') },
      async command() { commands++; throw new Error('Showcase cannot call the bridge') },
      async speak() { throw new Error('Showcase cannot request speech') },
    },
  })
  engine.toggle()
  assert.equal(engine.snapshot().state, 'listening')
  assert.equal(engine.snapshot().micHot, false)
  engine.prompt('rain')
  assert.equal(useDeskStore.getState().weatherOverride, 'rain')
  assert.match(engine.snapshot().caption, /rain/i)
  assert.equal(commands, 0)
  engine.stop()
  assert.equal(useDeskStore.getState().voiceState, 'idle')
})

test('an API voice session takes explicit microphone audio then releases it before transcribing and replying', async t => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!
  let stopped = false
  let microphoneRequests = 0
  const stream = { getTracks: () => [{ stop: () => { stopped = true } }] }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    mediaDevices: { getUserMedia: async () => { microphoneRequests++; return stream } },
  } })
  class Recorder {
    static isTypeSupported = (value: string) => value.startsWith('audio/webm')
    mimeType = 'audio/webm'
    state = 'inactive'
    ondataavailable?: (event: { data: Blob }) => void
    onstop?: () => void
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(['fixture']) })
        this.onstop?.()
      })
    }
  }
  Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: Recorder })
  const engine = new VoiceEngine()
  t.after(() => {
    engine.dispose()
    Reflect.deleteProperty(globalThis, 'MediaRecorder')
    Reflect.deleteProperty(globalThis, 'window')
    Object.defineProperty(globalThis, 'navigator', originalNavigator)
  })
  let delivered = ''
  engine.configure({
    enabled: true, sandbox: false, sttMode: 'api', ttsMode: 'off',
    transport: {
      async transcribe(audio) {
        assert.equal(stopped, true)
        assert.equal(audio.type, 'audio/webm')
        assert.equal(await audio.text(), 'fixture')
        return { text: 'What is due?', engine: 'fixture' }
      },
      async command(transcript) {
        delivered = transcript
        return { replyText: 'The notes are due.', spokenSummary: 'Notes are due.', messageId: 'note', requiresApproval: false }
      },
      async speak() { throw new Error('Speech is disabled') },
    },
  })
  assert.equal(microphoneRequests, 0)
  engine.toggle()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(microphoneRequests, 1)
  assert.equal(useDeskStore.getState().voiceMicHot, true)
  engine.finish()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(useDeskStore.getState().voiceMicHot, false)
  assert.equal(delivered, 'What is due?')
  assert.equal(engine.snapshot().caption, 'Notes are due.')
  assert.equal(engine.snapshot().reply?.messageId, 'note')
})
