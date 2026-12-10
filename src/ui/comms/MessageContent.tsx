import type { ReactNode } from 'react'
import { AgentIcon } from '../icons/AgentIcon'
import { extractMentions } from './commsMentions'

export type MessageBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'code'; text: string; language?: string }

export function parseMessageBlocks(text: string): MessageBlock[] {
  const blocks: MessageBlock[] = []
  let paragraph: string[] = []
  let list: string[] = []
  let fence: { marker: string; language?: string; lines: string[] } | undefined

  function finishText() {
    if (paragraph.length) blocks.push({ type: 'paragraph', text: paragraph.join('\n') })
    if (list.length) blocks.push({ type: 'list', items: list })
    paragraph = []
    list = []
  }

  function finishFence() {
    if (!fence) return
    blocks.push({ type: 'code', text: fence.lines.join('\n'), language: fence.language })
    fence = undefined
  }

  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      const trimmed = line.trim()
      const marker = fence.marker
      if (trimmed.startsWith(marker) && [...trimmed].every(char => char === marker[0])) finishFence()
      else fence.lines.push(line)
      continue
    }
    const opening = /^ {0,3}(`{3,}|~{3,})\s*([\w+.-]+)?\s*$/.exec(line)
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line)
    if (opening) {
      finishText()
      fence = { marker: opening[1], language: opening[2], lines: [] }
    } else if (bullet) {
      if (paragraph.length) finishText()
      list.push(bullet[1])
    } else if (!line.trim()) {
      finishText()
    } else {
      if (list.length) finishText()
      paragraph.push(line)
    }
  }
  finishText()
  finishFence()
  return blocks
}

function inlineContent(value: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const tokens = /`([^`\n]+)`|(?<![\p{L}\p{N}_@.\-])@[a-z][a-z0-9_-]*(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/giu
  let cursor = 0
  for (const match of value.matchAll(tokens)) {
    const start = match.index
    if (start > cursor) nodes.push(value.slice(cursor, start))
    if (match[1]) nodes.push(<code key={start}>{match[1]}</code>)
    else {
      const [mention] = extractMentions(match[0])
      if (mention) nodes.push(<span key={start} className="comms-mention">
        <span aria-hidden="true"><AgentIcon provider={mention} variant="inline" size={11}
          title={mention === 'all' ? 'All room members' : undefined}/></span>
        {match[0]}
      </span>)
      else nodes.push(match[0])
    }
    cursor = start + match[0].length
  }
  if (cursor < value.length) nodes.push(value.slice(cursor))
  return nodes
}

export function MessageContent({ content }: { content: string }) {
  return <div className="comms-formatted">{parseMessageBlocks(content).map((block, index) => {
    if (block.type === 'code') return <div className="comms-code" key={index}>
      {block.language && <span>{block.language}</span>}
      <pre><code>{block.text}</code></pre>
    </div>
    if (block.type === 'list') return <ul key={index}>{block.items.map((item, position) =>
      <li key={position}>{inlineContent(item)}</li>)}</ul>
    return <p key={index}>{inlineContent(block.text)}</p>
  })}</div>
}
