import { assertPolicyGate } from '../policy.mjs'
import { emailDigest, emailSend } from './emailClient.mjs'
import { createFileArchiver } from './fileArchiver.mjs'
import { githubSync } from './githubSync.mjs'
import { createWebPatrol } from './webPatrol.mjs'

export function createDailyOps({directory, getSecret, getMemory = async () => ({}), ingestTodo,
  browserPatrol, sanitize = String, fetcher, connectTls, connectTcp}) {
  const safe = value => sanitize(String(value).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,''))
  const archiver = createFileArchiver({directory,getMemory})
  const patrol = createWebPatrol({directory,fetcher,browserPatrol,safe})
  async function rules() { return (await getMemory()).rules ?? '' }
  return {
    async githubSync(config, context) {
      assertPolicyGate('github_sync')
      return githubSync(config,{...context,getSecret,ingestTodo,rules:await rules(),fetcher,safe})
    },
    async emailDigest(config, context) {
      assertPolicyGate('email_digest')
      return emailDigest(config,{...context,getSecret,ingestTodo,rules:await rules(),connectTls,safe})
    },
    emailSend: (config,context) => emailSend(config,{...context,getSecret,connectTls,connectTcp}),
    fileArchive(config, context) {
      assertPolicyGate('file_archive')
      return archiver.archive(config,context)
    },
    webPatrol(config, context) {
      assertPolicyGate('web_patrol')
      return patrol(config,context)
    },
    readArchiveJournal: archiver.readJournal,
    undoArchive(options) {
      assertPolicyGate('file_archive')
      return archiver.undo(options)
    },
  }
}
