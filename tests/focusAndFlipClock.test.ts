import assert from 'node:assert/strict'
import test from 'node:test'
import { emptySlot, tickDeskFocus, useDeskStore } from '../src/core/deskStore'
import { formatFocusCountdown, idleFocus, reduceFocus } from '../src/core/focusState'
import { resolveDeckRounds } from '../src/scene/props/focusReadouts'

const now = Date.parse('2026-12-04T08:30:00Z')

test('FlipClock formats the active countdown as minutes and seconds', () => {
  assert.equal(formatFocusCountdown(25 * 60), '25:00')
  assert.equal(formatFocusCountdown(24 * 60 + 59), '24:59')
  assert.equal(formatFocusCountdown(9), '00:09')
  assert.equal(formatFocusCountdown(0), '00:00')
})

test('TactileDeck shows four Pomodoro pipes with agent work and holds taking priority', () => {
  const slots = [emptySlot(0), emptySlot(1), emptySlot(2), emptySlot(3)]
  const active = reduceFocus(idleFocus(), { type: 'start', options: { durationSec: 25 * 60 } }, now)
  assert.deepEqual(resolveDeckRounds(active, slots), ['current', 'dim', 'dim', 'dim'])
  const resting = reduceFocus(active, { type: 'tick' }, now + 25 * 60_000)
  assert.deepEqual(resolveDeckRounds(resting, slots), ['complete', 'dim', 'dim', 'dim'])
  const next = reduceFocus(resting, { type: 'tick' }, now + 30 * 60_000)
  assert.deepEqual(resolveDeckRounds(next, slots), ['complete', 'current', 'dim', 'dim'])
  slots[2].status = 'TOOL_EXEC'
  assert.equal(resolveDeckRounds(next, slots), null)
  slots[2].status = 'NEEDS_APPROVAL'
  assert.equal(resolveDeckRounds(next, slots), null)
  slots[2].status = 'COMPLETED'
  assert.deepEqual(resolveDeckRounds(next, slots), ['complete', 'current', 'dim', 'dim'])
  assert.equal(resolveDeckRounds(idleFocus(), slots), null)
})

test('Showcase focus runs locally, keeps time when paused and enters a break after resuming', async () => {
  const previous = useDeskStore.getState()
  const realNow = Date.now
  let time = now
  Date.now = () => time
  try {
    useDeskStore.setState({ dataSource: 'mock', focus: idleFocus() })
    await useDeskStore.getState().startFocus({ durationSec: 25 * 60, linkedBlockId: 'lab-block', label: 'Lab' })
    assert.equal(useDeskStore.getState().focus.remainingSec, 1500)
    time += 1000
    tickDeskFocus()
    assert.equal(useDeskStore.getState().focus.remainingSec, 1499)
    await useDeskStore.getState().pauseFocus()
    time += 300_000
    tickDeskFocus()
    assert.equal(useDeskStore.getState().focus.phase, 'paused')
    assert.equal(useDeskStore.getState().focus.remainingSec, 1499)
    await useDeskStore.getState().resumeFocus()
    time += 1_499_000
    tickDeskFocus()
    assert.equal(useDeskStore.getState().focus.phase, 'break')
    assert.equal(useDeskStore.getState().focus.completedRounds, 1)
    assert.equal(useDeskStore.getState().focus.linkedBlockId, 'lab-block')
    time += (3 * 25 + 3 * 5) * 60_000
    tickDeskFocus()
    assert.equal(useDeskStore.getState().focus.phase, 'idle')
    assert.equal(useDeskStore.getState().focus.completedRounds, 4)
  } finally {
    Date.now = realNow
    useDeskStore.setState(previous, true)
  }
})
