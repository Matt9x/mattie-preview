import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { cycleNativePeripheralPosture, expandFromPeripheral, listenPeripheralState,
  startNativePeripheralDragging } from '../platform/peripheral'
import PeripheralStrip from './PeripheralStrip'
import { peripheralPostures, standbyPeripheralState, type PeripheralState } from './peripheralState'

const native = '__TAURI_INTERNALS__' in window

function PeripheralWindow() {
  const [state, setState] = useState(standbyPeripheralState)
  useEffect(() => native ? listenPeripheralState<PeripheralState>(setState) : undefined, [])
  const cycle = async () => {
    if (native) await cycleNativePeripheralPosture()
    else setState(previous => {
      const next = peripheralPostures[previous.posture].next
      return { ...previous, posture: next, headline: peripheralPostures[next].label + ' · Standing by' }
    })
  }
  const expand = () => native ? expandFromPeripheral() : window.location.assign('./')
  return <PeripheralStrip state={state} onCycle={cycle} onExpand={expand}
    onDrag={native ? startNativePeripheralDragging : undefined} />
}

createRoot(document.getElementById('root')!).render(<PeripheralWindow />)
