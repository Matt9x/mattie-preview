import assert from 'node:assert/strict'
import test from 'node:test'
import { MockDirector } from '../src/core/adapters/mockDirector'
import { useShowcasePresentation } from '../src/core/adapters/showcasePresentation'
import { defaultAttentionContract } from '../src/core/attention/attentionContract'
import { evaluateDecisionCard } from '../src/core/attention/decisionEngine'
import { applyDeskEvent, connectDeskAdapter, cyclePeripheralPosture, emptySlot, getPeripheralState, resetDeskSession, tickDeskFocus, useDeskStore } from '../src/core/deskStore'
import { idleFocus, reduceFocus } from '../src/core/focusState'
import type { AgentSlot, SlotIndex } from '../src/core/types'
import { resolvePeripheralState, selectStageFrameLoop } from '../src/peripheral/peripheralState'
import { drawMiniCat } from '../src/peripheral/miniCatCanvas'

const now = 1_765_000_000_000
const deepWork = { ...defaultAttentionContract(), posture: 'deep_work' as const }
const session = (index: number): AgentSlot => ({
  ...emptySlot(index % 4 as SlotIndex), id: 'agent-' + index, name: 'Agent ' + index, status: 'CODING',
})
const desk = (slots: readonly AgentSlot[], logicalSessions = slots) => ({
  slots, logicalSessions, contract: deepWork, focus: idleFocus(), now, reunionOpen: false,
})

test('a fullscreen workspace suspends the desk independently of visibility and peripheral mode', t => {
  const store = useDeskStore.getState()
  const loop = () => selectStageFrameLoop(useDeskStore.getState().isStageHibernated)
  t.after(() => { store.setStageCovered(false); store.setDocumentHidden(false); store.setPeripheralMode(false) })
  store.setStageCovered(true)
  store.setDocumentHidden(true)
  store.setDocumentHidden(false)
  assert.equal(loop(), 'never')
  store.setPeripheralMode(true)
  store.setStageCovered(false)
  assert.equal(loop(), 'never')
  store.setPeripheralMode(false)
  assert.equal(loop(), 'always')
})

test('hidden and peripheral modes both sleep WebGL while slot assignment and Focus continue', async t => {
  let clock = now
  t.mock.method(Date, 'now', () => clock)
  const store = useDeskStore.getState()
  t.after(async () => {
    store.setDocumentHidden(false)
    store.setPeripheralMode(false)
    await store.stopFocus()
    resetDeskSession()
  })

  assert.equal(selectStageFrameLoop(store.isStageHibernated), 'always')
  store.setDocumentHidden(true)
  store.setPeripheralMode(true)
  store.setDocumentHidden(false)
  assert.equal(selectStageFrameLoop(useDeskStore.getState().isStageHibernated), 'never')

  await store.startFocus({ durationSec: 60 })
  applyDeskEvent({ type: 'slots.snapshot', slots: Array.from({ length: 6 }, (_, index) => session(index)) })
  clock += 12_000
  tickDeskFocus()
  const current = useDeskStore.getState()
  assert.equal(current.logicalSessions.length, 6)
  assert.equal(current.physicalAssignment.filter(Boolean).length, 4)
  assert.equal(current.focus.remainingSec, 48)
  assert.equal(getPeripheralState(current).focusRemainingSec, 48)

  store.setDocumentHidden(true)
  store.setPeripheralMode(false)
  assert.equal(selectStageFrameLoop(useDeskStore.getState().isStageHibernated), 'never')
  store.setDocumentHidden(false)
  assert.equal(selectStageFrameLoop(useDeskStore.getState().isStageHibernated), 'always')
})

