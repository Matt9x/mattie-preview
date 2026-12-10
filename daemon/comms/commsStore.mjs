import { mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeAtomic, writerLock } from '../store.mjs'

export const localAgents = ['claude', 'codex', 'zcode', 'dsh', 'antigravity']
export const instaboxAgents = ['claude', 'codex']
export const agentNames = {
  claude: 'Claude Code', codex: 'Codex', zcode: 'ZCode',
  dsh: 'DeepSeek Harness', antigravity: 'Antigravity', lead: 'Mattie Lead',
}
export const defaultGitSafety = { autoBranch: true, blockMainCommit: true, blockPush: true }
const agents = [...localAgents, 'lead']
const leadProviders = ['api', 'claude', 'codex', 'heuristic']

export function requireComms(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status })
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function shortText(value, limit, field, required = false) {
  requireComms(typeof value === 'string' && value.length <= limit && !value.includes('\0'), 'Invalid ' + field + '.')
  const text = value.trim()
  requireComms(!required || text, field + ' is required.')
  return text
}

function newRoom({ id = randomUUID(), kind = 'group', roomType = 'discussion', name, description = '', members,
  pinned = false, builtIn = false }) {
  return {
    id, kind, roomType, name, description, members, pinned, builtIn,
    leadEnabled: false, leadProvider: 'api', maxTurns: 4, workspaceDir: null,
    ...(roomType === 'workspace' ? { executionTarget: 'local' } : {}),
    gitSafety: { ...defaultGitSafety }, unreadCount: 0, lastMessageAt: 0, activeRunId: null, branch: null,
  }
}

function seedRooms() {
  return [
    ...agents.map(agent => newRoom({
      id: 'dm-' + agent, kind: 'dm', name: agentNames[agent], members: [agent], builtIn: true,
    })),
    newRoom({ id: 'coursework-lab', name: 'coursework-lab', roomType: 'workspace',
      description: 'A shared workspace for coursework and implementation.',
      members: ['claude', 'codex', 'zcode'], pinned: true, builtIn: true }),
    newRoom({ id: 'research-debate', name: 'research-debate',
      description: 'Compare ideas, check assumptions, and plan research.',
      members: ['claude', 'codex', 'dsh'], pinned: true, builtIn: true }),
  ]
}

function booleanField(value, field) {
  requireComms(typeof value === 'boolean', 'Invalid ' + field + '.')
  return value
}

