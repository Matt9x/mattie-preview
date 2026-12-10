export function withDeadline(signal, timeoutMs = 12000) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export async function boundedResponse(response, maxBytes) {
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Server returned HTTP ' + response.status + '.')
  }
  if (!response.body) return ''
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > maxBytes) throw new Error('Response exceeded the configured read limit.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
