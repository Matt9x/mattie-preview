import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../store.mjs'
import { validPatrolUrl } from '../workflowValidator.mjs'
import { boundedResponse, withDeadline } from './http.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const entities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '}
const redirects = new Set([301,302,303,307,308])

async function fetchPage(url,fetcher,signal) {
  for (let redirect=0; redirect<=4; redirect++) {
    signal.throwIfAborted()
    const response = await fetcher(url.href,{signal,redirect:'manual',
      headers:{Accept:'text/html, application/rss+xml, application/atom+xml, text/plain'}})
    if (!redirects.has(response.status)) return boundedResponse(response,1_048_576)
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) throw new Error('Web patrol found a redirect without a destination.')
    const next = new URL(location,url)
    if (!validPatrolUrl(next.href) || url.protocol === 'https:' && next.protocol !== 'https:') {
      throw new Error('Web patrol found an invalid or insecure redirect.')
    }
    url = next
  }
  throw new Error('Web patrol exceeded its redirect limit.')
}

function decode(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,(_,entity) => {
    if (entities[entity.toLowerCase()]) return entities[entity.toLowerCase()]
    const code = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2),16) : Number(entity.slice(1))
    return code <= 0x10ffff ? String.fromCodePoint(code) : ' '
  })
}

function text(document) {
  return decode(document.replace(/<!--[\s\S]*?-->/g,' ')
    .replace(/<(script|style|template|noscript|header|footer|nav)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ')
    .replace(/<\/?(?:p|div|section|article|h[1-6]|li|br)\b[^>]*>/gi,'\n')
    .replace(/<[^>]*>/g,' ')).replace(/[^\S\n]+/g,' ').split('\n').map(line => line.trim()).filter(Boolean)
}

function feedEntry(document, field) {
  const matches = (field === 'title' ? /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i : /<(?:guid|id|link)\b[^>]*>([\s\S]*?)<\/(?:guid|id|link)\s*>/i).exec(document)
  const cdata = (matches?.[1] ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
  return text(cdata).join(' ')
}

function normalize(document, mode, safe) {
  const feed = mode === 'rss' || /<(?:rss|feed|rdf:RDF)\b/i.test(document)
  if (!feed) return text(document).map(line => safe(line))
  const entries = [...document.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)].slice(0,80)
    .map(([, ,entry]) => ({title:feedEntry(entry,'title'),id:feedEntry(entry,'id')}))
    .filter(entry => entry.title)
  return entries.map(entry => safe(entry.title + (entry.id ? ' · ' + entry.id : ''))).sort()
}

function changes(previous, lines) {
  const old = new Set(previous.lines)
  const current = new Set(lines)
  const added = lines.filter(line => !old.has(line)).slice(0,5)
  const removed = previous.lines.filter(line => !current.has(line)).slice(0,3)
  return {added,removed}
}

export function createWebPatrol({directory,fetcher = fetch,browserPatrol,safe = String}) {
  const file = path.join(directory,'patrol-cache.json')
  let pending = Promise.resolve()

  async function patrol(config, {signal,onLog} = {}) {
    const mode = config.mode ?? 'html'
    const targets = config.urls ?? []
    if (!targets.length) return {status:'unconfigured',changed:false,results:[],summary:'No web patrol URLs are configured.'}
    if (!Array.isArray(targets) || targets.length > 20 || targets.some(url => !validPatrolUrl(url))) throw new Error('Invalid web patrol URLs.')
    let cache
    try { cache = JSON.parse(await readFile(file,'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error; cache = {} }
    const results = []
    const deadline = withDeadline(signal,45000)
    for (const value of new Set(targets)) {
      deadline.throwIfAborted()
      const url = new URL(value)
      url.hash = ''
      const key = hash([config.executionTarget ?? 'local',mode,url.href].join('\n'))
      const label = safe(url.host + url.pathname).slice(0,220)
      let document
      try {
        if (mode === 'instabox-browser' || config.executionTarget === 'instabox') {
          if (!browserPatrol) throw new Error('InstaBox browser patrol is not configured.')
          document = await browserPatrol({url:url.href,signal:deadline,onLog,snapshotBeforeRun:config.snapshotBeforeRun,mock:mode==='mock'})
        } else if (mode === 'mock') {
          document = '<main><p>Sample patrol bulletin</p></main>'
        } else {
          document = await fetchPage(url,fetcher,withDeadline(deadline))
        }
        if (typeof document !== 'string' || document.length > 1_048_576) throw new Error('Invalid web patrol body.')
      } catch {
        deadline.throwIfAborted()
        results.push({label,changed:false,status:'error'})
        continue
      }
      const content = normalize(document,mode,safe)
      const digest = hash(content.join('\n'))
      const lines = content.slice(0,80).map(line => line.slice(0,400))
      const previous = cache[key]
      const changed = Boolean(previous && previous.hash !== digest)
      const status = !previous ? 'baseline' : changed ? 'changed' : 'unchanged'
      results.push({label,changed,status,...(changed ? changes(previous,lines) : {})})
      if (status !== 'unchanged') cache[key] = {hash:digest,lines,observedAt:new Date().toISOString()}
    }
    if (results.some(result => result.status === 'baseline' || result.changed)) {
      const saved = Object.entries(cache).sort(([,a],[,b]) => b.observedAt.localeCompare(a.observedAt)).slice(0,64)
      await writeAtomic(file,JSON.stringify(Object.fromEntries(saved)))
    }
    const changedResults = results.filter(result => result.changed)
    const errors = results.filter(result => result.status === 'error')
    const summary = changedResults.map(result => {
      const details = [...result.added.map(line => '+ '+line),...result.removed.map(line => '− '+line)].join('\n')
      return `${result.label}\n${details || 'Content changed outside the preview.'}`
    }).join('\n\n').slice(0,3500)
    return {status:errors.length === results.length ? 'error' : errors.length ? 'partial' : 'ok',changed:changedResults.length>0,results,summary}
  }

  return (config = {}, context = {}) => {
    const result = pending.then(() => patrol(config,context))
    pending = result.catch(() => {})
    return result
  }
}
