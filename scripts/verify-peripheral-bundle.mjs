import { access, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function verifyPeripheralGraph(html, manifest, packages) {
  const seen = new Set()
  const files = new Set()
  const entry = 'peripheral.html'
  function visit(key) {
    if (seen.has(key)) return
    seen.add(key)
    const chunk = manifest[key]
    if (!chunk || typeof chunk.file !== 'string') throw new Error(`Peripheral manifest is missing ${key}.`)
    const dependencies = packages[chunk.file]
    if (!Array.isArray(dependencies)) throw new Error(`Peripheral chunk ${chunk.file}: missing module provenance.`)
    if (dependencies.length) throw new Error(`Peripheral chunk ${chunk.file} includes ${dependencies.join(', ')}.`)
    files.add(chunk.file)
    for (const dependency of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) visit(dependency)
  }
  visit(entry)
  const scripts = []
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    if (tag.startsWith('<link') && !/\brel=["']modulepreload["']/i.test(tag)) continue
    const reference = /\b(?:src|href)=["']([^"']+)["']/i.exec(tag)?.[1]
    if (!reference) {
      if (tag.startsWith('<script')) throw new Error('Peripheral HTML references an unchecked inline script.')
      continue
    }
    const url = new URL(reference, 'https://peripheral.invalid/')
    const file = [...files].find(path => url.pathname.endsWith('/' + path))
    if (url.origin !== 'https://peripheral.invalid' || !file) throw new Error(`Peripheral HTML references ${reference} outside its graph.`)
    if (tag.startsWith('<script')) scripts.push(file)
  }
  if (!scripts.includes(manifest[entry].file)) throw new Error('Peripheral HTML is missing its manifest entry script.')
  return [...files].sort()
}

export async function verifyPeripheralBundle(directory = 'dist') {
  const [html, manifest, packages] = await Promise.all([
    readFile(resolve(directory, 'peripheral.html'), 'utf8'),
    readFile(resolve(directory, '.vite/manifest.json'), 'utf8').then(JSON.parse),
    readFile(resolve(directory, '.vite/peripheral-module-guard.json'), 'utf8').then(JSON.parse),
  ])
  const files = verifyPeripheralGraph(html, manifest, packages)
  await Promise.all(files.map(file => access(resolve(directory, file))))
  return files
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const files = await verifyPeripheralBundle(process.argv[2])
    console.log(`Peripheral bundle: ${files.length} checked chunks, zero Three.js or React Three Fiber modules.`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
