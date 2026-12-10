import {lazy, Suspense, useEffect, useMemo, useSyncExternalStore, type MutableRefObject} from 'react'
import {WorkbenchClient} from './workbenchClient'
import {useDeskStore} from '../core/deskStore'
import type {VoiceCue} from './phase7Client'
const Drawer=lazy(()=>import('./WorkbenchDrawer'))
const WeChatRenewal=lazy(()=>import('./WeChatRenewal'))

export default function WorkbenchSession({endpoint,bridgeEnabled,open,close,onAttention,onCommsUnread,dirty,tab,selectTab,commsTarget,onVoiceHost,onVoiceCue}:{
  endpoint:string;bridgeEnabled:boolean;open:boolean;close():boolean;onAttention(value:number):void;onCommsUnread(value:number):void
  dirty:MutableRefObject<boolean>;tab:number;selectTab(value:number):boolean
  commsTarget?:{roomId?:string;messageId?:string};onVoiceHost?(value:HTMLDivElement|null):void;onVoiceCue?(cue:VoiceCue):void
}){
  const client=useMemo(()=>new WorkbenchClient(endpoint, report => useDeskStore.getState().recordPatrolSummary(report)),[endpoint])
  const view=useSyncExternalStore(client.subscribe,client.snapshot)
  useEffect(()=>{client.setObserveWeChat(bridgeEnabled)},[client,bridgeEnabled])
  useEffect(()=>{
    if(!bridgeEnabled)return
    client.connect()
    return ()=>{client.disconnect();onAttention(0)}
  },[client,onAttention,bridgeEnabled])
  useEffect(()=>{client.setExpanded(open)},[client,open])
  useEffect(()=>onAttention(view.pendingTodoCount+view.activeRunCount),[onAttention,view.pendingTodoCount,view.activeRunCount])
  useEffect(()=>{onCommsUnread(view.commsUnread);return ()=>onCommsUnread(0)},[onCommsUnread,view.commsUnread])
  useEffect(()=>{
    if(!bridgeEnabled)return
    return ()=>useDeskStore.getState().setOledActivity({oledDeadline:null,oledUrgentAlert:null,oledPatrolActive:false})
  },[bridgeEnabled,client])
  useEffect(()=>{
    if(bridgeEnabled)useDeskStore.getState().setOledActivity({
      oledDeadline:view.nextDeadline??null,oledPatrolActive:view.patrolActive===true,
    })
  },[bridgeEnabled,view.nextDeadline,view.patrolActive])
  useEffect(()=>{
    if(!bridgeEnabled)return
    useDeskStore.getState().setOledActivity({oledUrgentAlert:view.urgentAlert??null})
    if(!view.urgentAlert)return
    const timer=window.setTimeout(()=>useDeskStore.getState().setOledActivity({oledUrgentAlert:null}),120_000)
    return ()=>window.clearTimeout(timer)
  },[bridgeEnabled,view.urgentAlert])
  useEffect(()=>{if(bridgeEnabled && view.voiceCue)onVoiceCue?.(view.voiceCue)},[bridgeEnabled,view.voiceCue,onVoiceCue])
  return <>
    {bridgeEnabled && view.wechatStatus && <Suspense fallback={null}>
      <WeChatRenewal endpoint={endpoint} status={view.wechatStatus}/>
    </Suspense>}
    {open && <Suspense fallback={<span className="workbench-loading" role="status">Opening workbench…</span>}>
      <Drawer client={client} close={close} dirty={dirty} tab={tab} selectTab={selectTab}
        commsTarget={commsTarget} onVoiceHost={onVoiceHost}/>
    </Suspense>}
  </>
}
