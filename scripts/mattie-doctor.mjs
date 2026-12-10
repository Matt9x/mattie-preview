import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { healthCheck } from '../connectors/shared/bridgeClient.mjs'
import { resolveAgentCommand, resolveProgram } from '../daemon/agentRunner.mjs'
import { resolveInstaboxCommand } from '../daemon/instabox/instaboxRunner.mjs'
import { createSecretVault } from '../daemon/secrets.mjs'
import { checkNotificationAccess } from '../watchers/windows-notifications.mjs'
import { assetManifestSummary } from './validate-glb.mjs'
import { readClawbotDoctorStatus } from '../daemon/wechat/clawbotStore.mjs'

const extensionPath = fileURLToPath(new URL('../extensions/mattie-companion', import.meta.url))
const agents = ['claude', 'codex', 'zcode', 'dsh', 'antigravity']

async function bridgeReachable(checkHealth,bridgeUrl) {
  try {
    return (await checkHealth({ bridgeUrl, signal: AbortSignal.timeout(1500) }))?.ok === true
  } catch { return false }
}

async function storageStatus(file) {
  try {
    if (!(await stat(file)).isFile()) return 'expected a regular file'
    await access(file, constants.R_OK)
    return 'present and readable'
  } catch (error) {
    return error.code === 'ENOENT' ? 'not initialized' : 'unreadable'
  }
}

async function ingestTokenStatus(directory, configured) {
  let token = configured
  if (!token) {
    const file = path.join(directory, 'ingest-token')
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size > 4096) return 'unreadable'
      token = (await readFile(file, 'utf8')).trim()
    } catch (error) {
      return error.code === 'ENOENT' ? 'not configured' : 'unreadable'
    }
  }
  if (!token) return 'not configured'
  const suffix = token.slice(-4)
  return token.length > 4 && /^[a-zA-Z0-9_-]{4}$/.test(suffix) ? `configured · ends with ...${suffix}` : 'configured'
}

async function schedulesStatus(directory) {
  try {
    const file=path.join(directory,'schedules.json')
    const info=await stat(file)
    if (!info.isFile() || info.size>1024*1024) return 'unreadable'
    const rows=JSON.parse(await readFile(file,'utf8'))
    return Array.isArray(rows) ? rows.filter(row=>row?.enabled===true).length+' enabled / '+rows.length+' total' : 'unreadable'
  } catch (error) { return error.code==='ENOENT' ? 'not initialized' : 'unreadable' }
}

export async function printDoctor({ env = process.env, platform = process.platform, print = console.log, checkHealth = healthCheck } = {}) {
  const requestedPort=Number(env.MATTIE_BRIDGE_PORT??4190)
  const port=Number.isInteger(requestedPort)&&requestedPort>=1&&requestedPort<=65535?requestedPort:4190
  const bridgeUrl='http://127.0.0.1:'+port
  const directory = path.resolve(env.MATTIE_DATA_DIR || path.join(homedir(), '.mattie'))
  const file = path.join(directory, 'workbench.json')
  const memory=['profile.md','courses.json','rules.md','decisions.md','timetable.json']
  const [bridge, storage, available, token, notifications, docs, schedules, secrets, gh, instabox, wechat] = await Promise.all([
    bridgeReachable(checkHealth,bridgeUrl), storageStatus(file),
    Promise.all(agents.map(async provider => Boolean(await resolveAgentCommand(provider, env)))),
    ingestTokenStatus(directory, env.MATTIE_INGEST_TOKEN),
    platform === 'win32' ? checkNotificationAccess({ platform, env }) : undefined,
    Promise.all(memory.map(name=>storageStatus(path.join(directory,'memory',name)))),
    schedulesStatus(directory),
    createSecretVault(directory,{env}).then(vault=>vault.getRedactedSecretStatus(),()=>null),
    resolveProgram('gh').then(()=>true,()=>false),
    resolveInstaboxCommand(env).catch(()=>null),
    readClawbotDoctorStatus(directory).catch(()=>'Disconnected'),
  ])
  const plannerClis = agents.slice(0, 2).filter((_, index) => available[index])
  print('Mattie local environment')
  print(`Node ${process.version} · ${platform}`)
  print(`Bridge ${bridgeUrl}/health · ${bridge ? 'reachable' : 'unreachable'}`)
  print(`Storage ${file} · ${storage}`)
  print(`Agent CLIs · ${agents.map((name, index) => `${name} ${available[index] ? 'available' : 'missing'}`).join(' · ')}`)
  print(`Planner · heuristic ready · api key ${secrets?.plannerApiKey.configured ? 'configured' : 'missing'} · ` +
    (plannerClis.length ? `cli ready via ${plannerClis.join(' or ')}` : 'cli missing (Claude Code or Codex)'))
  if (notifications) {
    print(`Windows notification access · ${notifications.status}`)
    if (notifications.status !== 'Allowed') print(notifications.detail)
  }
  print(`Ingest token · ${token}`)
  print('Memory · '+memory.map((name,index)=>name+' '+docs[index]).join(' · '))
  print('Schedules · '+schedules)
  print('WeChat ClawBot: '+wechat)
  const readiness=keys=>secrets ? (keys.every(key=>secrets[key].configured)?'configured':'incomplete') : 'vault unreadable'
  print('Secrets · GitHub '+readiness(['githubToken'])+' · IMAP '+readiness(['imapHost','imapUser','imapPass'])+
    ' · SMTP '+readiness(['smtpHost','smtpUser','smtpPass'])+' · InstaBox '+readiness(['instaboxBoxId','instaboxToken']))
  print('Ops CLIs · gh '+(gh?'available':'missing')+' · instabox '+(instabox?.npx?'cached npx fallback':instabox?'available':'missing'))
  print(await assetManifestSummary())
  print(`Chrome extension · chrome://extensions → Developer mode → Load unpacked\n${extensionPath}`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  printDoctor().catch(() => { console.error('Mattie doctor could not complete the local checks.'); process.exitCode = 1 })
}
