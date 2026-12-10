import { useEffect, useRef, useState } from 'react'
import { formatFocusCountdown } from '../core/focusState'
import { drawMiniCat, miniCatSize } from './miniCatCanvas'
import { peripheralPostures, type PeripheralState } from './peripheralState'
import './peripheral.css'

interface PeripheralStripProps {
  state: PeripheralState
  onCycle(): Promise<void>
  onExpand(): void | Promise<void>
  onDrag?(): Promise<void>
  preview?: boolean
}

export default function PeripheralStrip({ state, onCycle, onExpand, onDrag, preview }: PeripheralStripProps) {
  const screen = useRef<HTMLCanvasElement>(null)
  const expand = useRef<HTMLButtonElement>(null)
  const [now, setNow] = useState(Date.now)
  const [error, setError] = useState('')
  const { posture, cat, lights, overflow, headline, breakthrough, focusEndsAt, focusRemainingSec } = state
  const descriptor = peripheralPostures[posture]

  useEffect(() => {
    const context = screen.current?.getContext('2d', { alpha: false })
    if (!context) return
    context.imageSmoothingEnabled = false
    drawMiniCat(context, cat)
  }, [cat])
  useEffect(() => {
    if (focusEndsAt === undefined) return
    const tick = () => setNow(Date.now())
    tick()
    const timer = window.setInterval(tick, 1_000)
    return () => window.clearInterval(timer)
  }, [focusEndsAt])
  useEffect(() => {
    if (preview) expand.current?.focus({ preventScroll: true })
  }, [preview])

  const remaining = focusEndsAt === undefined ? focusRemainingSec : (focusEndsAt - now) / 1_000
  const text = error || headline + (remaining === undefined ? '' : ' ' + formatFocusCountdown(remaining))
  async function operate(task: () => void | Promise<void>, errorMessage: string) {
    setError('')
    try { await task() } catch { setError(errorMessage) }
  }

  return <section className="peripheral-strip" aria-label="Peripheral Strip" data-breakthrough={breakthrough}
    data-posture={posture} onPointerDown={event => {
      if (onDrag && event.button === 0 && event.target instanceof Element && !event.target.closest('button')) {
        void onDrag().catch(() => {})
      }
    }}>
    <canvas ref={screen} className="peripheral-oled" data-mode={cat} aria-label={'Pixel cat · ' + cat}
      role="img" width={miniCatSize.width} height={miniCatSize.height} />
    <div className="peripheral-status">
      <div className="peripheral-pipes" aria-label="Agent slots" role="group">
        {lights.map((light, index) => <span className="peripheral-pipe" data-light={light} key={index}
          title={'Slot ' + (index + 1) + ' · ' + light}><i aria-hidden="true" />{'0' + (index + 1)}</span>)}
        {overflow > 0 && <span className="peripheral-overflow" title={overflow + ' more sessions'}>+{overflow}</span>}
      </div>
      <div className="peripheral-whisper" title={text}>{text}</div>
    </div>
    <div className="peripheral-controls">
      <button type="button" className="peripheral-posture" aria-label={descriptor.label + ' · Cycle attention posture'}
        title={descriptor.label + ' · Cycle posture'} onClick={() => void operate(onCycle, 'Posture unavailable')}>{descriptor.key}</button>
      <button type="button" className="peripheral-expand" ref={expand} aria-label="Open Full 3D Desk" title="Open Full 3D Desk"
        onClick={() => void operate(onExpand, 'Could not open desk')}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 9 9 3M4 3h5v5" stroke="currentColor" strokeWidth="1.15" strokeLinecap="square" />
        </svg>
      </button>
    </div>
  </section>
}
