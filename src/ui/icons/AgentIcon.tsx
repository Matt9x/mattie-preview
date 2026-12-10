import type { ReactNode } from 'react'

const labels = {
  claude: 'Claude Code',
  codex: 'Codex',
  dsh: 'DeepSeek Harness',
  zcode: 'ZCode',
  antigravity: 'Antigravity',
  lead: 'Mattie Lead',
  default: 'Workbench default',
  bash: 'Bash',
  mock: 'Mock agent',
} as const

type Provider = keyof typeof labels
type Variant = 'keycap' | 'oled' | 'inline'

const aliases = new Map<string, Provider>([
  ['claude', 'claude'], ['claudecode', 'claude'], ['claudecli', 'claude'], ['claudecodecli', 'claude'], ['anthropic', 'claude'],
  ['codex', 'codex'], ['codexcli', 'codex'], ['openaicodex', 'codex'],
  ['dsh', 'dsh'], ['deepseek', 'dsh'], ['deepseekharness', 'dsh'],
  ['zcode', 'zcode'], ['zcodecli', 'zcode'],
  ['antigravity', 'antigravity'], ['googleantigravity', 'antigravity'], ['antigravitycli', 'antigravity'],
  ['lead', 'lead'], ['mattie', 'lead'], ['mattielead', 'lead'],
  ['default', 'default'], ['workbenchdefault', 'default'],
  ['bash', 'bash'],
])

export function normalizeProvider(provider?: string | null): Provider {
  const key = provider?.trim().toLowerCase().replace(/[^a-z0-9]/g, '') ?? ''
  return aliases.get(key) ?? 'mock'
}

export function providerLabel(provider?: string | null): string {
  return labels[normalizeProvider(provider)]
}

function monogram(initials: string) {
  return <text x="12" y="12" textAnchor="middle" dominantBaseline="central"
    fill="currentColor" fontFamily="sans-serif" fontSize="11" fontWeight="700"
    aria-hidden="true">{initials}</text>
}

const marks: Record<Provider, ReactNode> = {
  claude: monogram('CC'),
  codex: monogram('CX'),
  dsh: monogram('DS'),
  zcode: monogram('Z'),
  antigravity: monogram('AG'),
  lead: <path d="M4.8 19V8l4.1-5v16Zm5.9-2.4V4.8l4.1 5v5Zm5.9 2.4V8.2l4.1-5V19Z" fill="currentColor"/>,
  default: <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <circle cx="7.5" cy="12" r="3.6"/><circle cx="17" cy="12" r="3"/><path d="M11.2 12h2.8"/>
  </g>,
  bash: <path d="m5 7 5 5-5 5m7 0h7" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"/>,
  mock: <path d="m12 6 6 6-6 6-6-6Zm0-3v3m0 12v3M3 12h3m12 0h3" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinejoin="round" strokeLinecap="round"/>,
}

export function AgentIcon({ provider, size = 16, variant = 'inline', title }: {
  provider?: string | null; size?: number; variant?: Variant; title?: string
}) {
  const id = normalizeProvider(provider)
  const label = title?.trim() || labels[id]
  return <svg className="agent-icon" data-agent={id} data-variant={variant} role="img" aria-label={label}
    width={size} height={size} viewBox="0 0 24 24" focusable="false">
    <title>{label}</title>
    {marks[id]}
  </svg>
}

export function AgentBadge({ provider, status, size = 28, showTooltip = true }: {
  provider?: string | null; status?: string | null; size?: number; showTooltip?: boolean
}) {
  const state = status?.toLowerCase().replaceAll('_', '-')
  const led = state === 'needs-approval' ? 'approval' : state && !['idle','completed','done','aborted','error'].includes(state) ? 'busy' : undefined
  const label = providerLabel(provider)
  const statusText = led === 'approval' ? ', needs approval' : led ? ', working' : ''
  return <span className="agent-badge" data-led={led} role="img" aria-label={label + statusText}
    title={showTooltip ? label + statusText : undefined} style={{ width: size, height: size }}>
    <AgentIcon provider={provider} size={Math.round(size * .62)}/>
  </span>
}
