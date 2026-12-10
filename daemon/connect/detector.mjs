import WebSocket from 'ws'
import { resolveExecutable } from '../agentRunner.mjs'
import { healthCheck } from '../../connectors/shared/bridgeClient.mjs'
import { inspectClaudeHooks } from './claudeHookInstaller.mjs'

export function localBridgeUrl(value = 'http://127.0.0.1:4190') {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash || url.pathname !== '/') return undefined
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
    return url
  } catch { return undefined }
}

function t3Url(value = 'ws://127.0.0.1:3773') {
  try {
    const url = new URL(value)
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) return undefined
    if (url.pathname === '/') url.pathname = '/ws'
    url.searchParams.set('orchestrationProtocol', '2')
    return url
  } catch { return undefined }
}

function probeT3Socket(url) {
  return new Promise(resolve => {
    const socket = new WebSocket(url, { handshakeTimeout: 325, followRedirects: false, maxPayload: 4 * 1024 })
    const timer = setTimeout(() => finish(false), 325)
    let finished = false
    function finish(ready) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      socket.terminate()
      resolve(ready)
    }
    socket.on('error', () => finish(false))
    socket.once('open', () => finish(true))
  })
}

export async function detectEnvironment({
  env = process.env, bridgeHealth, probeBridge = url => healthCheck({ bridgeUrl: url.href, includeIntake: true }), probeT3 = probeT3Socket,
  inspectClaude = inspectClaudeHooks, findCodex = env => resolveExecutable(['codex'], 'MATTIE_AGENT_CMD_CODEX', env),
} = {}) {
  const localBridge = localBridgeUrl(env.MATTIE_BRIDGE_URL)
  const t3 = t3Url(env.MATTIE_T3_URL)
  const [liveBridge, claudeCode, liveT3, codex] = await Promise.all([
    bridgeHealth === undefined && localBridge ? Promise.resolve().then(() => probeBridge(localBridge)).catch(() => false) : bridgeHealth,
    Promise.resolve().then(() => inspectClaude({ env })).catch(() => 'unreadable'),
    t3 ? Promise.resolve().then(() => probeT3(t3)).catch(() => false) : false,
    Promise.resolve().then(() => findCodex(env)).catch(() => null),
  ])
  return {
    bridge: liveBridge ? 'ready' : localBridge ? 'offline' : 'unconfigured',
    claudeCode, t3Serve: liveT3 ? 'ready' : t3 ? 'offline' : 'unconfigured',
    codexCli: codex ? 'available' : 'missing',
    eventApi: liveBridge === true || liveBridge?.universalIntakeAvailable === true ? 'ready' : 'offline',
  }
}
