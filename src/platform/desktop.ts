import { cyclePeripheralPosture, getPeripheralState, useDeskStore } from '../core/deskStore'
import { canSurfaceApproval } from '../core/attention/attentionStatus'

export { enterPeripheralMode, expandFromPeripheral, togglePeripheralStrip } from './peripheral'

export function isDesktopRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

const defaultVoiceHotkey = 'Alt+Space'
let pendingVoiceShortcut: Promise<void> = Promise.resolve()
const trayKey = 'mattie.minimizeToTray'

export type DesktopRuntimeStatus = {
  bridge: 'managed' | 'external' | 'starting' | 'offline'
  bridgePort: number
  minimizeToTray: boolean
}

export async function getDesktopRuntimeStatus(): Promise<DesktopRuntimeStatus | null> {
  if (!isDesktopRuntime()) return null
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<DesktopRuntimeStatus>('get_desktop_runtime_status')
}

export async function setTrayBehavior(minimizeToTray: boolean): Promise<void> {
  if (!isDesktopRuntime()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('set_tray_behavior', { minimizeToTray })
  try { localStorage.setItem(trayKey, String(minimizeToTray)) } catch { /* Webview storage may be unavailable. */ }
}

/** Synchronize the one native binding, or listen inside an ordinary browser window. */
export function installVoiceShortcut(toggle: () => void, hotkey = defaultVoiceHotkey, enabled = true): () => void {
  if (typeof window === 'undefined') return () => {}
  if (isDesktopRuntime()) {
    let disposed = false
    let release: (() => void) | undefined
    async function bind() {
      if (disposed) return
      if (enabled) {
        const { listen } = await import('@tauri-apps/api/event')
        if (disposed) return
        const off = await listen('mattie://voice-toggle', () => { if (!disposed) toggle() },
          { target: { kind: 'WebviewWindow', label: 'main' } })
        if (disposed) { off(); return }
        release = off
      }
      const { invoke } = await import('@tauri-apps/api/core')
      if (!disposed) await invoke('set_voice_hotkey', { hotkey: enabled ? hotkey : null })
    }
    pendingVoiceShortcut = pendingVoiceShortcut.then(bind).catch(error => {
      if (!disposed) console.warn('Mattie voice shortcut:', error)
    })
    return () => { disposed = true; release?.() }
  }
  if (!enabled) return () => {}
  const keys = hotkey.toLowerCase().split('+').map(key => key.trim())
  const key = keys.pop()
  const modifiers = new Set(keys)
  const commandOrControl = modifiers.has('commandorcontrol') || modifiers.has('cmdorctrl')
  const mac = /Mac|iPhone|iPad/.test(window.navigator?.platform ?? '')
  const alt = modifiers.has('alt') || modifiers.has('option')
  const shift = modifiers.has('shift')
  const control = modifiers.has('control') || modifiers.has('ctrl') || (commandOrControl && !mac)
  const meta = modifiers.has('meta') || modifiers.has('super') || modifiers.has('command') || modifiers.has('cmd') || (commandOrControl && mac)
  if (!(alt || shift || control || meta) || !key) return () => {}
  const allowed = ['alt', 'option', 'shift', 'control', 'ctrl', 'meta', 'super', 'command', 'cmd', 'commandorcontrol', 'cmdorctrl']
  if ([...modifiers].some(modifier => !allowed.includes(modifier))) return () => {}
  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.repeat || event.isComposing ||
      event.altKey !== alt || event.shiftKey !== shift || event.ctrlKey !== control || event.metaKey !== meta) return
    const target = event.composedPath()[0] as Element | undefined
    if (target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return
    const code = event.code.toLowerCase()
    const translatedKey = event.key === ' ' ? 'space' : event.key.toLowerCase()
    if (key !== code && key !== code.replace(/^(key|digit)/, '') && key !== translatedKey) return
    event.preventDefault()
    toggle()
  }
  window.addEventListener('keydown', onKeyDown)
  return () => window.removeEventListener('keydown', onKeyDown)
}

