import { createHash } from 'node:crypto'
import { agentRuntimeEnv, resolveProgram, runProcess } from '../agentRunner.mjs'
import { boundedResponse, withDeadline } from './http.mjs'

const origin = 'https://api.github.com'
const tracked = /^[\w.-]+\/[\w.-]+$/
const searchLimit = 12
const actionableReasons = new Set(['assign','review_requested','mention','team_mention','security_alert'])
const fixture = {
  '/user': { login:'mattie-fixture' },
  '/notifications': [{ id:'11',reason:'mention',repository:{full_name:'sample/lab'},
    subject:{title:'Review the assignment resources',url:origin+'/repos/sample/lab/issues/12'} }],
}
const mockItems = {
  issue: { id:12,title:'Review the assignment resources',html_url:'https://github.com/sample/lab/issues/12' },
  pr: { id:14,title:'Review the lab notes',html_url:'https://github.com/sample/lab/pull/14' },
}

function githubLink(value) {
  try {
    const url = new URL(value)
    return url.origin === 'https://github.com' && !url.username && !url.password ? url.origin + url.pathname : undefined
  } catch { return undefined }
}

function notificationLink(value) {
  const match = /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/(issues|pulls)\/(\d+)$/.exec(value ?? '')
  return match ? `https://github.com/${match[1]}/${match[2] === 'pulls' ? 'pull' : 'issues'}/${match[3]}` : undefined
}

function collect(raw, kind, safe) {
  const notification = kind === 'notification'
  const url = notification ? notificationLink(raw.subject?.url) : githubLink(raw.html_url)
  const title = safe(String(notification ? raw.subject?.title ?? '' : raw.title ?? '')).slice(0,250).trim()
  if (!title || (typeof raw.id !== 'string' && typeof raw.id !== 'number')) return
  const repo = notification ? raw.repository?.full_name : url?.split('/').slice(3,5).join('/')
  if (!tracked.test(repo ?? '')) return
  return {title,url,repo,kind,actionable:!notification || actionableReasons.has(raw.reason),
    fingerprint:createHash('sha256').update('github:' + (url?.toLowerCase() ?? 'notification:' + raw.id)).digest('hex')}
}

export async function githubSync(config = {}, {
  getSecret = async () => undefined, rules = '', ingestTodo, signal, fetcher = fetch, safe = String,
} = {}) {
  const mode = config.mode ?? 'auto'
  const deadline = withDeadline(signal, 20000)
  const token = ['auto','rest'].includes(mode) ? await getSecret('githubToken') : undefined
  const cli = mode === 'cli' || (mode === 'auto' && !token) ? await resolveProgram('gh') : undefined
  if (mode !== 'mock' && !token && !cli) return {status:'unconfigured',items:[],created:0,summary:'GitHub is not configured.'}

  async function request(route) {
    deadline.throwIfAborted()
    if (mode === 'mock') {
      const [prefix] = route.split('?')
      return structuredClone(fixture[prefix] ?? {items:[route.includes('is%3Apr') ? mockItems.pr : mockItems.issue]})
    }
    if (token) {
      const response = await fetcher(origin + route, {signal:deadline,redirect:'error',headers:{
        Accept:'application/vnd.github+json', Authorization:'Bearer ' + token, 'X-GitHub-Api-Version':'2022-11-28',
      }})
      return JSON.parse(await boundedResponse(response, 1_048_576))
    }
    const result = await runProcess({...cli,args:[...cli.prefix,'api','--method','GET','--hostname','github.com',route],
      signal:deadline,timeoutMs:10000,collectStdout:true,env:agentRuntimeEnv()})
    if (result.exitCode !== 0 || !result.stdout) throw new Error('GitHub CLI could not read the requested activity.')
    return JSON.parse(result.stdout)
  }

  const [user, notifications] = await Promise.all([request('/user'), request('/notifications?all=false&per_page=20')])
  if (typeof user?.login !== 'string' || !/^[a-z0-9-]{1,39}$/i.test(user.login)) throw new Error('GitHub returned no usable account.')
  const search = query => request('/search/issues?per_page=' + searchLimit + '&q=' + encodeURIComponent(query))
  const [issues, reviews] = await Promise.all([
    search('is:issue is:open assignee:' + user.login), search('is:pr is:open review-requested:' + user.login),
  ])
  const repositories = new Set((config.repositories ?? [...rules.matchAll(/^\s*[-*]?\s*github\s*:\s*([\w.-]+\/[\w.-]+)\s*$/gim)]
    .map(match => match[1])).map(name => name.toLowerCase()))
  const activity = new Map()
  for (const [list,kind] of [[notifications,'notification'],[issues.items,'issue'],[reviews.items,'review']]) {
    if (!Array.isArray(list)) throw new Error('GitHub returned an invalid activity list.')
    for (const raw of list.slice(0,20)) {
      const item = collect(raw,kind,safe)
      if (!item || (repositories.size && !repositories.has(item.repo.toLowerCase()))) continue
      if (!activity.has(item.fingerprint) || item.actionable) activity.set(item.fingerprint,item)
    }
  }
  const items = [...activity.values()]
  let created = 0
  if (ingestTodo && config.createTodos !== false) {
    for (const item of items.filter(item => item.actionable)) {
      signal?.throwIfAborted()
      const result = await ingestTodo({source:'github_sync',title:item.title,course:item.repo,url:item.url,
        fingerprint:item.fingerprint,body: item.kind === 'review' ? 'GitHub review requested.' : 'GitHub activity requires attention.'})
      if (!result?.duplicate) created++
    }
  }
  const summary = items.length ? items.slice(0,8).map(item => `- ${item.repo}: ${item.title}`).join('\n') : 'No GitHub activity in the selected scope.'
  return {status:'ok',items,created,summary}
}
