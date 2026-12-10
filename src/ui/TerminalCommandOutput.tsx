import { useEffect, useRef } from 'react'
import type { CommandOutput } from '../core/types'

export default function TerminalCommandOutput({ output }: { output: CommandOutput }) {
  const body = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    if (body.current && follow.current) body.current.scrollTop = body.current.scrollHeight
  }, [output.text])

  const status = output.running ? 'Running' : output.exitCode === null ? 'Finished' : `Exit code ${output.exitCode}`
  return <section className="terminal-command-output" aria-label="Command output">
    <header className="terminal-command-heading">
      <h3 className="hud-caption">Command output</h3>
      <span role="status" aria-label="Command status">{status}</span>
    </header>
    {output.command && <code className="terminal-command-label">{output.command}</code>}
    {output.text ? <pre ref={body} tabIndex={0} role="region" aria-label="Command output text" onScroll={event => {
      const element = event.currentTarget
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 4
    }}><code>{output.text}</code></pre>
      : <p className="terminal-command-note">{output.running ? 'Waiting for output' : 'No output'}</p>}
    {output.truncated && <p className="terminal-command-note">Output truncated</p>}
  </section>
}
