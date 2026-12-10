import { createHash } from 'node:crypto'
import { planningError } from './persistence.mjs'

export const dayMs = 86_400_000
export const minuteMs = 60_000
const dayPattern = /^\d{4}-\d{2}-\d{2}$/
const dial = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const dayCodes = ['SU','MO','TU','WE','TH','FR','SA']

export function validDate(date) {
  if (typeof date !== 'string' || !dayPattern.test(date)) return false
  const instant = Date.parse(date)
  return Number.isFinite(instant) && new Date(instant).toISOString().startsWith(date)
}

export function addDays(date, amount) {
  return new Date(Date.parse(date) + amount * dayMs).toISOString().slice(0,10)
}

export function validZone(zone) {
  try { new Intl.DateTimeFormat('en', {timeZone:zone}); return typeof zone === 'string' && !!zone }
  catch { return false }
}

function localParts(instant, timeZone) {
  if (!timeZone) {
    const date = new Date(instant)
    return { year:String(date.getFullYear()).padStart(4,'0'), month:String(date.getMonth()+1).padStart(2,'0'),
      day:String(date.getDate()).padStart(2,'0'), hour:String(date.getHours()).padStart(2,'0'),
      minute:String(date.getMinutes()).padStart(2,'0') }
  }
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23' })
  return Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type,part.value]))
}

export function localDate(instant, zone) {
  const { year,month,day } = localParts(instant, zone)
  return [year,month,day].join('-')
}

export function localClock(instant, zone) {
  const { hour,minute } = localParts(instant, zone)
  return hour + ':' + minute
}

export function wallTime(date, time, zone) {
  if (!zone) return Date.parse(date + 'T' + time + ':00')
  const requested = Date.parse(date + 'T' + time + ':00Z')
  const asWall = instant => Date.parse(localDate(instant,zone) + 'T' + localClock(instant,zone) + ':00Z')
  const adjusted = requested - (asWall(requested) - requested)
  return adjusted + (requested - asWall(adjusted))
}

export function profileWindow(profile = '') {
  const zone = profile.match(/^\s*(?:[-*]\s*)?(?:timezone|time zone)\s*[:：]\s*([\w/+\-]+)\s*$/im)?.[1]
  const range = profile.match(/^\s*(?:[-*]\s*)?(?:working\s+(?:window|hours)|work\s+hours|waking\s+(?:window|hours))\s*[:：]\s*(\d{2}:\d{2})\s*[-–—~至]\s*(\d{2}:\d{2})/im)
  const [start,end] = range && dial.test(range[1]) && dial.test(range[2]) && range[1] < range[2]
    ? range.slice(1) : ['08:00','20:00']
  return { start, end, timeZone:validZone(zone) ? zone : undefined,
    deepWorkAfternoon:/^\s*(?:[-*]\s*)?deep\s+work\s*[:：]\s*(?:afternoon|evening)/im.test(profile) }
}

function validEvent(event) {
  return event && typeof event.id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(event.id) &&
    typeof event.title === 'string' && event.title.trim().length && event.title.length <= 250 &&
    !/[\x00-\x1f\x7f]/.test(event.title) && validDate(event.startDate) && dial.test(event.startTime) &&
    Number.isInteger(event.durationMin) && event.durationMin > 0 && event.durationMin <= 7 * 1440 &&
    (event.timeZone === undefined || validZone(event.timeZone)) &&
    (!event.weekdays || Array.isArray(event.weekdays) && event.weekdays.length > 0 && event.weekdays.every(day => dayCodes.includes(day))) &&
    (event.interval === undefined || Number.isInteger(event.interval) && event.interval > 0 && event.interval <= 52) &&
    (event.untilDate === undefined || validDate(event.untilDate)) &&
    (event.count === undefined || Number.isInteger(event.count) && event.count > 0 && event.count <= 10000) &&
    (event.excludedDates === undefined || Array.isArray(event.excludedDates) && event.excludedDates.every(validDate))
}

export function validateTimetable(value) {
  if (!Array.isArray(value) || value.length > 200 || value.some(event => !validEvent(event)) ||
    new Set(value.map(event => event.id)).size !== value.length) throw planningError('Expected up to 200 valid timetable events.')
  return value.map(event => {
    const { id,title,startDate,startTime,durationMin,timeZone,weekdays,interval,untilDate,count,excludedDates } = event
    return { id,title:title.trim(),startDate,startTime,durationMin,timeZone,weekdays,interval,untilDate,count,excludedDates }
  })
}

function parseTimestamp(value, descriptor = '') {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value ?? '')
  if (!match) return null
  const date = match.slice(1,4).join('-')
  const time = match[4] ? match.slice(4,6).join(':') : '00:00'
  const zone = match[7] ? 'UTC' : descriptor.match(/(?:^|;)TZID="?([^;"]+)/i)?.[1]
  return validDate(date) && dial.test(time) && (!zone || validZone(zone)) ? { date,time,zone,allDay:!match[4] } : null
}

