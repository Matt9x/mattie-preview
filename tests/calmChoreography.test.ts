import assert from 'node:assert/strict'
import test from 'node:test'
import type { AttentionContract } from '../src/core/attention/attentionContract'
import { initialCalmCameraGlide, reduceCalmCameraGlide, resolveCalmChoreography } from '../src/core/attention/calmChoreography'
import type { AgentSlot } from '../src/core/types'

const contract: AttentionContract = {
  posture: 'deep_work', focusNote: '', autoDeepWorkOnFocus: true,
  cameraGlideOnIntervention: true, updatedAt: 0, postureEnteredAt: 0,
}
const sessions: AgentSlot[] = Array.from({ length: 6 }, (_, index) => ({
  id: 'session-' + index, slotIndex: 0, name: 'Agent ' + index, provider: 'test',
  status: 'CODING', taskLabel: 'Writing', progress: 0.5, lastLog: '',
}))
const ambient = {
  contract, slots: sessions.slice(0, 4), logicalSessions: sessions,
  activeDecisionCard: null, reunionOpen: false, inspectorOpen: false,
  shieldedCount: 14, elapsedMs: 0,
}
const conflict = { intentStatus: 'scope_conflict' } as const

test('choreography moves through Ambient, Intervention and Reunion without exposing a decision behind Reunion', () => {
  const call = { ...ambient, activeDecisionCard: conflict }
  const reunion = { ...call, reunionOpen: true, elapsedMs: 45 * 60_000, reunionReason: 'focus' } as const
  const sequence = [ambient, call, ambient, reunion, call].map(input => {
    const { phase, whisperTone, whisperHeadline, focusDimFactor } = resolveCalmChoreography(input)
    return [phase, whisperTone, whisperHeadline, focusDimFactor]
  })
  assert.deepEqual(sequence, [
    ['ambient', 'calm', "You're free to focus", 0],
    ['intervention', 'intervention', '1 conflict needs your call', 0.15],
    ['ambient', 'calm', "You're free to focus", 0],
    ['reunion', 'reunion', 'Ready for handoff', 0.08],
    ['intervention', 'intervention', '1 conflict needs your call', 0.15],
  ])
  assert.equal(resolveCalmChoreography(ambient).whisperStats, '6 active · 14 shielded')
  assert.equal(resolveCalmChoreography(reunion).elapsedContext, 'While you focused · 45m')
  assert.equal(resolveCalmChoreography(reunion).cameraTarget, 'ambient')
  assert.equal(resolveCalmChoreography({ ...call, decisionCount: 3 }).whisperHeadline, '3 decisions waiting')
})

test('Ambient copy follows posture and the inspector and preference suppress the intervention camera target', () => {
  const away = { ...ambient, contract: { ...contract, posture: 'away' } } as const
  const coPilot = { ...ambient, contract: { ...contract, posture: 'co_pilot' } } as const
  assert.equal(resolveCalmChoreography(away).whisperHeadline, 'Standing by while away')
  assert.equal(resolveCalmChoreography(coPilot).whisperHeadline, 'Agents running quietly')
  assert.equal(resolveCalmChoreography({ ...coPilot, elapsedMs: 7_200_000, reunionOpen: true,
    reunionReason: 'away' }).elapsedContext, 'While you were away · 2h')
  const call = { ...coPilot, activeDecisionCard: conflict }
  assert.equal(resolveCalmChoreography(call).cameraTarget, 'intervention')
  assert.equal(resolveCalmChoreography({ ...call, inspectorOpen: true }).cameraTarget, 'ambient')
  assert.equal(resolveCalmChoreography({ ...call, contract: { ...coPilot.contract,
    cameraGlideOnIntervention: false } }).cameraTarget, 'ambient')
})

test('camera glide yields to the first manual gesture and only resumes on an explicit phase change', () => {
  const phaseChange = { type: 'phase', phase: 'intervention', cameraTarget: 'intervention',
    blocked: false, prefersReducedMotion: false } as const
  const entered = reduceCalmCameraGlide(initialCalmCameraGlide, phaseChange)
  assert.equal(entered.target, 'intervention')
  const manual = reduceCalmCameraGlide(entered, { type: 'orbit-start' })
  assert.equal(manual.target, null)
  assert.equal(reduceCalmCameraGlide(manual, phaseChange).target, null)
  const returned = reduceCalmCameraGlide(manual, { ...phaseChange, phase: 'ambient', cameraTarget: 'ambient' })
  assert.equal(returned.target, 'ambient')
  assert.equal(reduceCalmCameraGlide(returned, { type: 'orbit-start' }).target, null)
  assert.equal(reduceCalmCameraGlide(returned, { ...phaseChange, phase: 'reunion', cameraTarget: 'ambient' }).target, 'ambient')
})