export function changeRoom(room, patch) {
  requireComms(isRecord(patch), 'Expected room settings.')
  const oldDirectory = room.workspaceDir
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'name':
        requireComms(room.kind === 'group' || value === room.name, 'Direct chat name is fixed.')
        room.name = shortText(value, 100, 'Room name', true)
        break
      case 'description':
        room.description = shortText(value, 500, 'Description')
        break
      case 'members':
        requireComms(room.kind === 'group', 'Direct chat member is fixed.')
        requireComms(Array.isArray(value) && value.length >= 1 && value.length <= agents.length &&
          value.every(agent => agents.includes(agent)), 'Choose valid room members.')
        room.members = [...new Set(value)]
        break
      case 'pinned':
        room.pinned = booleanField(value, key)
        break
      case 'leadEnabled':
        requireComms(room.kind === 'group' || value === false, 'Lead Mode is available for group rooms.')
        room.leadEnabled = booleanField(value, key)
        break
      case 'leadProvider':
        requireComms(leadProviders.includes(value), 'Choose a supported Lead provider.')
        room.leadProvider = value
        break
      case 'maxTurns':
        requireComms(Number.isInteger(value) && value >= 1 && value <= 8, 'Max Turns must be between 1 and 8.')
        room.maxTurns = value
        break
      case 'workspaceDir': {
        const directory = value === null ? null : shortText(value, 4096, 'Workspace Directory')
        requireComms(!directory || (path.isAbsolute(directory) && path.parse(directory).root !== directory),
          'Choose an absolute project directory.')
        requireComms(!directory || room.roomType === 'workspace' || (room.kind === 'dm' && room.members[0] !== 'lead'),
          'Choose a workspace room to configure its directory.')
        room.workspaceDir = directory || null
        if (room.kind === 'dm' && room.members[0] !== 'lead') room.roomType = directory ? 'workspace' : 'discussion'
        break
      }
      case 'gitSafety':
        requireComms(isRecord(value) && Object.keys(value).every(field => Object.hasOwn(defaultGitSafety, field)),
          'Invalid Git safety settings.')
        for (const [field, flag] of Object.entries(value)) room.gitSafety[field] = booleanField(flag, field)
        break
      case 'executionTarget':
        requireComms(value === 'local' || value === 'instabox', 'Choose a supported execution target.')
        room.executionTarget = value
        break
      case 'snapshotBeforeRun':
        room.snapshotBeforeRun = booleanField(value, key)
        break
      default:
        requireComms(false, 'Unsupported room setting.')
    }
  }
  if (room.roomType !== 'workspace') {
    requireComms(!Object.hasOwn(patch, 'executionTarget') && !Object.hasOwn(patch, 'snapshotBeforeRun'),
      'Execution targets are available in workspace rooms.')
    delete room.executionTarget
    delete room.snapshotBeforeRun
  } else {
    room.executionTarget ??= 'local'
    requireComms(room.executionTarget !== 'instabox' || room.members.some(agent => instaboxAgents.includes(agent)),
      'Choose Claude Code or Codex as a member for an InstaBox room.')
  }
  if (room.workspaceDir !== oldDirectory) room.branch = null
  return room
}

export function createRoom(body) {
  requireComms(isRecord(body), 'Expected a room object.')
  const { kind = 'group', roomType = 'discussion', ...settings } = body
  requireComms(kind === 'group' && ['discussion', 'workspace'].includes(roomType), 'Choose a group room type.')
  const room = newRoom({ name: '', roomType, members: ['claude', 'codex'] })
  requireComms(Object.hasOwn(settings, 'name'), 'Room name is required.')
  return changeRoom(room, settings)
}

export async function openCommsStore(directory = process.env.MATTIE_DATA_DIR || path.join(homedir(), '.mattie')) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  directory = await realpath(directory)
  const file = path.join(directory, 'comms.json')
  const lock = await writerLock(directory, 'comms')
  try {
    let state
    let changed = false
    try {
      state = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot read comms.json. The original file was preserved.', { cause: error })
      state = { rooms: seedRooms(), messages: [] }
      changed = true
    }
    if (!Array.isArray(state?.rooms) || !Array.isArray(state?.messages)) throw new Error('Invalid comms history.')
    for (const room of state.rooms) {
      if (room.roomType === 'workspace' && !room.executionTarget) { room.executionTarget = 'local'; changed = true }
      if (!room.activeRunId) continue
      room.activeRunId = null
      changed = true
    }
    for (const message of state.messages) {
      if (message.status === 'streaming') {
        message.status = 'aborted'
        changed = true
      }
      for (const card of message.cards ?? []) {
        if (card.type === 'approval' && card.status === 'pending') {
          card.status = 'aborted'
          changed = true
        }
      }
    }
    if (changed) await writeAtomic(file, JSON.stringify(state))
    let tail = Promise.resolve()
    let closed = false
    return {
      select(read) { return structuredClone(read(state)) },
      update(mutate) {
        if (closed) return Promise.reject(new Error('Comms store is closed.'))
        const transaction = tail.then(async () => {
          const draft = structuredClone(state)
          const result = mutate(draft)
          await writeAtomic(file, JSON.stringify(draft))
          state = draft
          return structuredClone(result)
        })
        tail = transaction.catch(() => {})
        return transaction
      },
      async close() {
        if (closed) return
        closed = true
        await tail
        await new Promise(resolve => lock.close(resolve))
      },
    }
  } catch (error) {
    await new Promise(resolve => lock.close(resolve))
    throw error
  }
}
