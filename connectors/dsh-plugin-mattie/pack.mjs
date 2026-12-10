// Stage the same workspace modules in a self-contained npm tarball.
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
const source = new URL('./', import.meta.url)
const dist = new URL('dist/', source)
await mkdir(dist, { recursive: true })
let entry = await readFile(new URL('index.mjs', source), 'utf8')
for (const path of ['../shared/bridgeClient.mjs', '../../bridge/providers/normalize.mjs']) {
  const file = path.split('/').at(-1)
  await copyFile(new URL(path, source), new URL(file, dist))
  entry = entry.replace(path, './' + file)
}
await writeFile(new URL('index.mjs', dist), entry)
await copyFile(new URL('simulator.mjs', source), new URL('simulator.mjs', dist))
