const LMS = [
  '*://moodle.scnu.edu.cn/*', '*://*.blackboard.com/*',
  '*://myaberdeen.abdn.ac.uk/*', '*://www.abdn.ac.uk/myaberdeen*',
]
const defaultOrigin = 'http://127.0.0.1:4190'
const registration = 'mattie-course-pages'
export function bridgeOrigin(value = defaultOrigin) {
  let url
  try { url = new URL(value) } catch { throw new Error('Enter a loopback HTTP origin.') }
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use http://127.0.0.1 or http://localhost with the bridge port.')
  }
  return url.origin
}
const isLms = href => {
  try {
    const { protocol, hostname, pathname } = new URL(href)
    return ['http:', 'https:'].includes(protocol) && (hostname === 'moodle.scnu.edu.cn' || hostname === 'blackboard.com' ||
      hostname.endsWith('.blackboard.com') || hostname === 'myaberdeen.abdn.ac.uk' ||
      (hostname === 'www.abdn.ac.uk' && /^\/myaberdeen(?:\/|$)/i.test(pathname)))
  } catch { return false }
}
async function settings() {
  const state = await chrome.storage.local.get({ origin: defaultOrigin, token: '', auto: false })
  return { ...state, origin: bridgeOrigin(state.origin) }
}

function websocketIngest(origin, token, item) {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(origin.replace(/^http:/, 'ws:') + '/ws')
    const id = crypto.randomUUID()
    let authenticated = false
    const finish = (error, result) => {
      clearTimeout(timer)
      sock.onmessage = sock.onerror = sock.onclose = sock.onopen = null
      try { sock.close() } catch { /* already closed */ }
      if (error) reject(new Error(error)); else resolve(result)
    }
    const timer = setTimeout(() => finish('Mattie did not respond. Check the bridge and pairing token.'), 5000)
    sock.onopen = () => sock.send(JSON.stringify({ type: 'ingest.auth', token }))
    sock.onerror = () => finish('Cannot connect to Mattie. Check the loopback address and bridge.')
    sock.onclose = () => finish('Mattie closed the connection. Check the pairing token.')
    sock.onmessage = event => {
      let reply
      try { reply = JSON.parse(event.data) } catch { return finish('Invalid bridge response.') }
      if (reply.type === 'ingest.ready' && !authenticated) {
        authenticated = true
        if (!item) return finish(null, {})
        sock.send(JSON.stringify({ type: 'ingest', id, body: item }))
      } else if (reply.type === 'ingest.result' && reply.id === id && authenticated) {
        if (reply.status >= 200 && reply.status < 300) finish(null, reply.body)
        else finish('Mattie rejected the clip (' + Number(reply.status) + ').')
      } else if (reply.type === 'error' || reply.type === 'ingest.error') finish('Mattie rejected the connection. Check the token.')
    }
  })
}
export async function transmit(config, item) {
  const origin = bridgeOrigin(config.origin)
  if (!config.token) throw new Error('Paste the pairing token from Mattie first.')
  if (new URL(origin).port === '4190') return websocketIngest(origin, config.token, item)
  const route = item ? '/api/ingest' : '/health'
  const res = await fetch(origin + route, {
    method: item ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + config.token, ...(item ? { 'Content-Type': 'application/json' } : {}) },
    body: item ? JSON.stringify(item) : undefined, signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) throw new Error('Mattie returned HTTP ' + res.status + '. Check the bridge and pairing token.')
  const result = await res.json()
  if (!item && !result.ok) throw new Error('Endpoint did not report a healthy Mattie bridge.')
  return result
}

export async function clipKey(item) {
  const fields = [item.source, item.course, item.title, item.url, item.rawDueText, item.body,
    item.attachments?.map(file => [file.name, file.url])]
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fields)))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function sendNew(items, known, send, save) {
  let added = 0
  let duplicates = 0
  const keys = new Set(known)
  for (const item of items.slice(0, 50)) {
    const key = await clipKey(item)
    if (keys.has(key)) { duplicates++; continue }
    const result = await send(item)
    if (result?.duplicate) duplicates++; else added++
    keys.add(key)
    if (keys.size > 2048) keys.delete(keys.values().next().value)
    // Persist successful sends even if a later entry or network request fails.
    await save([...keys])
  }
  return { added, duplicates, total: items.length }
}

