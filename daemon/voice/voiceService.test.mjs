import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import { startBridge } from '../../bridge/mattie-bridge.mjs'
import { isQuietHours } from './voiceService.mjs'

test('quiet hours wrap midnight, end at 07:30, and honor explicit settings over profile hints', () => {
  const quiet = { enabled: true, start: '23:00', end: '07:30' }
  const at = (hour, minute) => new Date(2026, 0, 1, hour, minute)
  assert.equal(isQuietHours(at(22, 59), quiet), false)
  assert.equal(isQuietHours(at(23, 0), quiet), true)
  assert.equal(isQuietHours(at(0, 0), quiet), true)
  assert.equal(isQuietHours(at(7, 29), quiet), true)
  assert.equal(isQuietHours(at(7, 30), quiet), false)
  assert.equal(isQuietHours(at(23, 30), { ...quiet, enabled: false }, 'quietHours: 22:00–08:00'), false)
  assert.equal(isQuietHours(at(22, 30), undefined, 'Quiet hours: 22:00–08:00'), true)
  assert.equal(isQuietHours(at(23, 15), undefined, '## Timezone and quiet hours\n- 22:00 to 07:00'), true)
})

async function setup(t, hour = 12, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mattie-voice-'))
  const time = new Date(2026, 0, 1, hour, 0).getTime()
  const bridge = await startBridge({ port: 0, dataDir: dir, autopilotOptions: { now: () => time },
    voiceOptions: { testMode: true, ...options.voiceOptions }, ...options.bridgeOptions })
  const base = 'http://127.0.0.1:' + bridge.port
  t.after(async () => { await bridge.close(); await rm(dir, { recursive: true, force: true }) })
  const request = (url, method = 'GET', body, init = {}) => fetch(base + url, { method,
    headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), ...init })
  const openDesk = async () => {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws')
    const frames = on(socket, 'message')
    await once(socket, 'open')
    t.after(() => socket.terminate())
    const next = async predicate => {
      for (;;) {
        const { value, done } = await frames.next()
        if (done) throw new Error('Voice socket closed before the expected frame.')
        const frame = JSON.parse(value[0])
        if (predicate(frame)) return frame
      }
    }
    socket.send(JSON.stringify({ type: 'workbench.subscribe', countsOnly: true }))
    await next(frame => frame.type === 'workbench')
    return { socket, next }
  }
  return { bridge, request, openDesk, time }
}

test('mock transcripts get a concise persisted Mattie Lead answer during quiet hours', { timeout: 10000 }, async t => {
  const { request, time } = await setup(t, 1)
  const dueAt = new Date(time + 8 * 3600000).toISOString()
  const intake = await request('/api/ingest?sync=1', 'POST', { source: 'manual', title: 'Color systems lab', rawDueText: dueAt })
  assert.equal(intake.status, 200)
  const stt = await request('/api/voice/transcribe', 'POST', { mockTranscript: 'What is due in the next 24 hours?' })
  assert.equal(stt.status, 200)
  const { text, engine } = await stt.json()
  assert.equal(engine, 'mock')
  const response = await request('/api/voice/command', 'POST', { transcript: text })
  assert.equal(response.status, 200)
  const { replyText, spokenSummary, messageId, roomId, requiresApproval } = await response.json()
  assert.match(replyText, /Color systems lab/)
  assert.match(spokenSummary, /Color systems lab/)
  assert.ok(spokenSummary.length <= 280)
  assert.equal(requiresApproval, false)
  const { messages } = await (await request('/api/comms/rooms/' + roomId + '/messages')).json()
  assert.ok(messages.some(message => message.id === messageId && message.senderId === 'lead' && message.content === replyText))
})

test('spoken email, file and push requests enter the Local Bridge Orange Key gate', { timeout: 10000 }, async t => {
  const { request, openDesk } = await setup(t)
  const { socket, next } = await openDesk()
  for (const transcript of ['Send an email to the course tutor.', 'Delete the old files.', 'Overwrite src/index.ts.', 'Push this code to GitHub.']) {
    const response = await request('/api/voice/command', 'POST', { transcript })
    assert.equal(response.status, 200)
    const reply = await response.json()
    assert.equal(reply.requiresApproval, true)
    assert.equal(reply.tier, 'TIER_1_ORANGE_KEY_GATE')
    const { slot } = await next(frame => frame.type === 'slot' && frame.slot.status === 'NEEDS_APPROVAL')
    assert.ok(slot.pendingApproval.id)
    assert.equal(slot.pendingApproval.deskOnly, true)
    const { messages } = await (await request('/api/comms/rooms/' + reply.roomId + '/messages')).json()
    assert.ok(messages.find(message => message.id === reply.messageId).cards.some(card => card.id === slot.pendingApproval.id && card.status === 'pending'))
    socket.send(JSON.stringify({ type: 'abort', slotId: slot.id, approvalId: slot.pendingApproval.id }))
    await next(frame => frame.type === 'slot' && frame.slot.id === slot.id && frame.slot.status === 'IDLE')
  }
})

