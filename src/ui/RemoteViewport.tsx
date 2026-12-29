import { useEffect, useRef, useState } from 'react'
import { endRemoteView, useDeskStore } from '../core/deskStore'
import { respondToRemote } from '../platform/deskPublisher'
import './remoteViewport.css'

function Countdown({ deadline }: { deadline:number }) {
  const [now,setNow] = useState(() => performance.now())
  useEffect(() => {
    const interval = window.setInterval(() => setNow(performance.now()), 250)
    return () => window.clearInterval(interval)
  }, [deadline])
  const seconds = Math.max(0,Math.ceil((deadline-now)/1000))
  return <time>{Math.floor(seconds/60)}:{String(seconds%60).padStart(2,'0')}</time>
}

export default function RemoteViewport() {
  const view = useDeskStore(state => state.remoteView)
  const pressed = useRef<string>()
  if (!view) return null
  const pending = view.state === 'pending'
  return <>
    {view.cursor && <div aria-hidden="true" className="remote-stage-cursor"
      style={{left:(view.cursor.x/10)+'%',top:(view.cursor.y/10)+'%'}}/>}
    <section key={view.sessionId} className="remote-strip" data-pending={pending}
      aria-label={pending ? 'Desktop navigation request' : 'Remote navigation active'}>
      <div className="remote-strip-title">
        <strong>{pending ? 'Allow view control?' : 'Remote navigation'}</strong>
        <span>{pending ? 'Match this code on ' : ''}<bdi title={view.deviceLabel}>{view.deviceLabel}</bdi></span>
      </div>
      {pending && <output aria-label="Verification code">{view.verificationCode}</output>}
      <Countdown deadline={view.deadline}/>
      {pending ? <div className="remote-strip-actions">
        <button type="button" onClick={() => respondToRemote(view.sessionId,false)}>Deny</button>
        <button type="button" className="remote-allow" disabled={view.accepting}
          onPointerDown={event => { pressed.current = event.isTrusted ? view.sessionId : undefined }}
          onPointerCancel={() => { pressed.current = undefined }}
          onClick={event => {
            if (event.isTrusted && (!event.detail || pressed.current === view.sessionId)) respondToRemote(view.sessionId,true)
            pressed.current = undefined
          }}>{view.accepting ? 'Waiting…' : 'Allow once'}</button>
      </div> : <button type="button" onClick={() => endRemoteView()}>End <kbd>Esc</kbd></button>}
    </section>
  </>
}
