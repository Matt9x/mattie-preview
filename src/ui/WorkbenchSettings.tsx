import { lazy, Suspense, useId, useRef, useState } from 'react'
import type { Settings, WorkbenchClient, Workflow } from './workbenchClient'
import './system/system.css'

const Intake = lazy(() => import('./system/IntakePanel'))
const Memory = lazy(() => import('./system/MemoryPanel'))
const Autopilot = lazy(() => import('./system/AutopilotPanel'))
const InstaBox = lazy(() => import('./system/InstaBoxPanel'))
const Knowledge = lazy(() => import('./system/KnowledgePanel'))
const Review = lazy(() => import('./system/ReviewPanel'))
const WeChat = lazy(() => import('./system/WeChatPanel'))
const tabs = ['Intake & Brain', 'Memory', 'Autopilot', 'InstaBox', 'Knowledge', 'Review']

export default function WorkbenchSettings({ settings, workflows = [], client, wechatPreview }: {
  settings?: Settings; workflows?: Workflow[]; client: WorkbenchClient; wechatPreview: boolean
}) {
  const [tab, setTab] = useState(0)
  const tablist = useRef<HTMLDivElement>(null)
  const id = useId()
  return <div className="wb-system wb-stack">
    <div ref={tablist} className="wb-segments wb-system-tabs" role="tablist" aria-label="System sections" onKeyDown={e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
      e.preventDefault()
      const offset = e.key === 'ArrowLeft' ? tabs.length - 1 : 1
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (tab + offset) % tabs.length
      tablist.current?.querySelectorAll('button')[next]?.focus()
      setTab(next)
    }}>
      {tabs.map((label, index) => <button key={label} type="button" id={id + index} role="tab" aria-selected={tab === index}
        aria-controls={id + '-panel'} tabIndex={tab === index ? 0 : -1} onClick={() => setTab(index)}>{label}</button>)}
    </div>
    <section role="tabpanel" id={id + '-panel'} aria-labelledby={id + tab}>
      <Suspense fallback={<p className="wb-muted" role="status">Opening {tabs[tab]}…</p>}>
        {tab === 0 ? <div className="wb-stack">
          <WeChat client={client} preview={wechatPreview}/>
          {settings && <Intake {...{ client, settings }}/>}
        </div> : tab === 5 ? <Review client={client} settings={settings} preview={wechatPreview}/> :
          !settings ? <p className="wb-muted">Connect to the local bridge to open {tabs[tab]}.</p> :
          tab === 1 ? <Memory {...{ client, workflows }}/> :
            tab === 2 ? <Autopilot {...{ client, workflows }}/> : tab === 3 ? <InstaBox {...{ client, settings }}/> :
            <Knowledge client={client}/>}
      </Suspense>
    </section>
  </div>
}
