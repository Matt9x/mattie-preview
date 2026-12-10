import type { WorkflowNodeType } from '../workbenchClient'

export const dailyOpsCodes: Partial<Record<WorkflowNodeType, string>> = {
  github_sync: 'GHB', email_digest: 'EML', email_send: 'SND', file_archive: 'ARC', web_patrol: 'WEB',
}
