import { createHash } from 'node:crypto'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { assertPolicyGate } from '../policy.mjs'
import { validEmailRecipients } from '../workflowValidator.mjs'
import { withDeadline } from './http.mjs'

const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const limit = 12
const mockMail = [{uid:'11',from:'course-office@example.test',subject:'Lab coursework due Friday',
  date:'Fri, 12 Jun 2026 09:00:00 +0800',snippet:'Review the submission checklist in the course portal.'},
{uid:'12',from:'news@example.test',subject:'Unsubscribe from this newsletter',date:'',snippet:''}]

function reader(socket, signal) {
  const abort = () => socket.destroy(signal.reason)
  signal.addEventListener('abort',abort,{once:true})
  if (signal.aborted) abort()
  const chunks = socket.iterator({destroyOnReturn:false})
  let buffer = Buffer.alloc(0), received = 0

  async function fill() {
    signal.throwIfAborted()
    const {value,done} = await chunks.next()
    if (done) throw new Error('The mail server closed its connection.')
    received += value.length
    if (received > 524288) throw new Error('The mail response exceeded its read limit.')
    buffer = Buffer.concat([buffer,value])
  }

  return {
    async line() {
      while (true) {
        const end = buffer.indexOf('\r\n')
        if (end >= 0) {
          const line = buffer.subarray(0,end).toString('utf8')
          buffer = buffer.subarray(end+2)
          return line
        }
        if (buffer.length > 16384) throw new Error('The mail response contains a line longer than its read limit.')
        await fill()
      }
    },
    async literal(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 65536) throw new Error('The IMAP literal exceeded its read limit.')
      while (buffer.length < bytes) await fill()
      const value = buffer.subarray(0,bytes).toString('utf8')
      buffer = buffer.subarray(bytes)
      return value
    },
    async close({upgrade = false} = {}) {
      signal.removeEventListener('abort',abort)
      if (upgrade) {
        if (buffer.length) throw new Error('Unexpected data before SMTP TLS negotiation.')
        await chunks.return()
      } else socket.destroy()
    },
  }
}

function tlsOptions(host, port) {
  return {host,port,servername:host,minVersion:'TLSv1.2'}
}

function portNumber(value, fallback) {
  const number = Number(value || fallback)
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('Invalid mail server port.')
  return number
}

function imapQuoted(value) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid IMAP credential characters.')
  return '"' + value.replace(/["\\]/g,'\\$&') + '"'
}

function decodeHeader(text) {
  return text.replace(/(\?=)\s+(=\?)/g,'$1$2').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_,charset,format,value) => {
    try {
      const bytes = format.toLowerCase() === 'b' ? Buffer.from(value,'base64') : Buffer.from(value.replaceAll('_',' ')
        .replace(/=([\da-f]{2})/gi,(_,hex) => String.fromCharCode(parseInt(hex,16))),'latin1')
      return new TextDecoder(charset).decode(bytes)
    } catch { return '' }
  })
}

function parseMessage(uid,literals) {
  const header = literals.find(value => value.field.includes('HEADER.FIELDS'))?.value ?? ''
  const snippet = literals.find(value => value.field.includes('BODY[TEXT]'))?.value ?? ''
  const fields = new Map(header.replace(/\r?\n[ \t]+/g,' ').split(/\r?\n/).map(line => {
    const colon = line.indexOf(':')
    return [line.slice(0,colon).toLowerCase(),decodeHeader(line.slice(colon+1).trim())]
  }))
  return {uid,from:fields.get('from') ?? '',subject:fields.get('subject') ?? '',date:fields.get('date') ?? '',snippet}
}