test('reduced motion and an open drawer suppress glides, including changes during a glide', () => {
  const phaseChange = { type: 'phase', phase: 'intervention', cameraTarget: 'intervention',
    blocked: false, prefersReducedMotion: false } as const
  const reduced = reduceCalmCameraGlide(initialCalmCameraGlide, { ...phaseChange, prefersReducedMotion: true })
  assert.equal(reduced.target, null)
  assert.equal(reduceCalmCameraGlide(reduced, phaseChange).target, null)
  assert.equal(reduceCalmCameraGlide(initialCalmCameraGlide, { ...phaseChange, blocked: true }).target, null)
  const entered = reduceCalmCameraGlide(initialCalmCameraGlide, phaseChange)
  assert.equal(reduceCalmCameraGlide(entered, { ...phaseChange, prefersReducedMotion: true }).target, null)
  assert.equal(reduceCalmCameraGlide(entered, { ...phaseChange, blocked: true }).target, null)
  assert.equal(reduceCalmCameraGlide(entered, { ...phaseChange, cameraTarget: 'ambient' }).target, null)
})

test('camera restores the saved ambient pose when a drawer closes after the decision is resolved', () => {
  const intervention = { type: 'phase', phase: 'intervention', cameraTarget: 'intervention',
    blocked: false, prefersReducedMotion: false } as const
  const ambient = { ...intervention, phase: 'ambient', cameraTarget: 'ambient' } as const
  const gliding = reduceCalmCameraGlide(initialCalmCameraGlide, intervention)
  const settled = reduceCalmCameraGlide(gliding, { type: 'finished' })
  const deferred = reduceCalmCameraGlide(settled, { ...ambient, blocked: true })
  assert.equal(deferred.target, null)
  const returning = reduceCalmCameraGlide(deferred, ambient)
  assert.equal(returning.target, 'ambient')
  const interrupted = reduceCalmCameraGlide(returning, { ...ambient, blocked: true })
  assert.equal(interrupted.target, null)
  assert.equal(reduceCalmCameraGlide(interrupted, ambient).target, 'ambient')
})

test('manual movement cancels a pending ambient return without resuming on later updates', () => {
  const intervention = { type: 'phase', phase: 'intervention', cameraTarget: 'intervention',
    blocked: false, prefersReducedMotion: false } as const
  const ambient = { ...intervention, phase: 'ambient', cameraTarget: 'ambient' } as const
  const gliding = reduceCalmCameraGlide(initialCalmCameraGlide, intervention)
  const returning = reduceCalmCameraGlide(gliding, ambient)
  const manual = reduceCalmCameraGlide(returning, { type: 'orbit-start' })
  assert.equal(manual.returnToAmbient, false)
  assert.equal(reduceCalmCameraGlide(manual, { ...ambient, phase: 'reunion' }).target, null)
})

test('a phase change leaves control with an orbit already in progress', () => {
  const intervention = { type: 'phase', phase: 'intervention', cameraTarget: 'intervention',
    blocked: false, prefersReducedMotion: false } as const
  const duringOrbit = { ...intervention, orbiting: true }
  const ambient = { ...intervention, phase: 'ambient', cameraTarget: 'ambient' } as const
  const duringReturn = { ...ambient, orbiting: true }
  const manuallyEntered = reduceCalmCameraGlide(initialCalmCameraGlide, duringOrbit)
  assert.equal(manuallyEntered.target, null)
  assert.equal(reduceCalmCameraGlide(manuallyEntered, intervention).target, null)
  const gliding = reduceCalmCameraGlide(initialCalmCameraGlide, intervention)
  const manuallyReturned = reduceCalmCameraGlide(gliding, duringReturn)
  assert.equal(manuallyReturned.target, null)
  assert.equal(reduceCalmCameraGlide(manuallyReturned, ambient).target, null)
})
