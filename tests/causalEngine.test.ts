import assert from 'node:assert/strict'
import test from 'node:test'
import { amendLocalContract } from '../src/core/attention/intentContract'
import { rescopeExecutionStep, sweepCausalConsistency, type ContextSnapshot, type ExecutionStep } from '../src/core/governance/causalEngine'

const workspaceKey = 'test-workspace'
const owner = 'bridge:session-a'
const v1 = amendLocalContract(owner, undefined, { summary: 'Maintain the API', allowedPaths: ['src/**', 'prisma/**'], allowSchemaChange: true }, 10)
const v2 = amendLocalContract(owner, v1, { forbiddenPaths: ['prisma/schema.prisma'] }, 20)

function step(overrides: Partial<ExecutionStep> = {}): ExecutionStep {
  return {
    stepId: 'step-a', sessionKey: owner, workspaceKey, summary: 'Implement the API', contractId: v1.id,
    contractVersion: 1, contextVersion: 1, touchedPaths: ['src/api/route.ts'], preconditionPaths: ['src/api/types.ts'],
    createdAt: 15, status: 'valid', ...overrides,
  }
}

function context(contextVersion: number, fileFingerprints: ContextSnapshot['fileFingerprints'], updatedBySession?: string): ContextSnapshot {
  return { workspaceKey, contextVersion, fileFingerprints, updatedBySession, updatedAt: contextVersion * 10 }
}

test('an amended intent invalidates a delivered step while leaving unaffected steps unchanged', () => {
  const schema = step({ touchedPaths: ['prisma/schema.prisma'] })
  const routine = step({ stepId: 'step-b' })
  const [invalidated, unchanged] = sweepCausalConsistency([schema, routine], v2)
  assert.equal(schema.status, 'valid')
  assert.equal(unchanged, routine)
  assert.equal(invalidated.status, 'intent_invalidated')
  assert.equal(invalidated.invalidatedByContractVersion, 2)
  assert.equal(invalidated.causalReason, 'Completed under v1, now violates v2 forbidden path: prisma/schema.prisma')
})

test('record-time checking flags a completed step already violating its claimed current contract', () => {
  const reported = step({ contractVersion: 2, touchedPaths: ['prisma/schema.prisma'] })
  assert.equal(sweepCausalConsistency([reported], v2)[0], reported)
  const [invalidated] = sweepCausalConsistency([reported], v2, undefined, undefined, { validateCurrentIntent: true })
  assert.equal(invalidated.status, 'intent_invalidated')
  assert.equal(invalidated.invalidatedByContractVersion, 2)
  assert.equal(invalidated.causalReason, 'Delivered outside Contract v2: forbidden path: prisma/schema.prisma')
  const rescoped = rescopeExecutionStep(invalidated, v2, undefined, 'Intentional exception reviewed', 30)!
  assert.equal(sweepCausalConsistency([rescoped], v2, undefined, undefined, { validateCurrentIntent: true })[0], rescoped)
})

test('contract rules re-evaluate recorded operation metadata and match the original session', () => {
  const earlier = amendLocalContract(owner, undefined, {
    summary: 'Coordinate external delivery', allowExternalSend: true, allowGitPush: true, allowSchemaChange: true,
  }, 1)
  const later = amendLocalContract(owner, earlier, { allowExternalSend: false, allowGitPush: false, allowSchemaChange: false }, 2)
  const email = step({ operation: 'email_send', touchedPaths: [], preconditionPaths: [] })
  const push = step({ stepId: 'step-push', operation: 'git_push' })
  const schema = step({ stepId: 'step-schema', operation: 'schema_change' })
  const other = step({ stepId: 'step-other', sessionKey: 'bridge:session-b', contractId: '', contractVersion: 0, operation: 'email_send' })
  const results = sweepCausalConsistency([email, push, schema, other], later)
  assert.deepEqual(results.map(result => result.status), ['intent_invalidated', 'intent_invalidated', 'intent_invalidated', 'valid'])
  assert.match(results[0].causalReason!, /external sends/)
  assert.match(results[1].causalReason!, /Git pushes/)
  assert.match(results[2].causalReason!, /schema changes/)
})