async function fetchUnread({host,port,user,password,unreadOnly,sinceDays,signal,connectTls}) {
  const socket = connectTls(tlsOptions(host,port))
  const wire = reader(socket,signal)
  let sequence = 0
  async function command(value, label) {
    signal.throwIfAborted()
    const tag = 'M' + (++sequence)
    socket.write(tag + ' ' + value + '\r\n')
    const lines = [], literals = []
    while (true) {
      const line = await wire.line()
      if (line.startsWith(tag + ' ')) {
        if (!/^OK\b/i.test(line.slice(tag.length+1))) throw new Error('IMAP rejected ' + label + '.')
        return {lines,literals}
      }
      lines.push(line)
      const length = /\{(\d+)\}$/.exec(line)
      if (length) literals.push({field:line.toUpperCase(),value:await wire.literal(Number(length[1]))})
    }
  }
  try {
    if (!/^\* OK\b/i.test(await wire.line())) throw new Error('IMAP server did not accept a session.')
    await command('LOGIN ' + imapQuoted(user) + ' ' + imapQuoted(password),'authentication')
    // EXAMINE selects INBOX in read-only mode. PEEK leaves unread flags intact.
    await command('EXAMINE INBOX','read-only mailbox selection')
    const since = new Date(Date.now() - sinceDays * 86400000)
    const date = `${since.getUTCDate()}-${months[since.getUTCMonth()]}-${since.getUTCFullYear()}`
    const result = await command('UID SEARCH ' + (unreadOnly ? 'UNSEEN ' : '') + 'SINCE ' + date,'message search')
    const uids = (result.lines.find(line => /^\* SEARCH\b/i.test(line)) ?? '').slice(8).trim().split(/\s+/)
      .filter(uid => /^\d{1,10}$/.test(uid)).slice(-limit).reverse()
    const mail = []
    for (const uid of uids) {
      const {literals} = await command('UID FETCH ' + uid + ' (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] BODY.PEEK[TEXT]<0.800>)','message preview')
      const message = parseMessage(uid,literals)
      if (message.subject) mail.push(message)
    }
    return mail
  } finally { await wire.close() }
}

const terms = (rules, name) => [...rules.matchAll(new RegExp('^\\s*[-*]?\\s*' + name + '\\s*:\\s*(.+)$','gim'))]
  .map(match => match[1].trim().toLowerCase()).filter(Boolean)
const compact = (value,n,safe) => safe(String(value ?? '')).replace(/\s+/g,' ').trim().slice(0,n)

export async function emailDigest(config = {}, {
  getSecret = async () => undefined, rules = '', ingestTodo, signal, safe = String, connectTls = tlsConnect,
} = {}) {
  const mock = config.mode === 'mock'
  const [host,port,user,password] = mock ? [] : await Promise.all(['imapHost','imapPort','imapUser','imapPass'].map(getSecret))
  if (!mock && (!host || !user || !password)) return {status:'unconfigured',items:[],created:0,summary:'Incoming mail is not configured.'}
  const mail = mock ? mockMail : await fetchUnread({host,port:portNumber(port,993),user,password,
    unreadOnly:config.unreadOnly !== false,sinceDays:config.sinceDays ?? 7,signal:withDeadline(signal),connectTls})
  const allow = terms(rules,'mail-important'), ignore = terms(rules,'mail-ignore')
  const items = []
  let created = 0
  for (const raw of mail) {
    signal?.throwIfAborted()
    const item = {from:compact(raw.from,200,safe),subject:compact(raw.subject,250,safe),date:compact(raw.date,100,safe),
      snippet:compact(raw.snippet,500,safe)}
    const text = `${item.from} ${item.subject} ${item.snippet}`.toLowerCase()
    if (/\b(newsletter|unsubscribe|spam)\b/.test(text) || ignore.some(term => text.includes(term))) continue
    const isImportant = allow.some(term => text.includes(term)) || /\b(coursework|assignment|deadline|review|lab|project|lecture|submission|exam)\b|作业|截止|实验|课程/i.test(text)
    if (!isImportant) continue
    items.push(item)
    if (config.createTodos && ingestTodo) {
      const fingerprint = createHash('sha256').update(JSON.stringify(['email',user ?? 'mock',raw.uid,item.date,item.from,item.subject])).digest('hex')
      const result = await ingestTodo({source:'email_digest',title:item.subject,body:`From: ${item.from}\n${item.snippet}`,fingerprint})
      if (!result?.duplicate) created++
    }
  }
  const summary = items.length ? items.slice(0,8).map(item => `- ${item.subject} (${item.from})${item.snippet ? ': ' + item.snippet : ''}`).join('\n') : 'No important mail in the selected scope.'
  return {status:'ok',items,created,summary}
}

