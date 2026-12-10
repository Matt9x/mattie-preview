import { planningError } from '../planning/persistence.mjs'

const routes = new Map([
  ['/api/telemetry/proof', 'GET'], ['/api/telemetry/export', 'GET'],
  ['/api/telemetry/reunion-recovered', 'POST'], ['/api/telemetry/reset', 'POST'],
])

export const dogfoodPath = pathname => routes.has(pathname)

export async function routeDogfood(method, url, body, store) {
  const { pathname, searchParams } = new URL(url, 'http://127.0.0.1')
  if (!dogfoodPath(pathname)) throw planningError('Local usage proof route unavailable.', 404)
  if (routes.get(pathname) !== method) throw planningError('Method not allowed for local usage proof.', 405)
  if (pathname === '/api/telemetry/proof') {
    await store.settle()
    return [200, store.proof()]
  }
  if (pathname === '/api/telemetry/export') {
    const format = searchParams.get('format')
    if (searchParams.size !== 1 || (format !== 'markdown' && format !== 'json')) {
      throw planningError('Choose markdown or json for the local usage proof export.')
    }
    await store.settle()
    return [200, { format, content: store.exportAnonymizedProof(format) }]
  }
  if (pathname === '/api/telemetry/reunion-recovered') {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'durationMs') ||
        Object.keys(body).length !== 1 || !Number.isFinite(body.durationMs) ||
        body.durationMs < 0 || body.durationMs > Number.MAX_SAFE_INTEGER) {
      throw planningError('A Reunion measurement must contain only elapsed milliseconds.')
    }
    await store.record('reunion_recovered', body.durationMs)
    return [200, { ok: true }]
  }
  if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0)) {
    throw planningError('The local usage proof reset does not accept any fields.')
  }
  await store.reset()
  return [200, { ok: true }]
}
