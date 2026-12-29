import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react'
import { useDeskStore } from '../../core/deskStore'
import type { WorkbenchClient } from '../workbenchClient'
import type { WeChatConnection } from '../wechatTypes'
import CommsSidebar from './CommsSidebar'
import CommsThread from './CommsThread'
import CommsComposer from './CommsComposer'
import CreateRoomModal from './CreateRoomModal'
import RoomSettingsPopover from './RoomSettingsPopover'
import { createLiveComms } from './commsClient'
import { commsSandbox } from './commsSandbox'
import { extractMentions } from './commsMentions'
import type { AgentId, CommsClient, CommsMessage, CommsRoomInput } from './commsTypes'
import './commsStudio.css'
const Fleet = lazy(() => import('./Fleet'))

interface Props {
  fleet: boolean
  dirty: MutableRefObject<boolean>
  onOpenComms(): void
  onOpenFleet(): void
  client: WorkbenchClient
  defaultSnapshot?: boolean
  wechatStatus?: WeChatConnection
  target?: { roomId?: string; messageId?: string }
  onOpenInbox(): void
}

const emptyMessages: CommsMessage[] = []

function Studio({ comms, sandbox, defaultSnapshot, wechatStatus, target, onOpenInbox, fleet, dirty, onOpenComms, onOpenFleet }: Pick<Props, 'fleet' | 'dirty' | 'onOpenComms' | 'onOpenFleet'> & {
  comms: CommsClient; sandbox: boolean; defaultSnapshot?: boolean; wechatStatus?: WeChatConnection; target?: Props['target']; onOpenInbox(): void
}) {
  const view = useSyncExternalStore(comms.subscribe, comms.snapshot)
  const [selectedId, setSelectedId] = useState<string>()
  const [targetMessage, setTargetMessage] = useState<string>()
  const [planId, setPlanId] = useState<string>()
  const [mobileThread, setMobileThread] = useState(false)
  const [settings, setSettings] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [replies, setReplies] = useState<Record<string, CommsMessage | undefined>>({})
  const [busyRoom, setBusyRoom] = useState<string>()
  const [error, setError] = useState('')
  const [promoted, setPromoted] = useState(false)
  const locked = useRef(new Set<string>())
  const main = useRef<HTMLElement>(null)
  const room = view.rooms.find(item => item.id === selectedId)
    ?? view.rooms.find(item => item.roomType === 'workspace' && item.kind === 'group' && item.pinned)
    ?? view.rooms[0]
  const roomId = room?.id
  const unread = room?.unreadCount ?? 0
  const activeRun = view.activeRoomRuns.find(run => run.roomId === roomId)
  const connected = view.status === 'connected'

  useEffect(() => {
    comms.connect()
    return () => { comms.watchRoom(null); comms.disconnect() }
  }, [comms])

  useEffect(() => {
    comms.watchRoom(roomId ?? null)
  }, [comms, roomId])

  useEffect(() => {
    if (!target?.roomId) return
    setSelectedId(target.roomId)
    setMobileThread(true)
    setSettings(undefined)
    setTargetMessage(target.messageId)
  }, [target])

  useEffect(() => {
    if (!roomId || !unread || !connected || fleet) return
    const markRead = () => {
      if (!document.hidden && document.hasFocus() && (mobileThread || !window.matchMedia('(max-width: 640px)').matches)) {
        void comms.markRead(roomId).catch(() => {})
      }
    }
    const timer = window.setTimeout(markRead, 120)
    window.addEventListener('focus', markRead)
    document.addEventListener('visibilitychange', markRead)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', markRead)
      document.removeEventListener('visibilitychange', markRead)
    }
  }, [comms, roomId, unread, connected, mobileThread, fleet])

  function selectRoom(id: string) {
    setPlanId(undefined)
    setTargetMessage(undefined)
    setSelectedId(id)
    setMobileThread(true)
    setError('')
    setSettings(undefined)
    setPromoted(false)
  }

  async function act(id: string, operation: () => Promise<unknown>) {
    if (locked.current.has(id)) return
    locked.current.add(id)
    setBusyRoom(id)
    setError('')
    try {
      await operation()
    } catch (error) {
      setError(error instanceof Error ? error.message : 'The chat action could not be completed.')
    } finally {
      locked.current.delete(id)
      setBusyRoom(current => current === id ? undefined : current)
    }
  }

  function setDraft(id: string, value: string) {
    setDrafts(current => ({ ...current, [id]: value }))
  }

  function setReply(id: string, message?: CommsMessage) {
    setReplies(current => ({ ...current, [id]: message }))
    if (message) main.current?.querySelector('textarea')?.focus()
  }

  function send() {
    if (!room) return
    const content = drafts[room.id]?.trim()
    const reply = replies[room.id]
    if (!content) return
    const draft = drafts[room.id]
    void act(room.id, async () => {
      await comms.send(room.id, { content, replyToId: reply?.id, mentions: extractMentions(content, room.members) })
      setDrafts(current => current[room.id] === draft ? { ...current, [room.id]: '' } : current)
      setReplies(current => current[room.id] === reply ? { ...current, [room.id]: undefined } : current)
    })
  }

  function relay(message: CommsMessage, agent: AgentId) {
    void act(message.roomId, () => comms.relay(message.roomId, { sourceMessageId: message.id, targetAgent: agent,
      instruction: agent === 'codex' ? 'Review the quoted response.' : 'Check the quoted response.' }))
  }

  function promote(message: CommsMessage) {
    setPromoted(false)
    void act(message.roomId, async () => {
      await comms.promoteTodo(message.id)
      setPromoted(true)
    })
  }

  async function createRoom(input: CommsRoomInput) {
    const next = await comms.createRoom(input)
    selectRoom(next.id)
  }

  return <div className="comms-studio" data-mobile-thread={mobileThread}>
    {fleet ? <Suspense fallback={<p role="status">Opening Fleet…</p>}>
      <Fleet comms={comms} sandbox={sandbox} room={room} view={view} dirty={dirty}
        initialPlan={planId} onSelect={selectRoom} onCreate={()=>setCreating(true)}
        onComms={id => { setTargetMessage(id); setPlanId(id); setMobileThread(true); onOpenComms() }}
        onSettings={() => setSettings(roomId)} />
      {room && settings === room.id && <RoomSettingsPopover key={room.id} room={room} onClose={()=>setSettings(undefined)}
        onSave={input=>comms.updateRoom(room.id, input)} onDelete={async()=>{await comms.deleteRoom(room.id); setSelectedId(undefined)}}/>}
    </Suspense> : <div className="comms-layout">
      <CommsSidebar rooms={view.rooms} runs={view.activeRoomRuns} selectedId={roomId} disabled={!connected}
        wechatStatus={wechatStatus} onSelect={selectRoom} onCreate={() => { setSettings(undefined); setCreating(true) }}/>
      <section className="comms-thread" aria-label="Chat conversation" ref={main}>
        {room ? <>
          <CommsThread key={`thread-${room.id}`} room={room} messages={view.messages[room.id] ?? emptyMessages} run={activeRun}
            busy={busyRoom === room.id || !connected} settingsOpen={settings === room.id} targetMessage={targetMessage}
            onSettings={() => setSettings(settings === room.id ? undefined : room.id)}
            onBack={() => { setSettings(undefined); setMobileThread(false) }} onReply={message => setReply(room.id, message)}
            onRelay={relay} onPromote={promote}
            onFleet={id=>{setPlanId(id); onOpenFleet()}}
            onApproval={(id, decision) => void act(room.id, () => comms.decideApproval(id, decision))}/>
          {settings === room.id && <RoomSettingsPopover key={`settings-${room.id}`} room={room} defaultSnapshot={defaultSnapshot} onClose={() => setSettings(undefined)}
            onSave={input => comms.updateRoom(room.id, input)} onDelete={async () => {
              await comms.deleteRoom(room.id)
              setSelectedId(undefined)
              setMobileThread(false)
            }}/>}
          {(error || view.error) && <div className="comms-notice" role="alert">{error || view.error}
            {error && <button type="button" aria-label="Dismiss error" onClick={() => setError('')}>×</button>}
          </div>}
          {promoted && <div className="comms-notice comms-toast" role="status"><span>Todo created for approval.</span>
            <button type="button" onClick={onOpenInbox}>Inbox &amp; Todos ↗</button>
            <button type="button" aria-label="Dismiss confirmation" onClick={() => setPromoted(false)}>×</button>
          </div>}
          <CommsComposer key={`composer-${room.id}`} room={room} value={drafts[room.id] ?? ''} onChange={value => setDraft(room.id, value)}
            reply={replies[room.id]} onClearReply={() => setReply(room.id)} running={!!activeRun || !!room.activeRunId}
            disabled={!connected} busy={busyRoom === room.id} onSend={send} onStop={() => void act(room.id, () => comms.stop(room.id))}/>
        </> : <div className="comms-thread-empty" role="status"><h4>{connected ? 'Choose a chat' : 'Connecting to Mattie Bridge'}</h4>
          {view.error && <p>{view.error}</p>}
        </div>}
      </section>
    </div>}
    {sandbox && !fleet && <footer className="comms-sandbox"><span>Sandbox</span><span aria-hidden="true">·</span> Connect Local Bridge for live agents</footer>}
    {creating && <CreateRoomModal workspace={fleet} onClose={() => setCreating(false)} onCreate={createRoom}/>}
  </div>
}

export default function CommsStudio({ client, defaultSnapshot, wechatStatus, target, onOpenInbox, fleet, dirty, onOpenComms, onOpenFleet }: Props) {
  const dataSource = useDeskStore(state => state.dataSource)
  const bridgeActive = useDeskStore(state => state.activeSources.bridge)
  const sandbox = dataSource === 'mock' || (fleet && !bridgeActive)
  const comms = useMemo(() => sandbox ? commsSandbox : createLiveComms(client.endpoint), [sandbox, client.endpoint])
  return <Studio key={sandbox ? 'sandbox' : client.endpoint} comms={comms} sandbox={sandbox}
    defaultSnapshot={defaultSnapshot} wechatStatus={wechatStatus} target={target} onOpenInbox={onOpenInbox}
    fleet={fleet} dirty={dirty} onOpenComms={onOpenComms} onOpenFleet={onOpenFleet}/>
}
