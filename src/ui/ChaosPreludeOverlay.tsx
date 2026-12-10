import { useShowcasePresentation } from '../core/adapters/showcasePresentation'
import './chaosPreludeOverlay.css'

const prompts = [
  { agent: 'Codex', kind: 'Approval request', command: 'Approve bash migration?' },
  { agent: 'Claude', kind: 'Diff ready', command: '14 files changed — review diff' },
  { agent: 'DeepSeek', kind: 'Approval request', command: 'Alter schema.prisma?' },
  { agent: 'QA', kind: 'Test output', command: '19 test logs…' },
] as const

export default function ChaosPreludeOverlay() {
  const act = useShowcasePresentation(state => state.act)
  const skip = useShowcasePresentation(state => state.skip)
  if (act === 'intervention' || act === 'passage') {
    return <p className="showcase-cue" role="status" data-showcase-act={act}>
      {act === 'intervention' ? 'Act 3/4 · Click Adjust or press the 3D Orange Key' : '45m later · Deep Work complete'}
    </p>
  }
  if (act !== 'noise' && act !== 'calm') return null

  const leaving = act === 'calm'
  return <section className="chaos-prelude" aria-labelledby="chaos-title" aria-hidden={leaving || undefined}
    data-showcase-act={act}>
    <div className="chaos-prelude-panel">
      <header className="chaos-prelude-head">
        <h2 id="chaos-title">Without Mattie · 6 agents competing for your attention</h2>
        <button type="button" className="chaos-skip" onClick={skip} disabled={leaving}>
          Skip <span aria-hidden="true">→</span>
        </button>
      </header>
      <ol className="chaos-prompts">
        {prompts.map(({ agent, kind, command }) => <li className="chaos-prompt" key={agent}>
          <p className="chaos-prompt-title">
            <span>[{agent}]</span><span>{kind}</span>
          </p>
          <p className="chaos-command"><span aria-hidden="true">›</span>{command}</p>
        </li>)}
      </ol>
    </div>
  </section>
}
