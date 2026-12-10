import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { MockDirector } from '../src/core/adapters/mockDirector'
import { useShowcasePresentation } from '../src/core/adapters/showcasePresentation'
import { buildReturnBriefing } from '../src/core/attention/returnBriefing'
import { connectDeskAdapter, useDeskStore } from '../src/core/deskStore'

function openShowcase(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-05T00:00:00Z') })
  const director = new MockDirector()
  useDeskStore.setState({ dataSource: 'mock' })
  t.after(connectDeskAdapter(director, () => director.runDemo(), () => director.stopDemo()))
  return { director, tick: (ms: number) => t.mock.timers.tick(ms), desk: useDeskStore.getState,
    presentation: useShowcasePresentation.getState }
}

test('Skip activates the quiet desk immediately and the conflict waits for a real adjustment', async t => {
  const { director, tick, desk, presentation } = openShowcase(t)
  assert.equal(presentation().act, 'idle')
  desk().runDemo()
  assert.equal(desk().demoRunning, true)
  assert.equal(presentation().act, 'noise')
  presentation().skip()
  assert.equal(presentation().act, 'calm')
  assert.equal(presentation().shieldedCount, 12)
  assert.equal(desk().logicalSessions.filter(session => session.status !== 'IDLE' && session.status !== 'COMPLETED').length, 6)
  assert.equal(desk().logicalSessions.filter(session => session.physicalSlotIndex === undefined).length, 2)
  tick(1_550)
  tick(1_949)
  assert.equal(presentation().act, 'calm')
  tick(1)
  assert.equal(presentation().act, 'intervention')
  const tickets = () => desk().logicalSessions.find(session => session.name === 'Sample Tickets API')!
  const approvalId = tickets().pendingApproval!.id
  assert.equal(tickets().pendingApproval?.decisionCard?.intentStatus, 'scope_conflict')
  assert.equal(tickets().pendingApproval?.decisionCard?.contractVersion, 1)
  assert.equal(tickets().pendingApproval?.diff?.path, 'prisma/schema.prisma')
  tick(20_000)
  assert.equal(tickets().pendingApproval?.id, approvalId)
  assert.equal(presentation().act, 'intervention')
  assert.equal(desk().briefingSince, null)

  assert.equal((await director.adjustDecision('wrong-id', 'Keep the schema unchanged.')).status, 'stale')
  assert.equal(presentation().act, 'intervention')
  await desk().adjustApproval(approvalId, 'Keep the schema unchanged.')
  assert.equal(presentation().act, 'passage')
  assert.equal(tickets().pendingApproval, undefined)
  tick(1_100)
  assert.equal(presentation().act, 'reunion')
  assert.equal(presentation().shieldedCount, 18)
  assert.equal(presentation().elapsedMs, 45 * 60_000)
  const briefing = buildReturnBriefing(desk().attentionLedger, desk().logicalSessions, desk().briefingSince!)
  assert.equal(briefing.completedCount, 2)
  assert.equal(briefing.runningCount, 4)
  assert.equal(briefing.decisionCount, 0)
})

test('explicit autoplay waits through the prelude and resolves the same scope conflict', t => {
  const { director, tick, desk, presentation } = openShowcase(t)
  director.runDemo({ autoplay: true })
  tick(4_499)
  assert.equal(presentation().act, 'noise')
  tick(1)
  assert.equal(presentation().act, 'calm')
  tick(1_550)
  tick(1_950)
  assert.equal(presentation().act, 'intervention')
  tick(1_800)
  assert.equal(presentation().act, 'passage')
  assert.equal(desk().logicalSessions.some(slot => slot.pendingApproval), false)
  tick(1_100)
  assert.equal(presentation().act, 'reunion')
})

test('stopping an act clears pending timers and permits a fresh demo', t => {
  const { director, tick, desk, presentation } = openShowcase(t)
  director.runDemo({ autoplay: true })
  tick(4_500)
  tick(1_550)
  tick(1_950)
  assert.equal(presentation().act, 'intervention')
  desk().toggleDemo()
  tick(120_000)
  assert.equal(presentation().act, 'idle')
  assert.equal(desk().demoRunning, false)
  assert.equal(desk().briefingSince, null)
  assert.ok(desk().logicalSessions.every(slot => slot.status === 'IDLE' && !slot.pendingApproval))
  desk().runDemo()
  assert.equal(presentation().act, 'noise')
})

test('each rehearsal starts with the original scope and restores the pre-demo lighting', async t => {
  const { director, tick, desk, presentation } = openShowcase(t)
  desk().setLightingPreset('night')
  desk().runDemo()
  presentation().skip()
  assert.equal(desk().lightingPreset, 'morning')
  const tickets = () => desk().logicalSessions.find(slot => slot.name === 'Sample Tickets API')!
  await desk().amendIntentContract(2, { summary: 'Rehearsal change', allowedPaths: ['prisma/**'], allowSchemaChange: true }, tickets().id)
  assert.equal(tickets().intentContract?.version, 2)
  director.stopDemo()
  assert.equal(desk().lightingPreset, 'night')
  desk().runDemo()
  presentation().skip()
  tick(1_550)
  tick(1_950)
  assert.equal(tickets().pendingApproval?.decisionCard?.contractVersion, 1)
  assert.equal(tickets().pendingApproval?.decisionCard?.intentStatus, 'scope_conflict')
})
