(() => {
  if (globalThis.mattieAutoObserver) return
  let timer, running, pending = false
  let enabled = true
  async function scan() {
    timer = undefined
    if (!enabled) return
    if (running) { pending = true; return }
    running = new AbortController()
    try { await chrome.runtime.sendMessage({ type: 'auto.capture' }) } catch { /* extension unloaded */ }
    finally {
      running = undefined
      if (pending) { pending = false; schedule() }
    }
  }
  function schedule() { if (enabled && !timer) timer = setTimeout(scan, 160) }
  function onRoute() { running?.abort(); schedule() }
  function onFrameLoad(event) { if (event.target.localName === 'iframe') schedule() }
  function onVisible() { if (!document.hidden) schedule() }
  function onPageHide(event) {
    running?.abort()
    clearTimeout(timer)
    timer = undefined
    pending = false
    if (!event.persisted) stop()
  }
  function stop() {
    enabled = false
    clearTimeout(timer)
    running?.abort()
    window.navigation?.removeEventListener('currententrychange', onRoute)
    window.removeEventListener('popstate', onRoute)
    window.removeEventListener('hashchange', onRoute)
    window.removeEventListener('pagehide', onPageHide)
    window.removeEventListener('pageshow', schedule)
    document.removeEventListener('click', schedule, true)
    document.removeEventListener('load', onFrameLoad, true)
    document.removeEventListener('visibilitychange', onVisible)
    chrome.runtime.onMessage.removeListener(onMessage)
    delete globalThis.mattieAutoObserver
  }
  function onMessage(msg, sender) { if (sender.id === chrome.runtime.id && msg?.type === 'auto.stop') stop() }
  globalThis.mattieAutoObserver = { get signal() { return running?.signal } }
  chrome.runtime.onMessage.addListener(onMessage)
  window.navigation?.addEventListener('currententrychange', onRoute)
  window.addEventListener('popstate', onRoute)
  window.addEventListener('hashchange', onRoute)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', schedule)
  document.addEventListener('click', schedule, true)
  document.addEventListener('load', onFrameLoad, true)
  document.addEventListener('visibilitychange', onVisible)
  schedule()
})()
