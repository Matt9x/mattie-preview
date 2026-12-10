import { useState } from 'react'
import { useDeskStore } from '../../core/deskStore'
import { AgentBadge, AgentIcon, normalizeProvider } from '../icons/AgentIcon'
import type { WeChatConnection } from '../wechatTypes'
import { agentProfiles, type ActiveRoomRun, type CommsRoom } from './commsTypes'

interface Props {
  rooms: CommsRoom[]
  runs: ActiveRoomRun[]
  selectedId?: string
  disabled: boolean
  wechatStatus?: WeChatConnection
  onSelect(id: string): void
  onCreate(): void
}

export default function CommsSidebar({ rooms, runs, selectedId, disabled, wechatStatus, onSelect, onCreate }: Props) {
  const [filter, setFilter] = useState('')
  const slots = useDeskStore(state => state.slots)
  const query = filter.replace(/^#/, '').trim().toLowerCase()
  const visible = rooms.filter(room => [room.name, room.description, ...room.members].some(part => part.toLowerCase().includes(query)))
  const direct = visible.filter(room => room.kind === 'dm')
  const groups = visible.filter(room => room.kind === 'group')
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastMessageAt - a.lastMessageAt)
  const wechatLabel = wechatStatus === 'token_expired' ? 'Send a WeChat message to renew ClawBot' :
    wechatStatus === 'connected' ? 'WeChat ClawBot connected' : 'WeChat ClawBot disconnected'

  function row(room: CommsRoom) {
    const agent = room.kind === 'dm' ? room.members[0] : undefined
    const slot = agent && slots.find(item => !['IDLE', 'COMPLETED'].includes(item.status) && normalizeProvider(item.provider) === agent)
    const working = !!room.activeRunId || (agent && (!!slot || runs.some(run => run.agents?.includes(agent))))
    return <li key={room.id}><button type="button" className="comms-room" onClick={() => onSelect(room.id)}
      data-kind={room.kind}
      aria-current={room.id === selectedId ? 'true' : undefined}
      aria-description={room.kind === 'group' ? 'Members include ' + room.members.map(member => agentProfiles[member].name).join(', ') :
        room.id === 'dm-lead' ? wechatLabel : undefined}
      aria-label={`${room.name}${room.unreadCount > 0 ? `, ${room.unreadCount} unread` : ''}${working ? ', working' : ''}`}>
      {agent && <AgentBadge provider={agent} status={slot ? slot.status : working ? 'THINKING' : undefined} size={28} showTooltip/>}
      <span className="comms-room-label"><span className="comms-room-name">{room.kind === 'group' && '#'}{room.name}</span>
        {room.kind === 'dm' && agent && <span className="comms-room-role">{agentProfiles[agent].role}</span>}
        {room.kind === 'group' && <span className="comms-room-tags">
          <span className="comms-room-type">{room.roomType === 'workspace' ? 'WS' : 'DISC'}</span>
          <span className="comms-room-members" aria-hidden="true">
            {room.members.slice(0, 4).map(member => <span className="comms-room-member" key={member}>
              <AgentIcon provider={member} variant="inline" size={11}/>
            </span>)}
          </span>
          {room.leadEnabled && <span className="comms-room-lead">LEAD</span>}
          {working && <i className="comms-working" aria-hidden="true"/>}
        </span>}
      </span>
      {room.id === 'dm-lead' && <span className="comms-wechat-status" data-state={wechatStatus ?? 'disconnected'}
        title={wechatLabel} aria-hidden="true"><i/>WC</span>}
      {room.pinned && room.kind === 'group' && <span className="comms-pin" title="Pinned">
        <svg width="10" height="12" viewBox="0 0 10 12" fill="none" stroke="currentColor" aria-hidden="true"><path d="M3 1.5h4M3.5 1.5v3L2 6v1h6V6L6.5 4.5v-3M5 7v4"/></svg>
      </span>}
      {room.unreadCount > 0 && (room.kind === 'dm' ? <i className="comms-unread-dot" aria-hidden="true"/>
        : <span className="comms-unread-count" aria-hidden="true">{room.unreadCount > 99 ? '99+' : room.unreadCount}</span>)}
    </button></li>
  }

  return <aside className="comms-sidebar" aria-label="Chats">
    <div className="comms-sidebar-tools">
      <div className="comms-search"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true"><circle cx="6.6" cy="6.6" r="3.85"/><path d="m9.6 9.6 3.3 3.3"/></svg>
        <input type="search" aria-label="Filter chats" placeholder="Filter chats…" value={filter} onChange={event => setFilter(event.target.value)}/>
      </div>
      <button className="comms-new" type="button" onClick={onCreate} disabled={disabled}>+ New Group</button>
    </div>
    <nav className="comms-rooms" aria-label="Chat rooms">
      {direct.length > 0 && <section aria-label="Direct"><h3>Direct</h3><ul>{direct.map(row)}</ul></section>}
      {groups.length > 0 && <section aria-label="Group rooms"><h3>Group Rooms</h3><ul>{groups.map(row)}</ul></section>}
      {visible.length === 0 && <p className="comms-sidebar-empty">{query ? 'No matching chats.' : disabled ? 'Waiting for the bridge…' : 'No chats yet.'}</p>}
    </nav>
  </aside>
}
