import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateDecisionCard, type DecisionApproval, type IntentScope } from '../src/core/attention/decisionEngine'

const edit: DecisionApproval = {
  id: 'approval-a', command: 'Edit src/ui/Inbox.tsx', summary: 'Tidy Inbox rendering.',
  diff: { path: 'src/ui/Inbox.tsx', lines: ['--- a/src/ui/Inbox.tsx', '+++ b/src/ui/Inbox.tsx', '@@ -1 +1 @@', '-before', '+after'] },
}
const scope: IntentScope = {
  summary: 'Fix duplicate ticket bug in business logic only (no DB schema changes)',
  allowedPaths: ['src/**'], forbiddenPaths: ['**/.env*'],
}
const telemetry = { slotIndex: 2, provider: 'DeepSeek', source: 'bridge', projectLabel: 'Sample Tickets API', timestamp: 100, testsPassed: 18, testsTotal: 18 } as const
const schema: DecisionApproval = {
  ...edit, command: 'Apply migration', diff: undefined, action: 'schema_change',
  paths: ['migrations/004_tickets.sql'], schemaTableCount: 2,
}

test('compresses in-scope approval evidence without conflating unknown timestamps or tests', () => {
  const card = evaluateDecisionCard(edit, scope, telemetry)
  assert.equal(card.intentStatus, 'aligned')
  assert.equal(card.recommendedAction, 'approve')
  assert.equal(card.impact, '1 file · +1 / -1')
  assert.equal(card.evidence, '18/18 tests passing')
  assert.equal(card.rationale, edit.summary)
  assert.equal(card.diffPreview?.path, edit.diff?.path)
  assert.equal(card.timestamp, 100)
  assert.equal(evaluateDecisionCard(edit, scope).evidence, 'No tests run yet')
})

test('flags and explains a migration outside the declared scope with actionable guidance', () => {
  const card = evaluateDecisionCard(schema, scope, telemetry)
  assert.equal(card.intentStatus, 'scope_conflict')
  assert.equal(card.intentReason, 'Touches migrations/004_tickets.sql outside the declared path scope. Database schema changes are disabled.')
  assert.equal(card.recommendedAction, 'adjust')
  assert.equal(card.headline, 'Allow modifying database schema?')
  assert.equal(card.recommendation, 'Keep the existing schema and solve deduplication in the application layer first.')
  assert.equal(card.impact, '2 schema tables')
})

test('normalizes path traversal and checks all named files, including a forbidden nested dotenv file', () => {
  for (const path of ['src/ui/../../outside.ts', 'src/ui/.env.local']) {
    const card = evaluateDecisionCard({ ...edit, paths: ['src/first.ts', path] }, scope)
    assert.equal(card.intentStatus, 'scope_conflict')
  }
  assert.equal(evaluateDecisionCard({ ...edit, paths: ['src\\core\\module.ts'] }, scope).intentStatus, 'aligned')
})

test('flags outbound email, destructive deletes and git push without changing the underlying approval policy', () => {
  for (const command of ['Send an email to the advisor', 'rm -rf ./generated', 'git -C app push origin main', 'Push code']) {
    assert.equal(evaluateDecisionCard({ ...edit, command, diff: undefined }, scope).intentStatus, 'high_risk', command)
  }
  assert.equal(evaluateDecisionCard({ ...edit, diff: undefined, command: 'git push' }, { ...scope, allowGitPush: true }).intentStatus, 'uncertain')
  assert.equal(evaluateDecisionCard({ ...edit, command: 'git push --force' }, { ...scope, allowGitPush: true }).intentStatus, 'high_risk')
  assert.equal(evaluateDecisionCard({ ...edit, diff: undefined, command: 'Send an email' }, { ...scope, allowExternalSend: true }).intentStatus, 'uncertain')
})

test('evaluates a populated scope within the 5 ms hot-path budget', () => {
  const timings: number[] = []
  for (let i = 0; i < 200; i++) evaluateDecisionCard(schema, scope, telemetry)
  for (let i = 0; i < 2000; i++) {
    const start = performance.now()
    evaluateDecisionCard(schema, scope, telemetry)
    timings.push(performance.now() - start)
  }
  timings.sort((a, b) => a - b)
  assert.ok(timings[1990] < 5, `p99.5 evaluation: ${timings[1990]} ms`)
})

test('conflicting diff evidence is retained alongside structured file targets', () => {
  const card = evaluateDecisionCard({
    ...edit, paths: ['src/ui/Inbox.tsx'],
    diff: { path: 'prisma/schema.prisma', lines: ['+model Ticket {'] },
  }, scope)
  assert.equal(card.intentStatus, 'scope_conflict')
  assert.match(card.intentReason, /prisma\/schema\.prisma/)
})

test('missing targets of an explicitly scoped edit require inspection', () => {
  assert.equal(evaluateDecisionCard({ ...edit, command:'Apply Git patch', diff:undefined }, scope).intentStatus, 'uncertain')
  assert.equal(evaluateDecisionCard({ ...edit, command:'Git status', diff:undefined }, scope).intentStatus, 'uncertain')
})

test('raw command evidence stays out of the default rationale when it is the only upstream description', () => {
  const command = 'git push origin branch'
  const card = evaluateDecisionCard({ id:'no-reason', command, summary:command }, scope)
  assert.equal(card.rawCommand, command)
  assert.doesNotMatch(card.rationale, /origin branch/)
})
