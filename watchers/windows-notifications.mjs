import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const trim = (s, limit) => typeof s === 'string' ? s.trim().slice(0, limit) : ''
const lower = s => s.normalize('NFKC').toLowerCase()
const permissionSettings = 'Open Settings > Privacy & security > Notifications (Windows 11) or Settings > Privacy > Notifications (Windows 10). ' +
  'Press Win+R and enter ms-settings:privacy-notifications to open the page directly. Turn on Notification access and Let apps access your notifications, ' +
  'then allow the listener if it is listed.'
const worker = fileURLToPath(new URL('./windows-notifications.ps1', import.meta.url))

function filterMatch(item, filters) {
  const app = lower(trim(item.appName, 500))
  const text = lower(trim(item.title, 240) + '\n' + trim(item.body, 4000))
  const values = value => Array.isArray(value) ? value.map(s => lower(trim(s, 500))).filter(Boolean) : []
  if (values(filters?.apps).includes(app)) return 'app'
  if (values(filters?.keywords).some(word => text.includes(word))) return 'keyword'
}

export function matchesFilter(item, filters) {
  return Boolean(filterMatch(item, filters))
}

export function createObserver() {
  const known = new Set()
  const pending = new Map()
  return {
    accept(item, filters) {
      if (!item || !item.id || !item.timestamp || !matchesFilter(item, filters)) return
      const key = createHash('sha256').update(JSON.stringify([item.appName, item.id, item.timestamp])).digest('hex')
      if (known.has(key)) return
      known.add(key)
      while (known.size > 8192) known.delete(known.values().next().value)
      const appName = trim(item.appName, 160)
      const title = trim(item.title, 240) || appName
      if (!title) return
      pending.set(key, { appName, title, body: trim(item.body, 4000), timestamp: item.timestamp })
      if (pending.size > 256) pending.delete(pending.keys().next().value)
    },
    async flush(filters, send) {
      if (!filters) return
      for (const [key, item] of pending) {
        if (matchesFilter(item, filters) && !await send({ source: 'win-notification', title: item.title,
          course: item.appName, body: item.body, capturedAt: item.timestamp })) break
        pending.delete(key)
      }
    },
  }
}

export function loopback(value) {
  const url = new URL(value)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('MATTIE_BRIDGE_URL must be a loopback HTTP origin.')
  }
  return url.origin
}

function json(origin, route, token, data) {
  return new Promise(resolve => {
    const body = data && Buffer.from(JSON.stringify(data))
    const headers = body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}
    if (token) headers.Authorization = 'Bearer ' + token
    const req = request(origin + route, { method: body ? 'POST' : 'GET', headers, agent: false }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); resolve(); return }
      const chunks = []
      let size = 0
      res.on('data', chunk => { size += chunk.length; if (size <= 64 * 1024) chunks.push(chunk); else res.destroy() })
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks))) } catch { resolve() } })
      res.on('error', () => resolve())
      res.on('aborted', () => resolve())
    })
    const timer = setTimeout(() => req.destroy(), 2000)
    req.on('close', () => clearTimeout(timer))
    req.on('error', () => resolve())
    req.end(body)
  })
}

function startPowerShell(start, env, args) {
  const exe = path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return start(exe, ['-NoProfile', '-NonInteractive', '-STA', '-File', worker, ...args],
    { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
}

export async function checkNotificationAccess({ platform = process.platform, env = process.env, start = spawn, timeoutMs = 5000 } = {}) {
  const unavailable = detail => ({ status: 'Unavailable', detail })
  if (platform !== 'win32') return unavailable('Windows PowerShell 5.1 is required.')
  return new Promise(resolve => {
    const launchError = 'Could not start Windows PowerShell 5.1.'
    let child
    try { child = startPowerShell(start, env, ['-Doctor']) }
    catch { resolve(unavailable(launchError)); return }
    let status = '', diagnostic = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      resolve(unavailable('The WinRT permission probe timed out.'))
    }, timeoutMs)
    const finish = result => { clearTimeout(timer); resolve(result) }
    child.stdout.setEncoding('utf8').on('data', chunk => { status = (status + chunk).slice(0, 64) })
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2048) })
    child.on('error', () => finish(unavailable(launchError)))
    child.once('close', code => {
      status = status.trim()
      if (code === 0 && status === 'Allowed') {
        finish({ status: 'Allowed', detail: 'The WinRT listener has notification access.' })
      } else if (code === 3 && status === 'Denied') {
        finish({ status: 'Denied', detail: permissionSettings })
      } else if (code === 4 && status === 'Unspecified') {
        finish(unavailable('Windows has no consent decision. Run the watcher with --request-access to request access.'))
      } else if (/AuthorizationManager|PSSecurityException|UnauthorizedAccess/i.test(diagnostic)) {
        finish(unavailable('Windows PowerShell could not authorize the watcher script. Check the local script execution policy and environment restrictions.'))
      } else {
        finish(unavailable('The WinRT listener did not return a permission status. Check Windows PowerShell 5.1 and listener availability.'))
      }
    })
  })
}

