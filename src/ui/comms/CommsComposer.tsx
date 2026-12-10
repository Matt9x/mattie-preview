import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { AgentBadge, AgentIcon } from '../icons/AgentIcon'
import { agentProfiles, type AgentId, type CommsMessage, type CommsRoom } from './commsTypes'
import { matchMentions, mentionAtCaret } from './commsMentions'

export interface ComposerProps {
  room: CommsRoom
  value: string
  onChange(value: string): void
  reply?: CommsMessage
  onClearReply(): void
  running: boolean
  disabled: boolean
  busy: boolean
  onSend(): void
  onStop(): void
}

export default function CommsComposer({ room, value, onChange, reply, onClearReply, running, disabled, busy, onSend, onStop }: ComposerProps) {
  const textarea = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState(0)
  const [focused, setFocused] = useState(false)
  const [selected, setSelected] = useState(0)
  const id = useId()
  const mention = focused && !running && !disabled ? mentionAtCaret(value, caret) : null
  const matches = mention ? matchMentions(mention.query, room.members, room.kind === 'group') : []
  const highlighted = Math.min(selected, matches.length - 1)
  const showMatches = matches.length > 0

  function choose(target: string) {
    if (!mention) return
    const nextPosition = mention.start + target.length + 2
    const suffix = value.slice(mention.end).replace(/^ /, '')
    onChange(`${value.slice(0, mention.start)}@${target} ${suffix}`)
    setCaret(nextPosition)
    setSelected(0)
    requestAnimationFrame(() => {
      textarea.current?.focus()
      textarea.current?.setSelectionRange(nextPosition, nextPosition)
    })
  }

  function send(event: FormEvent) {
    event.preventDefault()
    if (value.trim() && !running && !disabled && !busy) onSend()
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (showMatches && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : matches.length - 1
      setSelected((highlighted + delta) % matches.length)
    } else if (showMatches && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault()
      choose(matches[highlighted])
    } else if (event.key === 'Enter' && !event.shiftKey) {
      send(event)
    }
  }

  const placeholder = room.kind === 'dm' ? `Message ${room.name}…`
    : room.leadEnabled ? 'Give Mattie Lead a task…' : 'Message the room, or type @ to call an agent…'

  return <form className="comms-composer" onSubmit={send}>
    {reply && <div className="comms-composer-reply">
      <div><strong>Replying to {reply.senderName}</strong><span>{reply.content || 'Agent response'}</span></div>
      <button type="button" aria-label="Clear reply" onClick={onClearReply}>×</button>
    </div>}
    <div className="comms-composer-input">
      {showMatches && <ul id={id} className="comms-mention-menu" role="listbox" aria-label="Mention an agent">
        {matches.map((target, index) => <li key={target} id={`${id}-${index}`} role="option" aria-selected={index === highlighted}
          onMouseDown={event => event.preventDefault()} onPointerMove={() => setSelected(index)} onClick={() => choose(target)}>
          <span className="comms-mention-option">
            <span aria-hidden="true">{target === 'all'
              ? <AgentIcon provider="mock" size={22} variant="keycap" title="All room members"/>
              : <AgentBadge provider={target} size={22}/>}</span>
            <span className="comms-mention-option-id">@{target}</span>
          </span>
          <span>{target === 'all' ? 'All room members' : agentProfiles[target as AgentId].name}</span>
        </li>)}
      </ul>}
      <textarea ref={textarea} value={value} rows={2} maxLength={12000} placeholder={placeholder} aria-label="Write a message"
        aria-autocomplete="list" aria-controls={showMatches ? id : undefined} aria-activedescendant={showMatches ? `${id}-${highlighted}` : undefined}
        disabled={disabled} onFocus={event => { setFocused(true); setCaret(event.currentTarget.selectionStart) }} onBlur={() => setFocused(false)}
        onSelect={event => setCaret(event.currentTarget.selectionStart)} onKeyDown={onKeyDown}
        onChange={event => { onChange(event.currentTarget.value); setCaret(event.currentTarget.selectionStart); setSelected(0) }}/>
      {running ? <button className="comms-stop" type="button" onClick={onStop} disabled={busy || disabled}>
        <i aria-hidden="true"/>Stop / Intervene
      </button> : <button type="submit" className="comms-send" disabled={disabled || busy || !value.trim()}>Send <span aria-hidden="true">↵</span></button>}
    </div>
  </form>
}
