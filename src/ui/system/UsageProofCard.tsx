import { useEffect, useState } from 'react'
import type { WorkbenchClient } from '../workbenchClient'
import { SystemFeedback, useSystemAction } from './systemFields'

interface UsageProof {
  activeDays: string[]
  shieldedEventsCount: number
  conflictsCaught: number
  causalInvalidationsCaught: number
  medianRecoverySec: number | null
}

const emptyPreview: UsageProof = {
  activeDays: [], shieldedEventsCount: 0, conflictsCaught: 0, causalInvalidationsCaught: 0, medianRecoverySec: null,
}

function readProof(value: unknown): UsageProof {
  if (typeof value !== 'object' || value === null) throw new Error('The bridge returned an invalid usage proof.')
  const proof = value as UsageProof
  function count(value: unknown) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
  if (!Array.isArray(proof.activeDays) || !proof.activeDays.every(day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)) ||
    !count(proof.shieldedEventsCount) || !count(proof.conflictsCaught) || !count(proof.causalInvalidationsCaught) ||
    !(proof.medianRecoverySec === null || Number.isFinite(proof.medianRecoverySec) && proof.medianRecoverySec >= 0)) {
    throw new Error('The bridge returned an invalid usage proof.')
  }
  return proof
}

function downloadJson(proof: object) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(proof, null, 2) + '\n'], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'mattie-local-usage-proof.json'
  document.body.appendChild(anchor)
  try { anchor.click() } finally {
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export default function UsageProofCard({ client, preview }: { client: WorkbenchClient; preview: boolean }) {
  const [proof, setProof] = useState<UsageProof>()
  const [loadError, setLoadError] = useState(false)
  const { run, busy, error, status } = useSystemAction()

  useEffect(() => {
    if (preview) return
    let current = true
    setProof(undefined)
    setLoadError(false)
    void client.request('GET', '/api/telemetry/proof').then(readProof).then(value => {
      if (current) setProof(value)
    }).catch(() => {
      if (current) setLoadError(true)
    })
    return () => { current = false }
  }, [client, preview])

  async function exportProof(format: 'markdown' | 'json') {
    if (preview) {
      return format === 'markdown' ? '# Mattie Local Usage Proof\n\nShowcase preview. No usage recorded.\n'
        : { preview: true, ...emptyPreview }
    }
    const result = await client.request('GET', '/api/telemetry/export?format=' + format) as
      { format?: unknown; content?: unknown } | null
    if (result?.format !== format || (format === 'markdown' ? typeof result.content !== 'string' :
      typeof result.content !== 'object' || !result.content)) throw new Error('The bridge did not return the requested export.')
    return result.content as string | object
  }

  const visible = preview ? emptyPreview : proof
  const median = visible?.medianRecoverySec
  const measurements = [
    ['Active Days', visible?.activeDays.length],
    ['Shielded Events', visible?.shieldedEventsCount],
    ['Conflicts Caught', visible?.conflictsCaught],
    ['Causal Drifts Caught', visible?.causalInvalidationsCaught],
    ['Median Reunion Time', median == null ? null : Number(median.toFixed(1)).toLocaleString() + ' s'],
  ] as const

  return <section className="wb-usage-proof wb-stack" aria-labelledby="usage-proof-title">
    <div className="wb-section-heading">
      <h3 id="usage-proof-title">Local Usage Proof</h3>
      {preview && <span className="wb-system-pill">Showcase preview</span>}
    </div>
    <dl className="wb-usage-metrics">
      {measurements.map(([label, value]) => <div key={label}>
        <dt>{label}</dt><dd>{value == null ? '—' : value.toLocaleString()}</dd>
      </div>)}
    </dl>
    <p className="wb-muted wb-usage-local">100% local · never leaves your machine</p>
    {loadError && !preview && <p className="wb-muted" role="status">Usage proof is unavailable from this Bridge.</p>}
    <SystemFeedback error={error} status={status}/>
    <div className="wb-actions">
      <button type="button" disabled={busy || !visible} onClick={() => void run(async () => {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable here.')
        const report = await exportProof('markdown')
        await navigator.clipboard.writeText(report as string)
        return 'Anonymized Markdown copied.'
      })}>Copy Anonymized Markdown</button>
      <button type="button" disabled={busy || !visible} onClick={() => void run(async () => {
        downloadJson(await exportProof('json') as object)
        return 'Anonymized JSON exported.'
      })}>Export JSON</button>
    </div>
  </section>
}
