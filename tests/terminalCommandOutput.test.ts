import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseHTML } from 'linkedom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import TerminalCommandOutput from '../src/ui/TerminalCommandOutput'

const command = { id: 'command-1', command: 'local test', text: '', truncated: false, running: true, exitCode: null }

test('terminal command output preserves whitespace and renders markup characters as text', () => {
  const text = '\n  <script>plain text</script>\n\tsecond line\n'
  const markup = renderToStaticMarkup(createElement(TerminalCommandOutput, { output: { ...command, text } }))
  const { document } = parseHTML(markup)
  assert.equal(document.querySelector('pre')?.textContent, text)
  assert.equal(document.querySelector('script'), null)
  assert.equal(document.querySelector('[role=status]')?.textContent, 'Running')
})

test('terminal command output identifies exit code zero and discloses truncation', () => {
  const output = { ...command, text: 'last line', running: false, exitCode: 0, truncated: true }
  const markup = renderToStaticMarkup(createElement(TerminalCommandOutput, { output }))
  const { document } = parseHTML(markup)
  assert.equal(document.querySelector('[role=status]')?.textContent, 'Exit code 0')
  assert.match(markup, /Output truncated/)
})