async function inspect(tab, kind) {
  if (!tab?.id || !/^https?:\/\//i.test(tab.url || '')) throw new Error('Open a normal web page to clip it.')
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['extractors.js'] })
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async mode => {
      const extractors = globalThis.MattieExtractors
      const href = location.href
      if (mode === 'debug') return extractors.debugSnapshot(document, href)
      const auto = mode === 'auto'
      if (auto && !globalThis.mattieAutoObserver) return { href, items: [] }
      const items = await extractors.waitForItems(document, href, {
        auto,
        selection: auto ? '' : window.getSelection()?.toString() || '',
        signal: auto ? globalThis.mattieAutoObserver?.signal : undefined,
        currentHref: () => location.href,
      })
      return { href, items }
    },
    args: [kind],
  })
  if (kind === 'debug') {
    if (!result) throw new Error('Page changed before the DOM debug was ready.')
    return { snapshot: result }
  }
  if (result?.href !== tab.url || !Array.isArray(result.items)) throw new Error('Page changed before the preview was ready.')
  return { tabId: tab.id, ...result }
}

async function capture(items, config) {
  if (!config.token) throw new Error('Paste the pairing token from Mattie first.')
  const { sentKeys } = await chrome.storage.local.get({ sentKeys: [] })
  return sendNew(items, sentKeys, item => transmit(config, item), sentKeys => chrome.storage.local.set({ sentKeys }))
}

async function setAuto(enabled) {
  const current = await chrome.scripting.getRegisteredContentScripts({ ids: [registration] })
  if (enabled && !(await chrome.permissions.contains({ origins: LMS }))) throw new Error('Course site access was not granted.')
  if (enabled && !current.length) {
    await chrome.scripting.registerContentScripts([{ id: registration, matches: LMS, js: ['auto.js'], runAt: 'document_idle', persistAcrossSessions: true }])
  } else if (!enabled && current.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [registration] })
  }
  await chrome.storage.local.set({ auto: enabled })
  // Registration covers future navigations. Apply this setting to open LMS
  // pages as well, without querying or injecting into any other tabs.
  const tabs = await chrome.tabs.query({ url: LMS })
  await Promise.allSettled(tabs.filter(tab => tab.id && isLms(tab.url)).map(tab => enabled
    ? chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['auto.js'] })
    : chrome.tabs.sendMessage(tab.id, { type: 'auto.stop' })))
}
async function handle(msg, sender, enqueue) {
  if (!msg || sender.id !== chrome.runtime.id) throw new Error('Unknown sender.')
  if (msg.type === 'auto.capture') {
    if (!sender.tab?.id || sender.frameId !== 0 || !isLms(sender.url)) throw new Error('Unknown page.')
    const initial = await settings()
    if (!initial.auto || !initial.token || !isLms(sender.tab.url)) return {}
    const { href, items } = await inspect(sender.tab, 'auto')
    if (!items.length) return {}
    return enqueue(async () => {
      const config = await settings()
      if (config.auto && config.token && (await chrome.tabs.get(sender.tab.id).catch(() => null))?.url === href) return capture(items, config)
      return {}
    })
  }
  if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('Open the extension popup to change settings.')
  if (msg.type === 'preview' || msg.type === 'debug') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return inspect(tab, msg.type)
  }
  return enqueue(async () => {
    if (msg.type === 'clip') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      const preview = msg.preview
      if (!tab?.id || tab.id !== preview?.tabId || tab.url !== preview.href || !Array.isArray(preview.items)) {
        throw new Error('The page changed. Reopen the popup to review a new preview.')
      }
      return capture(preview.items, await settings())
    }
    if (msg.type === 'save') {
      const origin = bridgeOrigin(msg.origin)
      const old = await settings()
      const token = String(msg.token || '').trim()
      if (token.length > 4096) throw new Error('Pairing token is too long.')
      await chrome.storage.local.set({ origin, token, ...(old.origin !== origin || old.token !== token ? { sentKeys: [] } : {}) })
      return {}
    }
    if (msg.type === 'auto') { await setAuto(msg.enabled === true); return {} }
    if (msg.type === 'check') { await transmit(await settings()); return {} }
    throw new Error('Unknown action.')
  })
}
if (globalThis.chrome?.runtime?.onMessage) {
  const protectedStorage = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  // Serialize updates across tabs, so concurrent captures cannot lose dedup keys.
  let tail = protectedStorage
  function enqueue(run) {
    const current = tail.then(run)
    tail = current.catch(() => {})
    return current
  }
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    const current = protectedStorage.then(() => handle(msg, sender, enqueue))
    current.then(value => respond({ ok: true, ...value }), error => respond({ ok: false, error: error.message }))
    return true
  })
}
