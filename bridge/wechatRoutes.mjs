import { RequestError } from './slotManager.mjs'

export const wechatPath = path => /^\/api\/wechat(?:\/|\?|$)/.test(path)

export async function routeWechat(method, path, payload, getRelay) {
  const { pathname } = new URL(path, 'http://127.0.0.1')
  if (payload != null && (typeof payload !== 'object' || Array.isArray(payload))) {
    throw new RequestError(400, 'Expected a JSON object.')
  }
  switch (method + ' ' + pathname) {
    case 'GET /api/wechat/status':
      return (await getRelay()).status()
    case 'POST /api/wechat/login/start':
      return (await getRelay()).startLogin()
    case 'GET /api/wechat/login/status':
      return (await getRelay()).loginStatus()
    case 'POST /api/wechat/disconnect':
      return (await getRelay()).disconnect()
    case 'POST /api/wechat/test':
      return (await getRelay()).sendTest()
    case 'PATCH /api/wechat/settings':
      return (await getRelay()).patchSettings(payload ?? {})
    default:
      throw new RequestError(404, 'Unknown WeChat endpoint.')
  }
}

export function wechatReport({ title, body, source, reportId }) {
  const category = source === 'daily_plan' ? 'daily_plan' :
    source === 'daily-briefing' ? 'briefing' :
    source === 'ddl_guardian' && /:(?:h24|h3|complete)$/.test(reportId) ? 'ddl' : null
  if (!category) return null
  const detail = body.split(/\r?\n/).map(line => line.replace(/^\s*#{1,6}\s+/, '').trim()).filter(Boolean).slice(0, 12)
  return { category, text: [title, ...detail].join('\n').slice(0, 1600) }
}

export function wechatDeskSummary(command, plan, { deadlines, slots }) {
  const verb = String(command).trim().toLowerCase()
  const showSlots = ['status', '状态'].includes(verb)
  const showPlan = showSlots || ['today', '今天'].includes(verb)
  const showDDL = showSlots || ['ddl', '截止'].includes(verb)
  const planReady = plan && plan.status !== 'draft'
  const local = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: plan?.timeZone })
  const blockLines = !planReady ? [] : plan.blocks.filter(block => block.status !== 'skipped').slice(0, 6).map(block =>
    local.format(new Date(block.startAt))+'–'+local.format(new Date(block.endAt))+' '+block.title)
  const locale = new Intl.DateTimeFormat('en-GB', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    timeZone: plan?.timeZone })
  const dueLines = deadlines.slice(0, 4).map(todo => todo.title+' · '+locale.format(new Date(todo.dueAt)))
  return [
    ...(showPlan ? ['Today’s plan', ...(blockLines.length ? blockLines : ['No confirmed time blocks.'])] : []),
    ...(showDDL ? ['Upcoming deadlines', ...(dueLines.length ? dueLines : ['No upcoming active deadlines.'])] : []),
    ...(showSlots ? ['Desk', ...(slots.length ? slots.map(slot => slot.name+' · '+slot.status) : ['All slots idle.'])] : []),
  ].join('\n').slice(0, 1800)
}
