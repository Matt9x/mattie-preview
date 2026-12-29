import { useLayoutEffect, useRef, type UIEvent } from 'react'
import { AgentBadge, AgentIcon } from '../icons/AgentIcon'
import { agentIds, agentProfiles, type ActiveRoomRun, type AgentId, type CommsCard, type CommsMessage, type CommsRoom } from './commsTypes'
import { MessageContent } from './MessageContent'

interface Props {
  room: CommsRoom
  run?: ActiveRoomRun
  messages: CommsMessage[]
  busy: boolean
  settingsOpen: boolean
  targetMessage?: string
  onSettings(): void
  onBack(): void
  onReply(message: CommsMessage): void
  onRelay(message: CommsMessage, agent: AgentId): void
  onPromote(message: CommsMessage): void
  onFleet(id: string): void
  onApproval(id: string, decision: 'approve' | 'abort'): void
}

const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const date = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric', year: 'numeric' })

function ApprovalIcon() {
  return <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="M8 4.5v4m0 2v1M8 1.5l6 3.25v6.5L8 14.5l-6-3.25v-6.5Z"/></svg>
}

function MessageCard({ card, disabled, onApproval }: { card: CommsCard; disabled: boolean; onApproval: Props['onApproval'] }) {
  if (card.type === 'diff') return <details className="comms-card comms-diff">
    <summary>Diff preview <span>{card.path}</span></summary>
    <pre><code>{card.lines.slice(0, 100).map((line, index) => <span key={index} data-change={line[0] ?? ''}>{line}{'\n'}</span>)}</code></pre>
  </details>
  if (card.type === 'summary') return <section className="comms-card comms-summary-card" aria-label="Workspace summary">
    <h4>Workspace summary</h4>
    {card.text && <p>{card.text}</p>}
    <dl>
      {card.branch && <div><dt>Branch</dt><dd><code>{card.branch}</code></dd></div>}
      <div><dt>Files</dt><dd>{card.changedFiles.length ? <ul>{card.changedFiles.slice(0, 16).map(path => <li key={path}><code>{path}</code></li>)}</ul> : 'None'}</dd></div>
      {card.testStatus && <div><dt>Tests</dt><dd>{card.testStatus}</dd></div>}
    </dl>
  </section>
  if (card.type === 'approval') return <section className="comms-card comms-approval" aria-label={card.deskOnly ? 'Desk approval' : 'Workspace approval'}>
    <h4><ApprovalIcon/>{card.status === 'pending' ? 'Approval required' : card.status === 'approved' ? 'Approved' : card.status === 'timeout' ? 'Expired' : 'Aborted'}</h4>
    <p>{card.summary}</p>
    {card.command && <code className="comms-command">{card.command}</code>}
    {card.status === 'pending' && card.deskOnly && <p>Use the Orange Key on the desk to review this voice request.</p>}
    {card.status === 'pending' && !card.deskOnly && <div className="comms-approval-actions">
      <button className="comms-approve" type="button" disabled={disabled} onClick={() => onApproval(card.id, 'approve')}>Approve</button>
      <button type="button" disabled={disabled} onClick={() => onApproval(card.id, 'abort')}>Abort</button>
    </div>}
  </section>
  return <section className="comms-card comms-error-card"><p>{card.message}</p></section>
}