export async function chooseTargetDirectory(): Promise<string | null> {
  if (!isDesktopRuntime()) return null
  const { open } = await import('@tauri-apps/plugin-dialog')
  return open({ directory: true, multiple: false, title: 'Choose an existing workspace' })
}

// Tray, keyboard and popover actions share one queue. A preference is committed
// only after the corresponding native operation succeeds.
let pendingWindowChange: Promise<void> = Promise.resolve()
function changeWindow(operation: () => Promise<void>): Promise<void> {
  if (!isDesktopRuntime()) return Promise.resolve()
  const result = pendingWindowChange.then(operation)
  pendingWindowChange = result.catch(() => {})
  return result
}

async function applyPin(enabled: boolean) {
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().setAlwaysOnTop(enabled)
  useDeskStore.getState().setAlwaysOnTop(enabled)
}

async function applySize(enabled: boolean) {
  const { getCurrentWindow, LogicalSize } = await import('@tauri-apps/api/window')
  const size = enabled ? new LogicalSize(440, 320) : new LogicalSize(1120, 720)
  await getCurrentWindow().setSize(size)
  const desk = useDeskStore.getState()
  if (enabled) desk.setCameraFocus('overview')
  desk.setCompactMode(enabled)
}

export const setAlwaysOnTop = (enabled: boolean) => changeWindow(() => applyPin(enabled))
export const setCompactMode = (enabled: boolean) => changeWindow(() => applySize(enabled))
export const toggleAlwaysOnTop = () => changeWindow(() => applyPin(!useDeskStore.getState().alwaysOnTop))
export const toggleCompactMode = () => changeWindow(() => applySize(!useDeskStore.getState().compactMode))

export async function setNotificationsEnabled(enabled: boolean): Promise<void> {
  if (!isDesktopRuntime()) return
  if (enabled) {
    const notifications = await import('@tauri-apps/plugin-notification')
    const granted = await notifications.isPermissionGranted() || await notifications.requestPermission() === 'granted'
    if (!granted) {
      useDeskStore.getState().setNotificationsEnabled(false)
      throw new Error('Allow Mattie notifications in your system settings.')
    }
  }
  useDeskStore.getState().setNotificationsEnabled(enabled)
}

function shouldNotify() {
  const desk = useDeskStore.getState()
  return isDesktopRuntime() && desk.notificationsEnabled && !desk.peripheralMode
    && (document.hidden || !document.hasFocus())
}

export async function notifyApprovalNeeded(slotName: string, summary: string): Promise<void> {
  if (!shouldNotify()) return
  const notifications = await import('@tauri-apps/plugin-notification')
  if (await notifications.isPermissionGranted() && shouldNotify()) {
    notifications.sendNotification({ title: slotName + ' needs approval', body: summary })
  }
}

