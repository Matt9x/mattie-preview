import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { writeAtomic } from './store.mjs'

const variables = {
  plannerApiKey:['MATTIE_PLANNER_API_KEY'],
  voiceSttApiKey:['MATTIE_VOICE_STT_API_KEY'], voiceTtsApiKey:['MATTIE_VOICE_TTS_API_KEY'],
  githubToken:['MATTIE_GITHUB_TOKEN','GH_TOKEN','GITHUB_TOKEN'],
  imapHost:['MATTIE_IMAP_HOST'], imapPort:['MATTIE_IMAP_PORT'],
  imapUser:['MATTIE_IMAP_USER'], imapPass:['MATTIE_IMAP_PASS'],
  smtpHost:['MATTIE_SMTP_HOST'], smtpPort:['MATTIE_SMTP_PORT'],
  smtpUser:['MATTIE_SMTP_USER'], smtpPass:['MATTIE_SMTP_PASS'],
  instaboxToken:['MATTIE_INSTABOX_TOKEN','INSTABOX_API_KEY'],
  instaboxBoxId:['MATTIE_INSTABOX_BOX_ID'], instaboxSshHost:['MATTIE_INSTABOX_SSH_HOST'],
}
const suffixKeys = new Set(['plannerApiKey','voiceSttApiKey','voiceTtsApiKey','githubToken','instaboxToken'])
// The relay cannot expose, set, or rename these through the generic Secrets API.
const wechatFields = Object.freeze({
  botToken:'wechatBotToken', botId:'wechatBotId', contextToken:'wechatContextToken', cursor:'wechatCursor',
})
const wechatKeys = new Set(Object.values(wechatFields))
const credentialKeys = [...suffixKeys,'imapPass','smtpPass',...wechatKeys]
export const secretKeys = Object.freeze(Object.keys(variables))
const storedKeys = [...secretKeys,...wechatKeys]
const sessions = new Map()
export const defaultDataDir = () => process.env.MATTIE_DATA_DIR || path.join(homedir(),'.mattie')

function checked(key, value, wechat = false) {
  if (!(wechat ? wechatKeys.has(key) : Object.hasOwn(variables,key))) {
    throw Object.assign(new Error('Unknown vault field.'),{status:404})
  }
  if (value === null) return null
  const max = key === 'wechatCursor' ? 16 * 1024 : 4096
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw Object.assign(new Error('Invalid vault value.'),{status:400})
  }
  if (key.endsWith('Port') && (!/^\d{1,5}$/.test(value.trim()) || Number(value) < 1 || Number(value) > 65535)) {
    throw Object.assign(new Error('Use a port between 1 and 65535.'),{status:400})
  }
  return key.endsWith('Pass') || key === 'wechatCursor' ? value : value.trim()
}

async function readSecrets(file) {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64*1024 ||
        process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new Error('Use a regular vault file with 0600 permissions.')
    }
    const parsed = JSON.parse(await readFile(file,'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid local vault.')
    return Object.fromEntries(storedKeys.filter(key=>Object.hasOwn(parsed,key) && parsed[key] != null)
      .map(key=>[key,checked(key,typeof parsed[key] === 'number' && key.endsWith('Port') ? String(parsed[key]) : parsed[key],wechatKeys.has(key))]))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw new Error('Cannot read the local secrets vault. Check the JSON and file permissions.',{cause:error})
  }
}

export async function createSecretVault(directory = defaultDataDir(), {env = process.env} = {}) {
  const absolute = path.resolve(directory)
  const canonical = await realpath(absolute).catch(error => { if (error.code === 'ENOENT') return absolute; throw error })
  const file = path.join(canonical,'secrets.local.json')
  const mapKey = process.platform === 'win32' ? file.toLowerCase() : file
  let session = sessions.get(mapKey)?.deref()
  if (!session) {
    session = { cached:{}, tail:Promise.resolve() }
    sessions.set(mapKey,new WeakRef(session))
  }
  const store = session
  const serialize = work => {
    const operation = store.tail.then(work)
    store.tail = operation.catch(()=>{})
    return operation
  }
  await serialize(async () => { store.cached = await readSecrets(file) })

  const envValue = key => variables[key]?.map(name=>env[name]).find(value=>typeof value === 'string' && value.trim())
  const valueFor = key => envValue(key) || store.cached[key]
  const literals = () => [...new Set(credentialKeys.flatMap(key=>[envValue(key),store.cached[key]]).filter(Boolean))]
    .sort((a,b)=>b.length-a.length)

  function redactText(value, known = literals()) {
    for (const secret of known) {
      if (value === secret) return '[redacted]'
      if (secret.length >= 4) value = value.replaceAll(secret,'[redacted]')
      else {
        const escaped = [...secret].map(char=>'\\u{'+char.codePointAt(0).toString(16)+'}').join('')
        value = value.replace(new RegExp('(?<![\\p{L}\\p{N}])'+escaped+'(?![\\p{L}\\p{N}])','gu'),'[redacted]')
      }
    }
    return value
  }

  function status() {
    return Object.fromEntries(secretKeys.map(key=>{
      const source = envValue(key) ? 'env' : store.cached[key] ? 'file' : 'none'
      const value = valueFor(key)
      const hint = suffixKeys.has(key) && value?.length > 8 && /^[A-Za-z0-9_-]{4}$/.test(value.slice(-4)) ? '…'+value.slice(-4) : undefined
      return [key,{configured:source !== 'none',source,...(hint ? {hint} : {})}]
    }))
  }

  function storeEntries(entries) {
    return serialize(async()=>{
      const next = {...await readSecrets(file)}
      for (const [key,value] of entries) {
        if (value === null) delete next[key]
        else next[key] = value
      }
      await mkdir(path.dirname(file),{recursive:true,mode:0o700})
      const contents = JSON.stringify(next,null,2)+'\n'
      if (Buffer.byteLength(contents)>64*1024) throw Object.assign(new Error('The local vault is full.'),{status:400})
      await writeAtomic(file,contents)
      store.cached=next
    })
  }

  return {
    async getSecret(key) { checked(key,null); await store.tail; return valueFor(key) },
    async getRedactedSecretStatus() { await store.tail; return status() },
    setSecret(key,value) {
      return storeEntries([[key,checked(key,value)]]).then(status)
    },
    async getWechatCredentials() {
      await store.tail
      return Object.fromEntries(Object.entries(wechatFields).flatMap(([name,key]) =>
        store.cached[key] ? [[name,store.cached[key]]] : []))
    },
    setWechatCredentials(patch) {
      const entries = Object.entries(patch).map(([name,value]) =>
        [wechatFields[name],checked(wechatFields[name],value,true)])
      return entries.length ? storeEntries(entries) : Promise.resolve()
    },
    redactText,
    redactValue(value) {
      const known=literals()
      if (!known.length || value === undefined) return value
      return JSON.parse(JSON.stringify(value,(_key,item)=>typeof item==='string' ? redactText(item,known) : item))
    },
    containsSecret(value) {
      return literals().some(secret=>redactText(value,[secret])!==value) ||
        /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\bsk-[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9_]{12,}|\bgithub_pat_[A-Za-z0-9_]{12,}|\bibk_[A-Za-z0-9_-]{12,})|\b(?:api[_ -]?key|password|token|secret)\s*[:=]\s*["'][^"'\r\n]{6,}["']/i.test(value)
    },
  }
}

export async function getRedactedSecretStatus() {
  return (await createSecretVault()).getRedactedSecretStatus()
}
