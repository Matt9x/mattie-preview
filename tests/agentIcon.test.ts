import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AgentBadge, AgentIcon, normalizeProvider, providerLabel } from '../src/ui/icons/AgentIcon'

test('agent IDs and display names resolve to matching engraved marks and accessible labels', () => {
  const cases = [
    [' Claude Code ', 'claude', 'Claude Code'],
    ['codex', 'codex', 'Codex'],
    ['CODEX CLI', 'codex', 'Codex'],
    ['DeepSeek Harness', 'dsh', 'DeepSeek Harness'],
    ['dsh', 'dsh', 'DeepSeek Harness'],
    ['ZCode', 'zcode', 'ZCode'],
    ['Antigravity', 'antigravity', 'Antigravity'],
    ['Mattie Lead', 'lead', 'Mattie Lead'],
    ['Default', 'default', 'Workbench default'],
    ['mock', 'mock', 'Mock agent'],
    ['unknown', 'mock', 'Mock agent'],
  ] as const
  for (const [input, id, label] of cases) {
    assert.equal(normalizeProvider(input), id)
    assert.equal(providerLabel(input), label)
    const icon = renderToStaticMarkup(createElement(AgentIcon, { provider: input, variant: 'oled' }))
    assert.ok(icon.includes(`data-agent="${id}"`))
    assert.ok(icon.includes(`aria-label="${label}"`))
    assert.ok(icon.includes(`<title>${label}</title>`))
    assert.match(icon, /viewBox="0 0 24 24"/)
  }
})

test('default inheritance and mock execution have distinct marks', () => {
  const inherited = renderToStaticMarkup(createElement(AgentIcon, { provider: 'default' }))
  const mock = renderToStaticMarkup(createElement(AgentIcon, { provider: 'mock' }))
  assert.match(inherited, /data-agent="default".*<circle/)
  assert.match(mock, /data-agent="mock".*<path/)
})

test('agent keycaps retain accessible names across live and standby states', () => {
  const approval = renderToStaticMarkup(createElement(AgentBadge, { provider: 'Codex CLI', status: 'NEEDS_APPROVAL' }))
  assert.match(approval, /data-led="approval".*aria-label="Codex, needs approval" title="Codex, needs approval"/)
  const idle = renderToStaticMarkup(createElement(AgentBadge, { provider: 'claude', status: 'IDLE', showTooltip: false }))
  assert.doesNotMatch(idle, /\bdata-led=|\btitle=/)
  assert.match(idle, /aria-label="Claude Code"/)
})
