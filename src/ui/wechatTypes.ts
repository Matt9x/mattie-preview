export type WeChatConnection = 'disconnected' | 'qr_pending' | 'connected' | 'token_expired' | 'error'
export type WeChatPushSetting = 'pushBriefing' | 'pushDdl' | 'pushWeeklyReview' | 'pushApprovals'
type MissedNotification = { id: string; category: string; summary: string; createdAt: number }

export type WeChatStatus = Record<WeChatPushSetting, boolean> & {
  status: WeChatConnection
  enabled: boolean
  baseUrl: string
  boundUserHint: string | null
  tokenFreshness: 'active' | 'expired' | 'missing'
  expiresInMs: number | null
  lastInboundAt: number | null
  lastOutboundAt: number | null
  missedNotifications: MissedNotification[]
  activeRemoteApprovalCount: number
}

export type WeChatQr = {
  status?: 'waiting' | 'scanned' | 'confirmed' | 'expired'
  qrSessionId?: string
  qrUrl?: string
  qrImageDataUrl?: string
  expiresAt?: number
  message?: string
}

const statuses = ['disconnected', 'qr_pending', 'connected', 'token_expired', 'error'] as const
const timeValue = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/** Read only the public fields, even when a bridge returns extra properties. */
export function readWeChatStatus(value: unknown): WeChatStatus | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as Record<string, unknown>
  const status = statuses.find(candidate => candidate === row.status)
  if (!status || typeof row.enabled !== 'boolean') return
  const missedNotifications = (Array.isArray(row.missedNotifications) ? row.missedNotifications : []).slice(-10).flatMap(raw => {
    const createdAt = timeValue(raw?.createdAt)
    if (typeof raw?.id !== 'string' || typeof raw?.category !== 'string' || typeof raw?.summary !== 'string' || createdAt === null) return []
    return [{ id: raw.id, category: raw.category, summary: raw.summary, createdAt }]
  })
  return {
    status, enabled: row.enabled, missedNotifications,
    baseUrl: typeof row.baseUrl === 'string' ? row.baseUrl : '',
    boundUserHint: typeof row.boundUserHint === 'string' ? row.boundUserHint : null,
    tokenFreshness: row.tokenFreshness === 'active' || row.tokenFreshness === 'expired' ? row.tokenFreshness : 'missing',
    expiresInMs: timeValue(row.expiresInMs), lastInboundAt: timeValue(row.lastInboundAt), lastOutboundAt: timeValue(row.lastOutboundAt),
    activeRemoteApprovalCount: timeValue(row.activeRemoteApprovalCount) ?? 0,
    pushBriefing: row.pushBriefing === true, pushDdl: row.pushDdl === true,
    pushWeeklyReview: row.pushWeeklyReview === true, pushApprovals: row.pushApprovals === true,
  }
}

export function readWeChatQr(value: unknown): WeChatQr | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as Record<string, unknown>
  const status = (['waiting', 'scanned', 'confirmed', 'expired'] as const).find(candidate => candidate === row.status)
  if (!status) return
  return {
    status,
    qrSessionId: typeof row.qrSessionId === 'string' && row.qrSessionId.length <= 128 ? row.qrSessionId : undefined,
    qrUrl: typeof row.qrUrl === 'string' && row.qrUrl.length <= 4096 ? row.qrUrl : undefined,
    qrImageDataUrl: typeof row.qrImageDataUrl === 'string' && row.qrImageDataUrl.length <= 512 * 1024 ?
      row.qrImageDataUrl : undefined,
    expiresAt: timeValue(row.expiresAt) ?? undefined,
    message: typeof row.message === 'string' && row.message.length <= 300 ? row.message : undefined,
  }
}
