import { isVeyraSnapshot, type TaskStatus } from '../../../bridge/veyraSchema.mjs'
import type { AgentSlot, DeskAdapter, SlotIndex } from '../types'
import type { VeyraTarget, VeyraAction, VeyraOutcome } from '../../../bridge/veyraSchema.mjs'

export type ProjectionAdapter = DeskAdapter & {
  decideVeyra?(target: VeyraTarget, action: VeyraAction): Promise<VeyraOutcome>
}

export function decisionTarget(slot: AgentSlot, now = Date.now()): VeyraTarget | undefined {
  const view = slot.veyra
  if (slot.source !== 'veyra' || !view || !('epoch' in view) || typeof view.epoch !== 'number') return
  const { task } = view
  if (task.taskStatus !== 'awaiting' || task.readOnly || !task.decision ||
      Date.parse(task.decision.expiresAt) <= now) return
  return { origin:view.origin, epoch:view.epoch, taskId:task.taskId, revision:task.revision,
    decisionId:task.decision.decisionId }
}

export function sameTarget(a: VeyraTarget, b?: VeyraTarget) {
  return !!b && a.origin === b.origin && a.epoch === b.epoch && a.taskId === b.taskId &&
    a.revision === b.revision && a.decisionId === b.decisionId
}

const labels: Record<TaskStatus, string> = {
  queued: 'Queued', waiting: 'Waiting for event', running: 'Running', reviewing: 'Independent review',
  awaiting: 'Decision in Veyra', paused: 'Paused', taken_over: 'Taken over',
  ready: 'Pending verification', verified: 'File checks passed',
  blocked: 'Blocked', failed: 'Failed', canceled: 'Canceled',
}

// A logical source behind the managed Bridge, never a provider or a command owner.
export function projectVeyra(value: unknown, caps?: string[]): AgentSlot[] {
  if (!isVeyraSnapshot(value, caps) || value.availability !== 'online') return []
  const { origin, mode } = value
  return value.tasks.map((item, position) => {
    const task = { ...item, displayAlias: 'Veyra · ' + item.taskId.slice(0, 6) }
    const { taskId, taskStatus, animationStatus, verificationState, budget } = task
    const upstreamSlotId = origin + ':' + taskId
    const label = labels[taskStatus]
    const money = (amount: number) => '$' + (amount / 1_000_000).toFixed(6)
    const spent = (budget.accounting === 'upper_bound' ? 'Up to ' : '') + money(budget.spent)
    return {
      id: JSON.stringify(['veyra', upstreamSlotId]), upstreamSlotId, source: 'veyra',
      sourceLabel: mode === 'demo' ? 'Veyra · Demo' : 'Veyra · Live', provider: 'Veyra',
      // Only a preferred position. The shared scheduler owns physical assignments.
      slotIndex: (position % 4) as SlotIndex, name: task.displayAlias,
      status: animationStatus, taskLabel: label, progress: taskStatus === 'verified' ? 1 : 0,
      lastLog: [label, task.taskKind, task.failureCategory?.replaceAll('_', ' '),
        spent + ' / ' + money(budget.limit), task.decision ? 'Decision via Veyra' : 'Read only'].filter(Boolean).join(' · '),
      readOnly: true, verificationState, veyra: { origin, epoch:value.epoch, mode, task },
    }
  })
}
