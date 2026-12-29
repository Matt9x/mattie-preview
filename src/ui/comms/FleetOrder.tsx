import type { FleetPlan } from '../../../daemon/comms/fleet.mjs'
import type { CommsMessage } from './commsTypes'
import { fleetSteps } from './fleetPlan'

// The grid represents dependency depth, not time or an all-agents barrier.
export default function FleetOrder({ plan, turns, onJump }: {
  plan: FleetPlan
  turns?: CommsMessage[]
  onJump(index: number): void
}) {
  const order = fleetSteps(plan, turns)
  const depth = Math.max(1, ...order.map(step => step.level + 1))
  if (!order.length) return null
  return <section className="fleet-order" aria-label="Run order">
    <h3>Run order</h3>
    {order.map(({ agent, level, waits, approval, reply, blockedBy }, index) => {
      const status = approval ? 'approval' : reply?.status ?? (blockedBy.length ? 'blocked' : 'planned')
      const prerequisites = waits.map(wait => '@' + plan.tasks[wait.index].agent).join(', ')
      const hint = blockedBy.length ? 'Blocked by @' + blockedBy.join(', @') :
        waits.length ? plan.mode === 'parallel' ? 'Overlaps ' + prerequisites : 'After ' + prerequisites : 'Independent'
      return <button type="button" key={agent} title={hint} aria-label={'Jump to @' + agent + '. ' + hint}
        data-state={status} onClick={()=>onJump(index)}>
        <span>@{agent}</span>
        <span className="fleet-track" aria-hidden="true" style={{ gridTemplateColumns: 'repeat(' + depth + ',1fr)' }}>
          {Array.from({ length: depth }, (_, i) => <i key={i} data-on={i === level} />)}
        </span>
      </button>
    })}
    <p>{order.length === 1 ? 'One turn in this plan.' : plan.mode === 'parallel' && depth > 1 ? 'Resolve overlapping paths first.' :
      depth === 1 ? 'All turns can start together.' : 'Later columns wait on earlier dependencies.'}</p>
  </section>
}
