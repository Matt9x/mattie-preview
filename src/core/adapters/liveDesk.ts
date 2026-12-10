import { BridgeAdapter } from './bridgeAdapter'
import { MultiSourceAggregator, type SourceAdapterFactory } from './multiSourceAggregator'
import { T3Adapter } from './t3Adapter'

function connectionEndpoint(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'ws:' || url.protocol === 'wss:' ? url : null
  } catch { return null }
}

const createAdapter: SourceAdapterFactory = (source, { bridgeUrl, t3Url, t3Token }, sink) => {
  const url = connectionEndpoint(source === 'bridge' ? bridgeUrl : t3Url)
  if (!url || url.username || url.password || url.hash) {
    throw new Error('Enter a ws:// or wss:// endpoint without embedded credentials or a fragment.')
  }
  return source === 'bridge' ? new BridgeAdapter(url.href, sink) : new T3Adapter(url.href, t3Token, sink.report, sink.event)
}

export const createLiveDesk = (output: ConstructorParameters<typeof MultiSourceAggregator>[1]) =>
  new MultiSourceAggregator(createAdapter, output)
