import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDeskStore } from '../core/deskStore'
import { isDesktopRuntime } from '../platform/desktop'
import type { WeChatStatus } from './wechatTypes'
import './wechatRenewal.css'

const title = 'WeChat ClawBot session expired'
const body = 'Send any message in WeChat to renew.'
let announced: { endpoint: string; dismissed: boolean } | undefined

function backgroundNotificationsEnabled() {
  return isDesktopRuntime() && useDeskStore.getState().notificationsEnabled &&
    (document.hidden || !document.hasFocus())
}

async function notify() {
  if (!backgroundNotificationsEnabled()) return
  const notifications = await import('@tauri-apps/plugin-notification')
  if (await notifications.isPermissionGranted() && backgroundNotificationsEnabled()) {
    notifications.sendNotification({ title, body })
  }
}

export default function WeChatRenewal({ endpoint, status }: { endpoint: string; status: WeChatStatus }) {
  const expired = status.enabled && status.status === 'token_expired'
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!expired) {
      if (announced?.endpoint === endpoint) announced = undefined
      setOpen(false)
      return
    }
    if (announced?.endpoint !== endpoint) {
      announced = { endpoint, dismissed: false }
      void notify().catch(() => {})
    }
    setOpen(!announced.dismissed)
  }, [endpoint, expired])
  if (!open || !expired) return null
  // The drawer can shift the normal HUD and the compact HUD uses the same host.
  const hud = document.querySelector('.mattie-hud')
  return hud && createPortal(<aside className="hud-wechat-alert hud-panel" role="status" aria-label="WeChat renewal">
    <div><strong>{title}</strong><p>{body}</p></div>
    <button type="button" onClick={() => {
      if (announced?.endpoint === endpoint) announced.dismissed = true
      setOpen(false)
    }} aria-label="Dismiss WeChat renewal">×</button>
  </aside>, hud)
}
