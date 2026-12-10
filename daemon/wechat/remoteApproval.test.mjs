import test from 'node:test'
import assert from 'node:assert/strict'
import { createRemoteApprovals, formatRemoteApproval } from './remoteApproval.mjs'

test('a remote code resolves only its original owner and pending gate, once', () => {
  const gates = createRemoteApprovals({ now: () => 1000 })
  const decisions = []
  const first = gates.issue({ approvalId: 'id-1', boundUserId: 'owner',
    isPending: () => true, resolve: decision => { decisions.push(decision); return true } })
  const second = gates.issue({ approvalId: 'id-2', boundUserId: 'owner',
    isPending: () => true, resolve: decision => { decisions.push('2:' + decision); return true } })
  assert.match(first.code, /^[A-HJ-NP-Z2-9]{4}$/)
  assert.notEqual(first.code, second.code)
  assert.equal(gates.handle('approve ' + first.code, 'other').reply, null)
  assert.equal(gates.activeCount(), 2)
  assert.equal(gates.handle(' approve ' + first.code.toLowerCase() + ' ', 'owner').decision, 'approve')
  assert.match(gates.handle('APPROVE ' + first.code, 'owner').reply, /no longer active/i)
  assert.equal(gates.handle('ABORT ' + second.code, 'owner').decision, 'abort')
  assert.deepEqual(decisions, ['approve', '2:abort'])
})

test('gate deadline, expiry, and local preemption lower the active code count', () => {
  let time = 1000
  const gates = createRemoteApprovals({ now: () => time })
  const open = (id, deadlines = {}) => gates.issue({ approvalId: id, boundUserId: 'owner',
    isPending: () => true, resolve: () => assert.fail('Expired/preempted remote approval resolved.'), ...deadlines })
  const late = open('late')
  assert.equal(late.expiresAt, time + 300_000)
  const early = open('early', { expiresAt: 1500 })
  assert.equal(early.expiresAt, 1500)
  time = 1500
  assert.match(gates.handle('approve ' + early.code, 'owner').reply, /no longer active/i)
  const onDesk = open('already-reviewed')
  gates.invalidate('already-reviewed')
  assert.match(gates.handle('approve ' + onDesk.code, 'owner').reply, /no longer active/i)
  assert.equal(gates.activeCount(), 1)
  time = late.expiresAt
  assert.equal(gates.activeCount(), 0)
})

test('three invalid inputs lock just the newest pending remote confirmation', () => {
  const gates = createRemoteApprovals()
  const open = id => gates.issue({ approvalId: id, boundUserId: 'owner',
    isPending: () => true, resolve: () => true })
  const older = open('older')
  const current = open('newer')
  for (let i = 0; i < 2; i++) assert.match(gates.handle('approve 0000', 'owner').reply, /invalid/i)
  assert.match(gates.handle('approve 0000', 'owner').reply, /locked after 3/i)
  assert.match(gates.handle('approve ' + current.code, 'owner').reply, /no longer active/i)
  assert.equal(open('newer'), null)
  assert.equal(gates.activeCount(), 1)
  assert.match(gates.handle('approve 0000', 'owner').reply, /invalid remote code/i)
  assert.match(gates.handle('approve 0000', 'owner').reply, /invalid remote code/i)
  assert.equal(gates.handle('approve ' + older.code, 'owner').decision, 'approve')
})

test('a locked newer gate cannot shield an older live gate from three guesses', () => {
  const gates = createRemoteApprovals()
  const open = id => gates.issue({ approvalId:id, boundUserId:'owner',
    isPending:() => true, resolve:() => assert.fail('A locked code resolved.') })
  const older = open('older')
  open('newer')
  for (let i = 0; i < 6; i++) {
    const reply = gates.handle('approve 0000', 'owner').reply
    assert.match(reply, i % 3 === 2 ? /locked after 3/i : /invalid remote code/i)
  }
  assert.equal(gates.activeCount(), 0)
  assert.match(gates.handle('approve ' + older.code, 'owner').reply, /no longer active/i)
})

test('formats the desktop decision card without shipping raw command or diff evidence', () => {
  const result = formatRemoteApproval({
    headline: 'Allow modifying database schema?',
    impact: '2 schema tables',
    intentStatus: 'scope_conflict',
    recommendation: 'Keep the existing schema.',
    rawCommand: 'private fixture',
    diffPreview: { path: 'private file', lines: [] },
  }, 'ABCD')
  assert.match(result, /Allow modifying database schema\?\nImpact: 2 schema tables\nIntent: CONFLICT/)
  assert.match(result, /Mattie suggests: Keep the existing schema\./)
  assert.match(result, /Reply "APPROVE ABCD" or "ABORT ABCD" within 5 min/)
  assert.doesNotMatch(result, /private/)
})

test('a stale attempt cannot resolve or invalidate a reissued gate', () => {
  const remote = createRemoteApprovals({ now:() => 1000 })
  const entry = { approvalId:'one', boundUserId:'owner', resolve:() => true, isPending:() => true }
  const old = remote.issue(entry).code
  remote.invalidate('one')
  const current = remote.issue(entry).code
  remote.invalidate('one', old)
  assert.equal(remote.handle('APPROVE ' + old, 'owner').decision, undefined)
  assert.equal(remote.handle('APPROVE ' + current, 'owner').decision, 'approve')
})