function installPeripheralIntegration(report: (error: unknown) => void): () => void {
  let disposed = false
  const release: (() => void)[] = []
  async function bind() {
    const { listen, emitTo } = await import('@tauri-apps/api/event')
    if (disposed) return
    const main = { kind: 'WebviewWindow', label: 'main' } as const
    const target = { kind: 'WebviewWindow', label: 'peripheral' } as const
    let stripReady = false
    let nativeModeReceived = false
    let previous = ''
    let publishing: Promise<void> = Promise.resolve()
    const publish = (force = false) => {
      const state = useDeskStore.getState()
      if (disposed || !stripReady || (!state.peripheralMode && !force)) return
      const snapshot = getPeripheralState(state)
      const serialized = JSON.stringify(snapshot)
      if (!force && serialized === previous) return
      previous = serialized
      publishing = publishing.then(() => {
        if (!disposed && serialized === previous) return emitTo(target, 'mattie://peripheral-state', snapshot)
      }).catch(report)
    }
    async function bindEvent<T>(event: string, callback: (payload: T) => void) {
      const unlisten = await listen<T>(event, ({ payload }) => { if (!disposed) callback(payload) }, { target: main })
      if (disposed) unlisten()
      else release.push(unlisten)
    }
    await Promise.all([
      bindEvent<boolean>('mattie://stage-hibernated', active => {
        if (typeof active !== 'boolean') return
        nativeModeReceived = true
        useDeskStore.getState().setPeripheralMode(active)
        publish()
      }),
      bindEvent('mattie://peripheral-ready', () => {
        stripReady = true
        publish(true)
      }),
      bindEvent('mattie://peripheral-cycle', () => {
        if (useDeskStore.getState().peripheralMode) void cyclePeripheralPosture().catch(report)
      }),
    ])
    if (disposed) return
    release.push(useDeskStore.subscribe(() => publish()))
    const { invoke } = await import('@tauri-apps/api/core')
    if (disposed) return
    const mode = await invoke<{ active: boolean; stripReady: boolean }>('get_peripheral_mode')
    if (disposed) return
    stripReady ||= mode.stripReady
    if (!nativeModeReceived) useDeskStore.getState().setPeripheralMode(mode.active)
    publish()
  }
  void bind().catch(report)
  return () => { disposed = true; for (const cancel of release) cancel() }
}

export function installDesktopIntegration(): () => void {
  if (!isDesktopRuntime()) return () => {}
  let disposed = false
  const unlisteners: (() => void)[] = []
  const report = (error: unknown) => { if (!disposed) console.warn('Mattie desktop:', error) }
  const releasePeripheral = installPeripheralIntegration(report)
  const saved = useDeskStore.getState()
  try {
    if (localStorage.getItem(trayKey) === 'false') void setTrayBehavior(false).catch(report)
  } catch { /* Default to closing to the tray. */ }
  if (saved.alwaysOnTop) void setAlwaysOnTop(true).catch(error => {
    if (!disposed) saved.setAlwaysOnTop(false)
    report(error)
  })
  if (saved.compactMode) void setCompactMode(true).catch(error => {
    if (!disposed) saved.setCompactMode(false)
    report(error)
  })

  async function bindTray() {
    // Match the WebviewWindow target used by emit_to in the native tray.
    const { listen } = await import('@tauri-apps/api/event')
    if (disposed) return
    const actions = {
      'mattie://toggle-compact': toggleCompactMode,
      'mattie://toggle-pin': toggleAlwaysOnTop,
      'mattie://focus-start': async () => {
        const desk = useDeskStore.getState()
        if (desk.focus.phase === 'idle') await desk.startFocus({ durationSec: 1500 })
      },
    }
    for (const [event, toggle] of Object.entries(actions)) {
      const off = await listen(event, () => { if (!disposed) void toggle().catch(report) },
        { target: { kind: 'WebviewWindow', label: 'main' } })
      if (disposed) { off(); return }
      unlisteners.push(off)
    }
  }
  void bindTray().catch(report)

  // A reconnect may replay a pending request. Notify once per request, including
  // when two slots are waiting at the same time.
  const announced = new Set<string>()
  const unsubscribe = useDeskStore.subscribe((desk, previous) => {
    if (desk.dataSource !== previous.dataSource) announced.clear()
    if (desk.logicalSessions === previous.logicalSessions && desk.focus === previous.focus &&
        desk.attentionContract === previous.attentionContract) return
    if (!shouldNotify()) return
    const now = Date.now()
    for (const slot of desk.logicalSessions) {
      const approval = slot.pendingApproval
      if (!approval) continue
      const key = slot.id + '/' + approval.id
      if (announced.has(key) || !canSurfaceApproval(slot, desk.focus, now, desk.attentionContract)) continue
      announced.add(key)
      if (announced.size > 1_000) announced.delete(announced.values().next().value!)
      void notifyApprovalNeeded(slot.name, approval.summary).catch(report)
    }
  })
  return () => {
    disposed = true
    releasePeripheral()
    unsubscribe()
    for (const off of unlisteners) off()
  }
}
