import { fleetOrder, type FleetPlan } from '../../../daemon/comms/fleet.mjs'
import type { AgentId, CommsMessage } from './commsTypes'

// An assignment keeps its dependents when its CLI changes.
export function reassign(plan: FleetPlan, from: AgentId, to: AgentId): FleetPlan {
  return { ...plan, tasks: plan.tasks.map(task => {
    if (task.agent === from) return { ...task, agent: to }
    if (!task.after?.includes(from)) return task
    return { ...task, after: task.after.map(agent => agent === from ? to : agent) }
  }) }
}

// Removing a turn or retrying unfinished work must not leave dangling links.
export function omitTurns(plan: FleetPlan, omit: ReadonlySet<string>): FleetPlan {
  const tasks = plan.tasks.filter(task => !omit.has(task.agent)).map(task => {
    if (!task.after) return task
    const { after, ...rest } = task
    const kept = after.filter(agent => !omit.has(agent))
    return kept.length ? { ...rest, after: kept } : rest
  })
  return { ...plan, tasks }
}

export function fleetSteps(plan: FleetPlan, turns: CommsMessage[] = []) {
  const replies = new Map(turns.filter(turn => turn.role === 'agent').map(turn => [turn.senderId, turn]))
  const blockers: AgentId[][] = []
  return fleetOrder(plan).map(step => {
    const reply = replies.get(step.agent)
    const approval = reply?.cards?.find(card => card.type === 'approval' && card.status === 'pending')
    // Skipped turns have no message. Carry the actual failed ancestors down the chain.
    const blockedBy = [...new Set(step.waits.flatMap(wait => blockers[wait.index]))]
    blockers.push(reply?.status === 'error' || reply?.status === 'aborted' ? [step.agent] : blockedBy)
    const waitingFor = step.waits.map(wait => plan.tasks[wait.index].agent)
      .filter(agent => replies.get(agent)?.status !== 'done')
    return { ...step, reply, approval, blockedBy, waitingFor }
  })
}