async function* notificationEvents(stream) {
  stream.setEncoding('utf8')
  let partial = '', oversized = false
  for await (const chunk of stream) {
    for (let offset = 0; offset < chunk.length;) {
      const end = chunk.indexOf('\n', offset)
      const segment = chunk.slice(offset, end < 0 ? undefined : end)
      if (partial.length + segment.length > 64 * 1024) oversized = true
      if (!oversized) partial += segment
      if (end < 0) break
      if (!oversized) {
        let event
        try { event = JSON.parse(partial) } catch { /* Ignore malformed records. */ }
        if (event?.id && event.timestamp) yield event
      }
      partial = ''
      oversized = false
      offset = end + 1
    }
  }
}

function formatToast(event, filters) {
  const app = JSON.stringify(trim(event.appName, 160) || 'Unknown app')
  const title = JSON.stringify(trim(event.title, 240) || 'No title')
  const match = filterMatch(event, filters)
  const reason = !filters ? 'Unknown — Mattie filters unavailable' :
    match ? 'Matched — ' + (match === 'app' ? 'allowed app' : 'title or body keyword') :
    'Filtered — no allowed app or keyword matched'
  return `${app} · ${title} · ${reason}`.replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
}

export async function runWindowsNotificationWatcher({ args = process.argv.slice(2), platform = process.platform,
  env = process.env, start = spawn, requestJson = json, print = console.log, warn = console.error } = {}) {
  if (args.includes('--help')) {
    print('Poll Windows notifications every 3 seconds. Set allowed apps or keywords in Mattie first.\n' +
      '--dry-run       Print new toast titles and filter reasons locally. Press Ctrl+C to stop.\n' +
      '--doctor        Check Windows notification access once.\n' +
      '--request-access  Request first-time Windows consent.\n' +
      'MATTIE_BRIDGE_URL defaults to http://127.0.0.1:4190. Optional MATTIE_INGEST_TOKEN.')
    return 0
  }
  if (args.includes('--doctor')) {
    const { status, detail } = await checkNotificationAccess({ platform, env, start })
    const report = `Windows notification access · ${status}\n${detail}`
    if (status === 'Allowed') { print(report); return 0 }
    warn(report)
    return status === 'Denied' ? 3 : 4
  }
  if (platform !== 'win32') throw new Error('This watcher needs Windows and Windows PowerShell 5.1.')
  const dryRun = args.includes('--dry-run')
  const origin = loopback(env.MATTIE_BRIDGE_URL || 'http://127.0.0.1:4190')
  const child = startPowerShell(start, env, args.includes('--request-access') ? ['-RequestAccess'] : [])
  let denied = false
  let partialError = ''
  child.stderr.setEncoding('utf8').on('data', chunk => {
    const output = partialError + chunk
    denied ||= /Windows notification access: Denied/i.test(output)
    partialError = output.slice(-64)
  })
  const ended = new Promise(resolve => {
    child.on('error', () => resolve(4))
    child.once('close', code => resolve(code ?? 0))
  })
  const stop = () => child.kill()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const observer = dryRun ? undefined : createObserver()
  let filters
  let active
  let warned = false
  function refresh() {
    if (active) return active
    active = (async () => {
      const response = await requestJson(origin, '/api/notification-filters')
      filters = Array.isArray(response?.apps) || Array.isArray(response?.keywords) ? response : undefined
      if (!filters && !warned) warn(dryRun ? 'Mattie filters unavailable. Filter results will be unknown.' :
        'Mattie filters unavailable. Notification intake is paused.')
      warned = !filters
      await observer?.flush(filters, data => requestJson(origin, '/api/ingest', env.MATTIE_INGEST_TOKEN, data))
    })().finally(() => { active = undefined })
    return active
  }
  let timer
  try {
    await refresh()
    timer = setInterval(refresh, 3000)
    for await (const event of notificationEvents(child.stdout)) {
      if (dryRun) print(formatToast(event, filters))
      else observer.accept(event, filters)
    }
    const code = await ended
    if (code === 3 || code === 4) {
      if (code === 3 && denied) throw new Error('Windows denied access. ' + permissionSettings)
      throw new Error('Windows notification access is unavailable. For first-time consent rerun with --request-access. ' +
        'Some Windows policies or unpackaged hosts cannot grant listener access.')
    }
    if (code) throw new Error('PowerShell exited early. Check local script execution policy and listener availability.')
    return 0
  } finally {
    clearInterval(timer)
    if (active) await active
    stop()
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runWindowsNotificationWatcher().then(code => { process.exitCode = code })
    .catch(err => { console.error(err.message); process.exitCode = 1 })
}
