import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { fixtureV3, sharedV3 } from './veyraFixtures.mjs'
import { applyRemoteViewport, endRemoteView, takeLocalControl, useDeskStore } from '../src/core/deskStore'
import { installDeskPublisher, respondToRemote } from '../src/platform/deskPublisher'

const state = useDeskStore.getState
async function setup(t: TestContext) {
  const {messages:m}=await fixtureV3('desk-remote-local-messages')
  const before=state()
  useDeskStore.setState({dataSource:'bridge',activeSources:{bridge:true,t3:true},cameraFocus:'overview',
    activeSlotIndex:0, compactMode:false,documentHidden:false,stageCovered:false,workbenchOpen:false,
    peripheralMode:false,isStageHibernated:false})
  const frames: any[]=[]
  const stop=installDeskPublisher(f=>{frames.push(f);return true})
  const session=m.bridge_to_main_offer_pending.sessionId
  function grant() {
    stop.receive(m.bridge_to_main_offer_pending)
    respondToRemote(session,true)
    assert.ok(isDeepStrictEqual(frames.at(-1),m.main_to_bridge_allow_once))
    stop.receive(m.bridge_to_main_active)
    assert.equal(state().remoteView?.state,'active')
  }
  t.after(()=>{stop();useDeskStore.setState(before,true)})
  return {m,frames,grant,stop,session,receive:stop.receive}
}

test('v3 publisher: only an explicitly accepted session is applied; one logical restore on matching idle',sharedV3,async t=>{
  const {m,frames,grant,receive,session}=await setup(t)
  receive(m.bridge_to_main_active)
  assert.equal(state().remoteView,null)
  assert.ok(isDeepStrictEqual(frames.at(-1),m.main_to_bridge_reject_or_esc_end))
  receive(m.bridge_to_main_offer_pending)
  respondToRemote('0000000000000000',true)
  assert.equal(state().remoteView?.accepting,false)
  receive(m.bridge_to_main_pending_rejected_no_restore)
  assert.equal(state().remoteView,null)
  grant()
  const deadline=state().remoteView!.deadline
  assert.equal(frames.at(-1).appliedRemoteSeq,0)
  const prior=state()
  receive(m.bridge_to_main_input_next)
  receive(m.bridge_to_main_input_move)
  receive(m.bridge_to_main_input_focus_terminal)
  assert.equal(state().cameraFocus,'terminal')
  assert.equal(state().activeSlotIndex,1)
  assert.deepEqual(state().remoteView?.cursor,m.bridge_to_main_input_move.cursor)
  const ack=m.desk_display_with_camera_focus
  assert.ok(isDeepStrictEqual(frames.at(-1),{...ack,slots:frames[0].slots,effectivePosture:frames[0].effectivePosture}))
  receive(m.bridge_to_main_active)
  receive({...m.bridge_to_main_input_next,activeSlotIndex:3})
  receive({...m.bridge_to_main_active_ended_restore,endedSessionId:'0000000000000000'})
  assert.equal(state().remoteView?.deadline,deadline)
  assert.equal(state().remoteView?.baseline,'overview')
  assert.equal(state().activeSlotIndex,1)
  receive(m.bridge_to_main_input_tap_overview)
  receive({type:'desk.remote.input',sessionId:session,seq:5,key:'tap',cursor:{x:1000,y:1000},cameraFocus:'terminal',activeSlotIndex:3})
  receive({type:'desk.remote.input',sessionId:session,seq:6,key:'previous',activeSlotIndex:2})
  receive({type:'desk.remote.input',sessionId:session,seq:8,key:'select_slot',activeSlotIndex:0})
  assert.deepEqual(frames.filter(f=>f.appliedRemoteSeq!==undefined).map(f=>f.appliedRemoteSeq),[0,1,2,3,4,5,6,8])
  assert.deepEqual(Object.keys(prior).filter(key=>prior[key as keyof typeof prior]!==state()[key as keyof typeof prior]).sort(),
    ['cameraFocus','remoteView'])
  receive(m.bridge_to_main_active_ended_restore)
  assert.equal(state().cameraFocus,'overview')
  assert.ok(!('appliedRemoteSessionId' in frames.at(-1)) && !('appliedRemoteSeq' in frames.at(-1)))
  state().setCameraFocus('deck')
  receive(m.bridge_to_main_active_ended_restore)
  assert.equal(state().cameraFocus,'deck')
})

test('v3 publisher: hidden edges latch on the same tick, before the next display',sharedV3,async t=>{
  const {m,frames,receive,grant}=await setup(t)
  for (const flag of ['compactMode','workbenchOpen','documentHidden','stageCovered','isStageHibernated','peripheralMode']) {
    grant()
    receive(m.bridge_to_main_input_focus_terminal)
    const i=frames.length
    useDeskStore.setState({[flag]:true})
    useDeskStore.setState({[flag]:false})
    assert.equal(state().remoteView,null,flag)
    assert.equal(state().cameraFocus,'overview')
    assert.ok(isDeepStrictEqual(frames[i],m.main_to_bridge_reject_or_esc_end))
    assert.equal(frames[i+1].stageVisible,false)
    assert.equal(frames[i+2].stageVisible,true)
    receive(m.bridge_to_main_input_next)
    assert.equal(state().activeSlotIndex,0)
  }
})

test('v3 publisher: local decisions, rollback, physical controls, expiry and teardown take precedence',sharedV3,async t=>{
  const {m,frames,receive,grant,stop}=await setup(t)
  for (const [field,value] of Object.entries({armedApprovalId:'armed',reviewingRollbackApprovalId:'rollback',
    reviewedDecision:{approvalId:'approved',activeSessionId:'local'},inspectedCausalStepId:'step'})) {
    grant()
    const previous = state()[field as keyof ReturnType<typeof state>]
    useDeskStore.setState({[field]:value})
    receive(m.bridge_to_main_input_next)
    assert.equal(state().remoteView,null)
    assert.equal(state()[field as keyof ReturnType<typeof state>],value)
    assert.equal(state().activeSlotIndex,0)
    assert.ok(isDeepStrictEqual(frames.at(-2),m.main_to_bridge_reject_or_esc_end))
    useDeskStore.setState({[field]:previous})
  }
  grant()
  receive(m.bridge_to_main_input_focus_terminal)
  takeLocalControl(true)
  receive(m.bridge_to_main_offer_pending)
  assert.equal(state().remoteView,null)
  takeLocalControl(false)
  grant()
  applyRemoteViewport(m.bridge_to_main_input_next,state().remoteView!.deadline)
  assert.equal(state().remoteView,null)
  assert.equal(state().activeSlotIndex,0)
  grant()
  state().setCameraFocus('deck')
  receive(m.bridge_to_main_active_ended_restore)
  assert.equal(state().cameraFocus,'deck')
  grant()
  receive(m.bridge_to_main_input_focus_terminal)
  stop()
  assert.equal(endRemoteView(),false)
  assert.equal(state().cameraFocus,'deck')
  receive(m.bridge_to_main_offer_pending)
  assert.equal(state().remoteView,null)
})