test('a cross-session context mutation invalidates assumptions, even after a newer own edit', () => {
  const original = context(1, { 'src/api/types.ts': 'c1', 'src/api/route.ts': 'r1' }, owner)
  const peer = context(2, { ...original.fileFingerprints, 'src/api/types.ts': 'c2' }, 'bridge:session-b')
  const self = context(3, { ...peer.fileFingerprints, 'src/api/types.ts': 'c1' }, owner)
  const untouched = step({ stepId: 'independent', preconditionPaths: [] })
  const [stale, intact] = sweepCausalConsistency([step(), untouched], v1, self, [original, peer])
  assert.equal(stale.status, 'context_stale')
  assert.equal(stale.invalidatedByContextVersion, 2)
  assert.match(stale.causalReason!, /Shared assumption src\/api\/types.ts changed by another session/)
  assert.equal(intact, untouched)
  assert.equal(sweepCausalConsistency([step()], v1, self, original)[0].status, 'valid')
})

test('a context change on touched work counts; innocent new paths and other workspaces do not', () => {
  const original = context(1, { 'src/api/route.ts': 'old' })
  const updated = context(2, { 'src/api/route.ts': 'new', 'src/other.ts': 'added' })
  const [stale, unaffected] = sweepCausalConsistency([step(), step({ workspaceKey: 'elsewhere' })], undefined, updated, original)
  assert.equal(stale.status, 'context_stale')
  assert.match(stale.causalReason!, /Touched file src\/api\/route.ts changed externally/)
  assert.equal(unaffected.status, 'valid')
})

test('re-scope preserves recorded provenance and only reconciles its accepted evidence', () => {
  const original = context(1, { 'prisma/schema.prisma': 'initial', 'src/api/types.ts': 'c1' })
  const bad = sweepCausalConsistency([step({ touchedPaths: ['prisma/schema.prisma'] })], v2, original)[0]
  const exemplar = rescopeExecutionStep(bad, v2, original, 'Reviewed and accepted prior schema changes', 25)!
  assert.equal(exemplar.status, 'rescoped')
  assert.equal(exemplar.contractVersion, 1)
  assert.equal(exemplar.rescopedForContractVersion, 2)
  assert.equal(exemplar.rescopedForContextVersion, 1)
  assert.equal(sweepCausalConsistency([exemplar], v2, original)[0], exemplar)
  assert.equal(rescopeExecutionStep(exemplar, v2, original, 'Repeated resolution', 30), undefined)
  const newer = context(2, { ...original.fileFingerprints, 'src/api/types.ts': 'c2' })
  const stale = sweepCausalConsistency([exemplar], v2, newer, original)[0]
  assert.equal(stale.status, 'context_stale')
  assert.equal(stale.invalidatedByContextVersion, 2)
  assert.equal(sweepCausalConsistency([stale], v2, newer, original)[0], stale)
  const v3 = amendLocalContract(owner, v2, { summary: 'Revisit constraints for this task' }, 30)
  const invalidatedAgain = sweepCausalConsistency([stale], v3, newer, original)[0]
  assert.equal(invalidatedAgain.status, 'intent_invalidated')
  assert.equal(invalidatedAgain.invalidatedByContractVersion, 3)
  const rolledBack = { ...bad, status: 'rolled_back' as const }
  assert.equal(sweepCausalConsistency([rolledBack], v2, newer, original)[0], rolledBack)
})

test('100-step intent and context sweep stays below 5 ms p99 after warmup', () => {
  const original = context(1, { 'src/api/types.ts': 'c1' })
  const changed = context(2, { 'src/api/types.ts': 'c2' })
  const steps = Array.from({ length: 100 }, (_, i) => step({ stepId: 'benchmark-' + i,
    touchedPaths: i % 2 ? ['prisma/schema.prisma'] : ['src/api/route.ts'], preconditionPaths: ['src/api/types.ts'] }))
  for (let i = 0; i < 30; i++) sweepCausalConsistency(steps, v2, changed, original)
  const samples = Array.from({ length: 100 }, () => {
    const start = performance.now()
    const results = sweepCausalConsistency(steps, v2, changed, original)
    const elapsed = performance.now() - start
    assert.equal(results.length, 100)
    return elapsed
  }).sort((a, b) => a - b)
  assert.ok(samples[98] < 5, '100-step sweep p99: ' + samples[98] + ' ms')
})
