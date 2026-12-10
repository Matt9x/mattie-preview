import { useShallow } from 'zustand/react/shallow'
import { useShowcasePresentation } from '../core/adapters/showcasePresentation'
import { cyclePeripheralPosture, getPeripheralState, useDeskStore } from '../core/deskStore'
import PeripheralStrip from './PeripheralStrip'

export default function PeripheralPreview({ onExpand }: { onExpand(): void }) {
  useShowcasePresentation(state => state.act)
  const desk = useDeskStore(useShallow(state => ({
    slots: state.slots, logicalSessions: state.logicalSessions, focus: state.focus, oledNow: state.oledNow,
    briefingSince: state.briefingSince, dataSource: state.dataSource, attentionContract: state.attentionContract,
    peripheralShowcasePosture: state.peripheralShowcasePosture,
  })))
  return <div className="peripheral-preview-veil" aria-label="Peripheral Strip preview">
    <span className="peripheral-sleep-label" role="status">3D WebGL hibernated · ~0% GPU</span>
    <PeripheralStrip state={getPeripheralState(desk)} onCycle={cyclePeripheralPosture} onExpand={onExpand} preview />
  </div>
}