function encodedSubject(subject) {
  const groups = []
  let current = ''
  for (const char of subject) {
    if (Buffer.byteLength(current + char) > 42) {
      groups.push(current)
      current = ''
    }
    current += char
  }
  groups.push(current)
  return groups.map(group => '=?UTF-8?B?' + Buffer.from(group).toString('base64') + '?=').join('\r\n ')
}

async function sendSmtp({host,port,user,password,recipients,subject,body,signal,connectTls,connectTcp}) {
  const upgrade = port === 587
  let socket = upgrade ? connectTcp({host,port}) : connectTls(tlsOptions(host,port))
  let wire = reader(socket,signal)
  async function response(expected,label) {
    for (let lines = 0; lines < 30; lines++) {
      const reply = /^(\d{3})([- ])/.exec(await wire.line())
      if (!reply || !expected.includes(Number(reply[1]))) throw new Error('SMTP rejected ' + label + '.')
      if (reply[2] === ' ') return
    }
    throw new Error('SMTP reply exceeded its line limit.')
  }
  async function command(value,expected,label) {
    signal.throwIfAborted()
    socket.write(value+'\r\n')
    await response(expected,label)
  }
  try {
    await response([220],'connection')
    await command('EHLO mattie.local',[250],'greeting')
    if (upgrade) {
      await command('STARTTLS',[220],'TLS upgrade')
      await wire.close({upgrade:true})
      socket = connectTls({...tlsOptions(host,port),socket})
      wire = reader(socket,signal)
      await command('EHLO mattie.local',[250],'TLS greeting')
    }
    await command('AUTH PLAIN ' + Buffer.from(`\0${user}\0${password}`).toString('base64'),[235],'authentication')
    await command('MAIL FROM:<' + user + '>',[250],'sender')
    for (const to of recipients) await command('RCPT TO:<' + to + '>',[250,251],'recipient')
    await command('DATA',[354],'message data')
    const encoded = Buffer.from(body).toString('base64').match(/.{1,76}/g).join('\r\n')
    const lines = ['From: '+user,'To: '+recipients.join(', '),'Subject: '+encodedSubject(subject),
      'Date: '+new Date().toUTCString().replace(/ GMT$/,' +0000'),'MIME-Version: 1.0','Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64','',encoded,'.']
    await command(lines.join('\r\n'),[250],'message acceptance')
    socket.end('QUIT\r\n')
  } finally { await wire.close() }
}

export async function emailSend(config, {
  getSecret = async () => undefined, askApproval, signal, connectTls = tlsConnect, connectTcp = netConnect,
} = {}) {
  const details = emailApprovalDetails(config)
  const approved = await askApproval?.(details) === 'approve'
  signal?.throwIfAborted()
  assertPolicyGate('email_send',{approved})
  const {to,subject,body} = config
  const recipients = to.split(',').map(value => value.trim())
  if (config.mode === 'mock') return {status:'ok',sent:true,mock:true,summary:'Mock email approved for ' + recipients.length + ' recipient(s).'}
  const [host,port,user,password] = await Promise.all(['smtpHost','smtpPort','smtpUser','smtpPass'].map(getSecret))
  if (!host || !validEmailRecipients(user) || user.includes(',') || !password || password.includes('\0')) {
    throw new Error('Configure SMTP with an email address and password in the local vault.')
  }
  signal?.throwIfAborted()
  await sendSmtp({host,port:portNumber(port,465),user,password,recipients,subject,body,
    signal:withDeadline(signal),connectTls,connectTcp})
  return {status:'ok',sent:true,summary:'Email accepted for ' + recipients.length + ' recipient(s).'}
}

export function emailApprovalDetails(config) {
  const {to,subject,body} = config
  if (!validEmailRecipients(to) || typeof subject !== 'string' || !subject.trim() || subject.length > 200 ||
      /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(subject) || typeof body !== 'string' || !body.trim() ||
      body.length > 14000 || body.includes('\0')) throw new Error('Enter valid recipients, subject, and message content.')
  const recipients = to.split(',').map(value => value.trim())
  const command = 'Send email (' + recipients.length + ' recipient' + (recipients.length !== 1 ? 's' : '') + ')'
  const summary = `To: ${recipients.join(', ')}\nSubject: ${subject}\n\n${body.slice(0,850)}${body.length > 850 ? '\n…' : ''}`
  return {command,summary,action:'email_send'}
}