test('a voice gate queues behind occupied slots and rejects Comms-only approval frames', { timeout: 10000 }, async t => {
  const { request, openDesk } = await setup(t)
  const { socket, next } = await openDesk()
  for (let slotIndex = 0; slotIndex < 4; slotIndex++) {
    assert.equal((await request('/api/event', 'POST', { id: 'task-' + slotIndex, slotIndex, status: 'CODING' })).status, 200)
  }
  const response = await request('/api/voice/command', 'POST', { transcript: 'Email Alice the notes.' })
  assert.equal(response.status, 200)
  const reply = await response.json()
  assert.equal(reply.requiresApproval, true)
  assert.equal((await (await request('/health')).json()).queuedCount, 1)
  assert.equal((await request('/api/event', 'POST', { id: 'task-0', slotIndex: 0, status: 'COMPLETED' })).status, 200)
  const { slot } = await next(frame => frame.type === 'slot' && frame.slot.status === 'NEEDS_APPROVAL')
  const approvalId = slot.pendingApproval.id
  socket.send(JSON.stringify({ type: 'approve', approvalId }))
  assert.match((await next(frame => frame.type === 'error')).message, /Orange Key/)
  socket.send(JSON.stringify({ type: 'comms.subscribe' }))
  await next(frame => frame.type === 'comms_summary')
  socket.send(JSON.stringify({ type: 'approve', approvalId, slotId: slot.id }))
  await next(frame => frame.type === 'slot' && frame.slot.id === slot.id && frame.slot.status === 'COMPLETED')
  const { message } = await next(frame => frame.type === 'comms_message' && frame.message.id === reply.messageId)
  assert.equal(message.cards[0].status, 'approved')
  assert.match(message.content, /Continue in Comms/)
})

test('quiet hours suppress proactive DDL audio while leaving its desk alert active', { timeout: 10000 }, async t => {
  const { request, bridge, openDesk, time } = await setup(t, 1)
  const { socket, next } = await openDesk()
  const settings = await request('/api/settings', 'PATCH', { voice: { announceDdl: true } })
  assert.equal(settings.status, 200)
  const intake = await request('/api/ingest?sync=1', 'POST', {
    source: 'manual', title: 'Night lab', rawDueText: new Date(time + 2 * 3600000).toISOString(),
  })
  assert.equal(intake.status, 200)
  const seen = []
  socket.on('message', raw => seen.push(JSON.parse(raw).type))
  await bridge.tickDdl()
  await next(frame => frame.type === 'jarvis_alert')
  socket.send(JSON.stringify({ type: 'ping' }))
  await next(frame => frame.type === 'pong')
  assert.equal(seen.includes('jarvis_voice_cue'), false)
})

test('a daytime urgent deadline emits a compact proactive voice cue and countdown', { timeout: 10000 }, async t => {
  const { request, bridge, openDesk, time } = await setup(t)
  const { next } = await openDesk()
  assert.equal((await request('/api/settings', 'PATCH', { voice: { announceDdl: true, hotkey: 'alt+shift+keyv' } })).status, 200)
  const settings = await (await request('/api/settings')).json()
  assert.equal(settings.voice.hotkey, 'Alt+Shift+V')
  assert.equal((await request('/api/settings', 'PATCH', { voice: { hotkey: 'V' } })).status, 400)
  const dueAt = new Date(time + 2 * 3600000).toISOString()
  assert.equal((await request('/api/ingest?sync=1', 'POST', { source: 'manual', title: 'Folio review', rawDueText: dueAt })).status, 200)
  const counted = await next(frame => frame.type === 'workbench' && frame.nextDeadline?.dueAt === dueAt)
  assert.deepEqual(counted.nextDeadline, { label: 'Folio review', dueAt })
  assert.equal(counted.patrolActive, false)
  await bridge.tickDdl()
  const cue = await next(frame => frame.type === 'jarvis_voice_cue' && frame.urgent)
  assert.deepEqual(cue, { type: 'jarvis_voice_cue', category: 'ddl', text: 'Folio review is due within three hours.', urgent: true })
})