test('Ambient and Focus use warm-neutral activity and only actual critical conflicts light the pipes', () => {
  const jobs = Array.from({ length: 6 }, (_, index) => session(index))
  const input = desk(jobs.slice(0, 4), jobs)
  const ambient = resolvePeripheralState(input)
  assert.equal(ambient.headline, 'Deep Work · 6 active')
  assert.equal(ambient.cat, 'THINK')
  assert.equal(ambient.overflow, 2)
  assert.deepEqual(ambient.lights, ['active', 'active', 'active', 'active'])
  const focus = reduceFocus(idleFocus(), { type: 'start', options: { durationSec: 1500 } }, now)
  assert.equal(resolvePeripheralState({ ...input, focus }).cat, 'FOCUS')
  const rest = { ...focus, phase: 'break' as const }
  assert.equal(resolvePeripheralState({ ...input, focus: rest }).cat, 'BREAK')

  const approval = { id: 'approval-1', command: 'Modify prisma/schema.prisma', summary: 'Changed schema',
    paths: ['prisma/schema.prisma'], action: 'schema_change' as const }
  const forbidden = { summary: 'Service code only', forbiddenPaths: ['prisma/schema.prisma'] }
  const waiting: AgentSlot = { ...session(0), name: 'Schema', status: 'NEEDS_APPROVAL', pendingApproval: {
    ...approval, decisionCard: evaluateDecisionCard(approval, forbidden, { projectLabel: 'Schema', timestamp: now }),
  } }
  const conflict = { ...input, slots: [waiting, ...input.slots.slice(1)], logicalSessions: [waiting, ...jobs.slice(1)] }
  const intervention = resolvePeripheralState(conflict)
  assert.equal(intervention.cat, 'HOLD')
  assert.equal(intervention.breakthrough, true)
  assert.equal(intervention.headline, '1 conflict · Schema')
  assert.equal(intervention.lights[0], 'critical')
  const withReunion = resolvePeripheralState({ ...conflict, reunionOpen: true })
  assert.equal(withReunion.breakthrough, true)
  assert.equal(withReunion.lights[0], 'critical')
  assert.equal(resolvePeripheralState({ ...input, reunionOpen: true }).headline, 'Reunion · Ready for handoff')
  assert.equal(resolvePeripheralState({ ...conflict, contract: { ...deepWork, posture: 'away' } }).breakthrough, false)
})

test('cycling in Showcase preview preserves the timeline and restores its posture on expansion', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(now) })
  const director = new MockDirector()
  const release = connectDeskAdapter(director, () => director.runDemo(), () => director.stopDemo())
  t.after(() => {
    useDeskStore.getState().setPeripheralMode(false)
    release()
  })
  const presentation = useShowcasePresentation.getState
  const deskState = useDeskStore.getState
  deskState().runDemo()
  presentation().skip()
  deskState().setPeripheralMode(true)
  assert.equal(getPeripheralState().posture, 'deep_work')
  await cyclePeripheralPosture()
  assert.equal(presentation().act, 'calm')
  assert.equal(deskState().demoRunning, true)
  assert.equal(getPeripheralState().posture, 'co_pilot')
  await cyclePeripheralPosture()
  assert.equal(getPeripheralState().posture, 'away')
  t.mock.timers.tick(1_550)
  t.mock.timers.tick(1_950)
  assert.equal(presentation().act, 'intervention')
  assert.equal(getPeripheralState().breakthrough, false)
  await cyclePeripheralPosture()
  assert.equal(getPeripheralState().posture, 'deep_work')
  assert.equal(getPeripheralState().breakthrough, true)
  await cyclePeripheralPosture()
  deskState().setPeripheralMode(false)
  assert.equal(getPeripheralState().posture, 'deep_work')
  assert.equal(deskState().demoRunning, true)
  deskState().toggleDemo()
  assert.equal(presentation().act, 'idle')
})

test('mini OLED pixels use signal orange only for the HOLD exclamation', () => {
  let fillStyle = ''
  const colors = new Set<string>()
  const context = {
    set fillStyle(value: string) { fillStyle = value },
    fillRect() { colors.add(fillStyle) },
  }
  for (const mode of ['IDLE', 'THINK', 'FOCUS', 'BREAK'] as const) {
    drawMiniCat(context, mode)
    assert.equal(colors.has('#FF4F00'), false)
  }
  drawMiniCat(context, 'HOLD')
  assert.equal(colors.has('#FF4F00'), true)
})
