const stateEvent = 'mattie://peripheral-state'

async function peripheralCommand(command: string): Promise<void> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke(command)
}

export const enterPeripheralMode = () => peripheralCommand('enter_peripheral_mode')
export const expandFromPeripheral = () => peripheralCommand('expand_from_peripheral')
export const togglePeripheralStrip = () => peripheralCommand('toggle_peripheral_strip')
export const cycleNativePeripheralPosture = () => peripheralCommand('cycle_peripheral_posture')

export async function startNativePeripheralDragging(): Promise<void> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().startDragging()
}

export function listenPeripheralState<T>(onState: (state: T) => void): () => void {
  let disposed = false
  let release: (() => void) | undefined
  void import('@tauri-apps/api/event').then(async ({ listen }) => {
    if (disposed) return
    const unlisten = await listen<T>(stateEvent, ({ payload }) => { if (!disposed) onState(payload) }, {
      target: { kind: 'WebviewWindow', label: 'peripheral' },
    })
    if (disposed) { unlisten(); return }
    release = unlisten
    await peripheralCommand('request_peripheral_state')
  }).catch(error => {
    if (!disposed) console.warn('Mattie peripheral strip:', error)
  })
  return () => { disposed = true; release?.() }
}