test('voice routes proxy bounded audio with vault fallback and leave local Whisper unauthenticated', { timeout: 10000 }, async t => {
  const calls = []
  const requestAudio = new Uint8Array([1, 2, 3])
  const replyAudio = new Uint8Array([9, 8, 7])
  const fetchImpl = async (url, options) => {
    calls.push({ url, ...options })
    return url.endsWith('/speech') ? new Response(replyAudio, { headers: { 'content-type': 'audio/mpeg' } })
      : Response.json({ text: 'A voice question' })
  }
  const { request } = await setup(t, 12, { voiceOptions: { fetchImpl } })
  const plannerKey = 'fixture-planner-voice-6026'
  const ttsKey = 'fixture-tts-voice-1234'
  assert.equal((await request('/api/secrets/plannerApiKey', 'PUT', { value: plannerKey })).status, 200)
  assert.equal((await request('/api/secrets/voiceTtsApiKey', 'PUT', { value: ttsKey })).status, 200)
  assert.equal((await request('/api/settings', 'PATCH', { voice: { sttMode: 'api', sttBaseUrl: 'https://voice.example/v1',
    ttsMode: 'api', ttsBaseUrl: 'https://voice.example', ttsVoice: 'alloy' } })).status, 200)
  const transcribe = () => request('/api/voice/transcribe', 'POST', undefined, { headers: { 'Content-Type': 'audio/webm;codecs=opus' }, body: requestAudio })
  assert.deepEqual(await (await transcribe()).json(), { text: 'A voice question', engine: 'api' })
  assert.equal(calls[0].url, 'https://voice.example/v1/audio/transcriptions')
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + plannerKey)
  assert.equal(calls[0].redirect, 'error')
  assert.deepEqual(new Uint8Array(await calls[0].body.get('file').arrayBuffer()), requestAudio)
  const speech = await request('/api/voice/speak', 'POST', { text: 'Two active slots.' })
  assert.equal(speech.headers.get('content-type'), 'audio/mpeg')
  assert.deepEqual(new Uint8Array(await speech.arrayBuffer()), replyAudio)
  assert.equal(calls[1].headers.Authorization, 'Bearer ' + ttsKey)
  assert.equal(JSON.parse(calls[1].body).input, 'Two active slots.')
  assert.equal((await request('/api/settings', 'PATCH', { voice: { sttMode: 'local-whisper' } })).status, 400)
  assert.equal((await request('/api/settings', 'PATCH', { voice: { sttMode: 'local-whisper', sttBaseUrl: 'http://127.0.0.1:9000' } })).status, 200)
  assert.deepEqual(await (await transcribe()).json(), { text: 'A voice question', engine: 'local-whisper' })
  assert.equal(calls[2].url, 'http://127.0.0.1:9000/v1/audio/transcriptions')
  assert.equal(calls[2].headers.Authorization, undefined)
  assert.equal((await request('/api/settings', 'PATCH', { voice: { ttsMode: 'off' } })).status, 200)
  assert.equal((await request('/api/voice/speak', 'POST', { text: 'Do not speak.' })).status, 503)
  assert.equal(calls.length, 3)
})

test('weather API honors manual session override, settings and deterministic provider results', { timeout: 10000 }, async t => {
  let fetched = 0
  const { request } = await setup(t, 12, { bridgeOptions: { environmentOptions: { fetchImpl: async url => {
    fetched++
    assert.equal(url.hostname, 'api.open-meteo.com')
    assert.equal(url.searchParams.get('latitude'), '57.1497')
    return Response.json({ current: { temperature_2m: 4, cloud_cover: 90, precipitation: 1.2, weather_code: 80, is_day: 1 } })
  } } } })
  const settings = await request('/api/settings', 'PATCH', { environment: { mode: 'overcast', latitude: 57.1497,
    longitude: -2.0943, locationLabel: 'Aberdeen', rainAudio: true } })
  assert.equal(settings.status, 200)
  assert.equal((await settings.json()).environment.rainAudio, true)
  assert.equal((await (await request('/api/environment/live')).json()).weather, 'overcast')
  assert.equal((await (await request('/api/environment/override', 'POST', { weather: 'rain' })).json()).weather, 'rain')
  assert.equal((await (await request('/api/environment/override', 'POST', { weather: null })).json()).weather, 'overcast')
  assert.equal(fetched, 0)
  await request('/api/settings', 'PATCH', { environment: { mode: 'auto' } })
  const live = await (await request('/api/environment/live')).json()
  assert.equal(live.locationLabel, 'Aberdeen')
  assert.equal(live.weather, 'rain')
  assert.equal(live.source, 'live')
  assert.equal(live.cloudCover, 90)
  assert.equal(fetched, 1)
})

test('local voice/weather routes reject remote origins and production mock transcripts', { timeout: 10000 }, async t => {
  const { request } = await setup(t, 12, { voiceOptions: { testMode: false }, bridgeOptions: { origins: 'https://showcase.example' } })
  for (const [url, method] of [['/api/voice/command', 'POST'], ['/api/environment/live', 'GET']]) {
    const response = await request(url, method, undefined, { headers: { Origin: 'https://showcase.example' } })
    assert.equal(response.status, 403)
  }
  const mock = await request('/api/voice/transcribe', 'POST', { mockTranscript: 'Test' })
  assert.equal(mock.status, 415)
})
