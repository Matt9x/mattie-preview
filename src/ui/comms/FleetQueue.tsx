import type { FleetPlan } from '../../../daemon/comms/fleet.mjs'
import type { fleetSteps } from './fleetPlan'

interface Props {
  plan: FleetPlan
  steps: ReturnType<typeof fleetSteps>
  onJump(index: number): void
}

// A jump focuses the turn, never the approval button itself.
export default function FleetQueue({ plan, steps, onJump }: Props) {
  const pending = steps.filter(step => step.approval).length
  return <section className="fleet-review fleet-queue" aria-label="Run queue">
    <div className="fleet-heading">
      <h3>Run queue</h3>
      <span role="status">{pending === 1 ? '1 request pending' : (pending || 'No') + ' requests pending'}</span>
    </div>
    <ol>
      {steps.map(({ agent, reply, approval, blockedBy, waitingFor }, index) => {
        const paths = plan.tasks[index].paths
        const state = approval ? 'Review request' : reply?.status === 'streaming' ? 'In progress' :
          reply?.status ?? (blockedBy.length ? 'Blocked' : waitingFor.length ? 'Waiting' : 'In queue')
        const detail = blockedBy.length ? 'Stopped by @' + blockedBy.join(', @') :
          !reply && waitingFor.length ? 'After @' + waitingFor.join(', @') :
            paths[0] + (paths.length > 1 ? ' +' + (paths.length - 1) : '')
        return <li key={agent}>
          <button type="button" data-state={state} onClick={() => onJump(index)}
            aria-label={'View @' + agent + ' · ' + state + ' · ' + detail}>
            <span className="fleet-queue-number">{String(index + 1).padStart(2, '0')}</span>
            <span className="fleet-queue-label"><strong>@{agent}</strong><code title={detail}>{detail}</code></span>
            <span className="fleet-queue-state">{state}</span>
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="m4 2 4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5"/>
            </svg>
          </button>
        </li>
      })}
    </ol>
    <p>Choose a turn to inspect it. Each request needs its own decision.</p>
    <p>Change review opens here when the run ends.</p>
  </section>
}
