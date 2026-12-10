import assert from 'node:assert/strict'
import test from 'node:test'
import { emptySlot, resolveOledMode, type VoiceState } from '../src/core/deskStore'
import { idleFocus, reduceFocus } from '../src/core/focusState'
import { createPixelCatDisplay } from '../src/scene/oled/pixelCatCanvas'

const now = Date.parse('2026-03-20T04:30:00Z')
const desk = () => ({
  slots: [emptySlot(0), emptySlot(1), emptySlot(2), emptySlot(3)],
  activeSlotIndex: 0 as const,
  voiceState: 'idle' as VoiceState,
  oledDeadline: null as { dueAt: number; label: string } | null,
  oledUrgentAlert: null as { dueAt?: number; label: string } | null,
  oledPatrolActive: false,
  oledNow: now,
  focus: idleFocus(),
})

test('OLED gives approvals, voice, active work, deadlines and patrol strict display priority', () => {
  const state = desk()
  state.slots[0].status = 'NEEDS_APPROVAL'
  state.slots[1].status = 'CODING'
  state.voiceState = 'listening'
  state.oledDeadline = { dueAt: now + 120_000, label: 'Report' }
  state.oledPatrolActive = true
  state.focus = reduceFocus(idleFocus(), { type: 'start', options: { durationSec: 25 * 60 } }, now)
  assert.equal(resolveOledMode(state), 'HOLD')
  state.slots[0].status = 'IDLE'
  assert.equal(resolveOledMode(state), 'VOICE')
  state.voiceState = 'speaking'
  assert.equal(resolveOledMode(state), 'VOICE')
  state.voiceState = 'thinking'
  assert.equal(resolveOledMode(state), 'VOICE')
  state.voiceState = 'idle'
  assert.equal(resolveOledMode(state), 'CODING')
  state.slots[0].status = 'TOOL_EXEC'
  assert.equal(resolveOledMode(state), 'TOOL_EXEC')
  state.slots[0].status = 'THINKING'
  assert.equal(resolveOledMode(state), 'THINKING')
  state.slots[0].status = 'IDLE'
  state.slots[1].status = 'COMPLETED'
  assert.equal(resolveOledMode(state), 'FOCUS')
  state.focus = reduceFocus(state.focus, { type: 'tick' }, now + 25 * 60_000)
  assert.equal(resolveOledMode(state), 'BREAK')
  state.focus = reduceFocus(state.focus, { type: 'pause' }, now + 25 * 60_000)
  assert.equal(resolveOledMode(state), 'BREAK')
  state.focus = idleFocus()
  assert.equal(resolveOledMode(state), 'DDL_COUNTDOWN')
  state.oledDeadline = null
  assert.equal(resolveOledMode(state), 'PATROL')
  state.oledPatrolActive = false
  assert.equal(resolveOledMode(state), 'IDLE')
})

test('OLED accepts urgent approvals and alerts and includes the exact three-hour deadline', () => {
  const state = desk()
  state.slots[2].status = 'NEEDS_APPROVAL'
  state.voiceState = 'listening'
  assert.equal(resolveOledMode(state), 'HOLD')
  state.slots[2].status = 'IDLE'
  state.voiceState = 'idle'
  state.oledDeadline = { dueAt: now + 3 * 60 * 60_000 + 1, label: 'Report' }
  assert.equal(resolveOledMode(state), 'IDLE')
  assert.equal(resolveOledMode(state, now + 1), 'DDL_COUNTDOWN')
  state.oledDeadline = { dueAt: now - 1, label: 'Past' }
  assert.equal(resolveOledMode(state), 'IDLE')
  state.oledUrgentAlert = { label: 'Urgent' }
  assert.equal(resolveOledMode(state), 'DDL_COUNTDOWN')
})

test('OLED replaces generic sessions with round or break information', t => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const pixels = new Map<string, string>()
  const textCalls: [string, number, number, number][] = []
  const context = {
    fillStyle: '',
    fillRect(left: number, top: number, width: number, height: number) {
      for (let y = top; y < top + height; y++) {
        for (let x = left; x < left + width; x++) pixels.set(x + ':' + y, this.fillStyle)
      }
    },
    fillText(text: string, x: number, y: number, maxWidth: number) {
      textCalls.push([text, x, y, maxWidth])
    },
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElement: () => ({ getContext: () => context }),
  } })
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const oled = createPixelCatDisplay()
  t.after(oled.dispose)
  const focus = reduceFocus(idleFocus(), { type: 'start', options: { durationSec: 25 * 60 } }, now)
  const draw = (mode: 'FOCUS' | 'BREAK', state: typeof focus, frame = 0) =>
    oled.draw({ mode, now, focus: state, voiceState: 'idle', micHot: false, level: 0, bands: [], deadline: null }, frame, 0)
  for (const frame of [0, 5]) {
    assert.equal(draw('FOCUS', focus, frame), 'ROUND 1/4')
    for (let y = 17; y <= 21; y++) {
      for (const x of [27, 28, 62, 63]) assert.equal(pixels.get(x + ':' + y), '#0B0C0E', `Focus gutter at ${x},${y}`)
    }
  }
  const slash = Array.from({ length: 5 }, (_, y) => Array.from({ length: 3 }, (_, x) =>
    Number(pixels.get((55 + x) + ':' + (17 + y)) === '#C5BFB2')).join(''))
  assert.deepEqual(slash, ['001', '001', '010', '100', '100'])
  assert.equal(draw('FOCUS', { ...focus, label: ' fOcUs ', completedRounds: 1 }), 'ROUND 2/4')
  assert.equal(draw('FOCUS', { ...focus, label: '', targetRounds: 0 }), 'DEEP WORK')
  assert.equal(draw('FOCUS', { ...focus, label: '课程复习' }), '课程复习')
  assert.equal(draw('FOCUS', { ...focus, label: '课程复习时间' }), '课程复…')
  assert.deepEqual(textCalls.at(-1), ['课程复…', 35, 16, 26])
  assert.equal(draw('FOCUS', { ...focus, label: 'Statistics revision' }), 'STATIS.')
  assert.equal(pixels.get('60:21'), '#C5BFB2')
  assert.equal(pixels.get('63:21'), '#0B0C0E')
  const resting = reduceFocus(focus, { type: 'tick' }, now + 25 * 60_000)
  assert.equal(draw('BREAK', { ...resting, label: ' Break ' }), 'SHORT BREAK')
  assert.equal(draw('BREAK', resting), 'SHORT BREAK')
})