function parseEvent(fields) {
  if (fields.get('STATUS')?.value === 'CANCELLED' || fields.has('RECURRENCE-ID')) return null
  const start = fields.get('DTSTART')
  const end = fields.get('DTEND')
  const from = parseTimestamp(start?.value,start?.header)
  const to = parseTimestamp(end?.value,end?.header)
  if (!from || end && !to) return null
  const title = (fields.get('SUMMARY')?.value ?? 'Fixed commitment').replace(/\\[nN]/g,' ')
    .replace(/\\([,;\\])/g,'$1').replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,250)
  const rule = Object.fromEntries((fields.get('RRULE')?.value ?? '').split(';').map(part => part.split('=')))
  if (rule.FREQ && rule.FREQ !== 'WEEKLY') return null
  const duration = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(fields.get('DURATION')?.value ?? '')
  const durationMin = to ? (wallTime(to.date,to.time,to.zone ?? from.zone) - wallTime(from.date,from.time,from.zone)) / minuteMs
    : duration ? Number(duration[1]??0)*1440 + Number(duration[2]??0)*60 + Number(duration[3]??0) : from.allDay ? 1440 : 60
  const weekdays = rule.FREQ ? rule.BYDAY?.split(',') ?? [dayCodes[new Date(from.date).getUTCDay()]] : undefined
  const until = parseTimestamp(rule.UNTIL)
  const untilDate = until && until.zone && from.zone && until.zone !== from.zone
    ? localDate(wallTime(until.date,until.time,until.zone),from.zone) : until?.date
  const excludedDates = (fields.get('EXDATE')?.value ?? '').split(',').map(value => parseTimestamp(value)?.date).filter(Boolean)
  const id = createHash('sha256').update(fields.get('UID')?.value ?? JSON.stringify([from,title])).digest('hex').slice(0,32)
  const event = { id,title,startDate:from.date,startTime:from.time,durationMin,timeZone:from.zone,
    weekdays,interval:rule.INTERVAL ? Number(rule.INTERVAL) : undefined,untilDate,
    count:rule.COUNT ? Number(rule.COUNT) : undefined,excludedDates }
  return validEvent(event) ? event : null
}

export function parseIcsEvents(icsText) {
  if (typeof icsText !== 'string' || Buffer.byteLength(icsText) > 256_000) throw planningError('Choose an ICS calendar up to 256 KB.')
  const events = new Map()
  let fields, nested = 0
  for (const line of icsText.replace(/\r?\n[ \t]/g,'').split(/\r?\n/)) {
    if (/^BEGIN:VEVENT$/i.test(line)) { fields = new Map(); nested = 0; continue }
    if (!fields) continue
    if (/^END:VEVENT$/i.test(line)) {
      const event = parseEvent(fields)
      if (event) events.set(event.id,event)
      fields = undefined
      continue
    }
    if (/^BEGIN:/i.test(line)) { nested++; continue }
    if (/^END:/i.test(line)) { nested = Math.max(0,nested-1); continue }
    const split = line.indexOf(':')
    if (nested || split < 1) continue
    const header = line.slice(0,split)
    const key = header.split(';')[0].toUpperCase()
    const value = line.slice(split+1)
    fields.set(key,{header,value:key === 'EXDATE' && fields.has(key) ? fields.get(key).value + ',' + value : value})
  }
  return validateTimetable([...events.values()])
}

function occursOn(event, date) {
  if (date < event.startDate || event.untilDate && date > event.untilDate || event.excludedDates?.includes(date)) return false
  if (!event.weekdays) return date === event.startDate
  const weekday = new Date(date).getUTCDay()
  if (!event.weekdays.includes(dayCodes[weekday])) return false
  // Treat the RRULE weeks as Monday through Sunday.
  const firstWeekday = (new Date(event.startDate).getUTCDay() + 6) % 7
  const week = Math.floor(((Date.parse(date) - Date.parse(event.startDate))/dayMs + firstWeekday)/7)
  const interval = event.interval ?? 1
  if (week % interval) return false
  if (!event.count) return true
  const positions = [...new Set(event.weekdays.map(day => (dayCodes.indexOf(day)+6)%7))]
  const beforeFirst = positions.filter(position => position < firstWeekday).length
  const throughToday = positions.filter(position => position <= (weekday+6)%7).length
  return week/interval * positions.length + throughToday - beforeFirst <= event.count
}

export function commitmentsFor(date, timetable, zone) {
  const start = wallTime(date,'00:00',zone), end = wallTime(addDays(date,1),'00:00',zone)
  const commitments = []
  for (const event of timetable) {
    const eventZone = event.timeZone ?? zone
    const origin = localDate(start,eventZone), last = localDate(end,eventZone)
    const first = addDays(origin,-Math.ceil(event.durationMin/1440))
    for (let day = first; day <= last; day = addDays(day,1)) {
      if (!occursOn(event,day)) continue
      const from = wallTime(day,event.startTime,eventZone), to = from + event.durationMin*minuteMs
      if (to > start && from < end) commitments.push({ id:event.id+'-'+day,title:event.title,
        from:Math.max(start,from),to:Math.min(end,to) })
    }
  }
  return commitments.sort((a,b) => a.from-b.from || a.id.localeCompare(b.id))
}
