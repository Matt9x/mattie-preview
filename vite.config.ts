import { defineConfig, loadEnv } from 'vite'
import assetContract from './src/scene/assets/assetContract.json'

const placements = Object.fromEntries(Object.entries(assetContract.props).map(([id, { position, rotation }]) =>
  [id, { position, rotation }]))

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '')
  const productionUrl = env.VERCEL_ENV === 'production' && env.VERCEL_PROJECT_PRODUCTION_URL
  const host = env.SITE_URL || env.CF_PAGES_URL || productionUrl || env.VERCEL_URL
  const origin = host ? new URL(host.includes('://') ? host : 'https://' + host).origin : ''
  return {
    define: { __MATTIE_PROP_PLACEMENTS__: JSON.stringify(placements) },
    build: { manifest: true, rollupOptions: { input: { main: 'index.html', peripheral: 'peripheral.html' } } },
    plugins: [{
      name: 'showcase-social-urls',
      transformIndexHtml: (html: string) => html.replaceAll('__SITE_ORIGIN__', origin),
    }, {
      name: 'peripheral-module-guard',
      generateBundle(_, bundle) {
        const packages: Record<string, string[]> = {}
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue
          const used = new Set<string>()
          for (const id of Object.keys(chunk.modules)) {
            const dependency = /(?:^|\/)node_modules\/(three|@react-three\/fiber)(?:\/|$)/.exec(id.replaceAll('\\', '/'))?.[1]
            if (dependency) used.add(dependency)
          }
          packages[chunk.fileName] = [...used].sort()
        }
        this.emitFile({ type: 'asset', fileName: '.vite/peripheral-module-guard.json', source: JSON.stringify(packages) })
      },
    }],
  }
})
