import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertPolicyGate, classifyAction, TIER_0_SILENT_AUTO, TIER_1_ORANGE_KEY_GATE } from './policy.mjs'
import { createSecretVault } from './secrets.mjs'

test('daily read operations and fresh prep are silent; outbound, overwrite and Git require a decision', () => {
  for (const type of ['github_sync', 'email_digest', 'web_patrol', 'file_archive', 'ddl_prepare']) {
    assert.equal(assertPolicyGate(type), TIER_0_SILENT_AUTO)
  }
  for (const action of ['email_send', 'webhook_send', 'message_send', 'git_commit', 'git_push',
    'apply_remote_patch', 'file_delete', 'file_overwrite', { type:'ddl_prepare', existing:true },
    { type:'shell_tool', command:'git -C example commit -m change' }, { type:'agent_run', highRisk:true }]) {
    assert.equal(classifyAction(action), TIER_1_ORANGE_KEY_GATE)
    assert.throws(() => assertPolicyGate(action), { code:'NEEDS_APPROVAL' })
    assert.equal(assertPolicyGate(action, { approved:true }), TIER_1_ORANGE_KEY_GATE)
  }
  assert.equal(classifyAction('unknown_operation'), TIER_1_ORANGE_KEY_GATE)
})

test('vault honors environment precedence and publishes only masked metadata', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mattie-vault-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const env = { MATTIE_GITHUB_TOKEN:'env-private-4321' }
  const vault = await createSecretVault(dir, { env })
  await Promise.all([vault.setSecret('githubToken','file-private-9876'), vault.setSecret('imapPass','another-password')])
  const status = await vault.getRedactedSecretStatus()
  assert.equal(await vault.getSecret('githubToken'),env.MATTIE_GITHUB_TOKEN)
  assert.deepEqual(status.githubToken,{configured:true,source:'env',hint:'…4321'})
  assert.deepEqual(status.imapPass,{configured:true,source:'file'})
  assert.doesNotMatch(JSON.stringify(status),/env-private|file-private|another-password/)
  assert.equal(vault.redactValue({ text:'key env-private-4321 and another-password' }).text,'key [redacted] and [redacted]')
  if (process.platform !== 'win32') assert.equal((await stat(path.join(dir,'secrets.local.json'))).mode & 0o777,0o600)
  await vault.setSecret('imapPass',null)
  assert.equal((await vault.getRedactedSecretStatus()).imapPass.configured,false)
  assert.doesNotMatch(await readFile(path.join(dir,'secrets.local.json'),'utf8'),/another-password|env-private/)
})