export default function CommsThread({ room, run, messages, busy, settingsOpen, targetMessage, onSettings, onBack, onReply, onRelay, onPromote, onApproval, onFleet }: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const jumped = useRef<string>()
  const byId = new Map(messages.map(message => [message.id, message]))
  const branch = run?.branch || room.branch
  useLayoutEffect(() => {
    if (!targetMessage) jumped.current = undefined
    if (targetMessage && targetMessage !== jumped.current) {
      const message = scroller.current?.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(targetMessage) + '"]')
      if (message) {
        message.scrollIntoView({ block: 'nearest' })
        jumped.current = targetMessage
        atEnd.current = false
        return
      }
    }
    if (atEnd.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
  }, [messages, room.id, targetMessage])

  function rememberScroll(event: UIEvent<HTMLDivElement>) {
    const list = event.currentTarget
    atEnd.current = list.scrollHeight - list.scrollTop - list.clientHeight < 64
  }

  return <>
    <header className="comms-thread-head">
      <button type="button" className="comms-back" onClick={onBack} aria-label="Back to chats">← Chats</button>
      <div className="comms-thread-heading">
        <div className="comms-heading-line">
          <h3>{room.kind === 'group' && <span aria-hidden="true">#</span>}{room.name}</h3>
          <span className="comms-tag">{room.roomType === 'workspace' ? 'Workspace' : 'Discussion'}</span>
        </div>
        {room.roomType === 'workspace' && <div className="comms-workspace-line">
          <span title={room.workspaceDir ?? undefined}>{room.workspaceDir || 'Choose a workspace in Room Settings'}</span>
          {branch && <span className="comms-tag" title={branch}>{branch}</span>}
        </div>}
        {room.roomType === 'discussion' && room.description && <p className="comms-room-description">{room.description}</p>}
      </div>
      <div className="comms-thread-tools">
        {room.kind === 'group' && <span className="comms-tag comms-mode" title={room.leadEnabled ? 'Lead Coordinator' : 'Manual @Mention'}>Mode {room.leadEnabled ? 'B' : 'A'}</span>}
        {run && <span className="comms-tag comms-turn"><i aria-hidden="true"/>{run.turn > 0 ? `Turn ${run.turn}/${run.maxTurns}` : 'Planning'}</span>}
        <button type="button" className="comms-settings" aria-label="Room Settings" aria-expanded={settingsOpen} title="Room Settings" onClick={onSettings}>
          <svg width="19" height="19" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.35" aria-hidden="true"><path d="m8 3.5.6-1h2.8l.6 1 .3 1.15 1.2.68 1.2-.32 1.15.15 1.4 2.43-.48 1.02-.88.85v1.38l.88.85.48 1.02-1.4 2.43-1.15.15-1.2-.32-1.2.68L12 16.5l-.6 1H8.6l-.6-1-.3-1.15-1.2-.68-1.2.32-1.15-.15-1.4-2.43.48-1.02.88-.85V9.16l-.88-.85-.48-1.02 1.4-2.43 1.15-.15 1.2.32 1.2-.68Z"/><circle cx="10" cy="10" r="2.35"/></svg>
        </button>
      </div>
    </header>
    <div className="comms-thread-scroll" ref={scroller} onScroll={rememberScroll} aria-label="Conversation history" tabIndex={0}>
      {messages.length === 0 && <div className="comms-thread-empty">
        <h4>Start a conversation</h4>
        <p>{room.kind === 'dm' ? `Write to ${room.name} below.` : room.leadEnabled ? 'Describe the task you want Mattie Lead to coordinate.' : 'Type @ to call an agent in this room.'}</p>
      </div>}
      <ol className="comms-messages">
        {messages.map((message, index) => {
          const previous = messages[index - 1]
          const timestamp = time.format(message.createdAt)
          const day = date.format(message.createdAt)
          const newDay = message.role !== 'system' && (!previous || date.format(previous.createdAt) !== day)
          const replying = message.replyToId ? byId.get(message.replyToId) : undefined
          const peers = room.members.filter(agent => agent !== message.senderId && agent !== 'lead')
          const sender = agentIds.find(agent => agent === message.senderId)
          const role = room.roomType === 'workspace' && sender !== 'lead' ? 'Workspace' : sender ? agentProfiles[sender].role : 'Agent'
          const timing = <span className="comms-message-meta">
            {message.channel === 'wechat' && <span className="comms-message-channel">WeChat</span>}
            <time dateTime={new Date(message.createdAt).toISOString()}>{timestamp}</time>
          </span>
          return <li key={message.id} className="comms-message" data-role={message.role} data-message-id={message.id}>
            {newDay && <time className="comms-date" dateTime={new Date(message.createdAt).toISOString()}>{day}</time>}
            {message.role === 'system' ? <div className="comms-system">{message.senderId === 'lead' && <div className="comms-sender">
                  <AgentBadge provider="lead" size={24} showTooltip/><span className="comms-sender-role">Coordinator</span>
                </div>}
              {message.channel === 'wechat' && timing}
              <MessageContent content={message.content}/>
              {message.cards?.map((card, position) => <MessageCard key={position} card={card} disabled={busy} onApproval={onApproval}/>)}</div> :
              <article className="comms-bubble">
                <header>{message.role === 'user' ? <strong>You</strong> : <div className="comms-sender">
                    <AgentBadge provider={sender ?? message.senderName} size={24} showTooltip/>
                    <span className="comms-sender-role">{role}</span>
                  </div>}
                  {timing}
                </header>
                {message.replyToId && <blockquote className="comms-quote">
                  <strong>{replying?.senderName || 'Earlier message'}</strong>
                  {replying?.content && <span>{replying.content}</span>}
                </blockquote>}
                {message.content && <MessageContent content={message.content}/>}
                {message.fleet && <button type="button" onClick={()=>onFleet(message.id)}>
                  {message.finishedAt ? 'Review in Fleet' : 'View in Fleet'}
                </button>}
                {message.cards?.map((card, position) => <MessageCard key={position} card={card} disabled={busy} onApproval={onApproval}/>)}
                {message.status !== 'done' && <span className="comms-message-state" data-state={message.status}>{message.status === 'streaming'
                  ? (message.content ? 'Responding…' : 'Thinking…') : message.status === 'aborted' ? 'Stopped' : 'Error'}</span>}
                {message.role === 'agent' && message.status === 'done' && <div className="comms-bubble-actions">
                  <button type="button" onClick={() => onReply(message)}>Reply</button>
                  {room.kind === 'group' && peers.slice(0, 2).map(agent => {
                    const action = agent === 'codex' ? 'to review' : 'to check'
                    return <button key={agent} type="button" className="comms-relay" disabled={busy || !!run}
                      aria-label={`Ask @${agentProfiles[agent].name.split(' ')[0]} ${action}`}
                      onClick={() => onRelay(message, agent)}>Ask <AgentIcon provider={agent} variant="inline" size={13}/> {action}</button>
                  })}
                  <button type="button" disabled={busy} onClick={() => onPromote(message)}>Create Todo</button>
                </div>}
              </article>}
          </li>
        })}
      </ol>
    </div>
  </>
}
