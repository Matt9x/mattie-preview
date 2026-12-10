import { constants, createReadStream } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { writeAtomic } from '../store.mjs'

const archiveFolder = 'Archive'
const comparable = value => process.platform === 'win32' ? value.toLowerCase() : value
const same = (left,right) => comparable(left) === comparable(right)
const conflict = message => Object.assign(new Error(message),{status:409})

async function info(file) {
  try { return await lstat(file) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function fingerprint(stat) {
  return stat?.isFile() ? [stat.dev,stat.ino,stat.size,stat.mtimeMs].join(':') : undefined
}

async function checkParent(file) {
  const dir = path.dirname(file)
  const current = await realpath(dir)
  if (!same(current,dir)) throw conflict('An archive folder changed after it was selected.')
}

async function digest(file,signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file,{signal})) hash.update(chunk)
  return hash.digest('hex')
}

// link/copy claim the target exclusively. Removing the source completes the move.
// If either file changes before that point, keep both copies for recovery.
async function moveExclusive(from,to,expected,{linkFile,signal,verify}) {
  await Promise.all([checkParent(from),checkParent(to)])
  const source = await info(from)
  if (!expected || fingerprint(source) !== expected) throw conflict('An archive file changed before it could be moved.')
  let copied = false
  try { await linkFile(from,to) }
  catch (error) {
    if (!['EXDEV','ENOTSUP','EOPNOTSUPP','EPERM','EMLINK'].includes(error.code)) throw error
    await copyFile(from,to,constants.COPYFILE_EXCL)
    copied = true
  }
  const destination = fingerprint(await info(to))
  if (copied) {
    const [originalHash,copyHash] = await Promise.all([digest(from,signal),digest(to,signal)])
    if (originalHash !== copyHash) throw conflict('Archive copy verification failed. Both paths were preserved.')
  }
  await verify(destination)
  await Promise.all([checkParent(from),checkParent(to)])
  const [after, target] = await Promise.all([info(from),info(to)])
  if (fingerprint(after) !== expected || !destination || fingerprint(target) !== destination ||
      (copied ? source.size !== target.size : destination !== expected)) {
    throw conflict('An archive file changed during the move. Check both copies before retrying.')
  }
  await unlink(from)
  return destination
}

const folded = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()
const contains = (text, phrase) => Boolean(phrase && (/\p{Script=Han}/u.test(phrase) ? text.includes(phrase) :
  (' ' + text + ' ').includes(' ' + phrase + ' ')))

function classifier(courses, rules) {
  const candidates = courses.filter(course => typeof course.workspaceRoot === 'string' && path.isAbsolute(course.workspaceRoot))
  const options = [...rules.matchAll(/^\s*[-*]?\s*archive\s*:\s*(.+?)\s*=>\s*(.+?)\s*$/gim)]
    .map(([,match,name]) => ({match:folded(match.replace(/^ext\s*:\s*/i,'')),course:candidates.find(course =>
      [course.code,course.name].map(folded).includes(folded(name)))})).filter(rule => rule.match && rule.course)
  return filename => {
    const parsed = path.parse(filename)
    const name = folded(parsed.name), ext = folded(parsed.ext)
    const explicit = options.find(rule => ext === rule.match || contains(name,rule.match))
    if (explicit) return explicit.course
    const matched = candidates.filter(course => [course.code,course.name,...(course.keywords ?? [])].some(term => contains(name,folded(term))))
    return matched.length === 1 ? matched[0] : undefined
  }
}

async function uniquePath(directory, filename, taken, start = 1) {
  const {name,ext} = path.parse(filename)
  for (let counter = start; counter < 10000; counter++) {
    const to = path.join(directory,counter === 1 ? filename : `${name} (${counter})${ext}`)
    if (!taken.has(comparable(to)) && !await info(to)) return {to,counter}
  }
  throw conflict('No free archive name was available.')
}

export function createFileArchiver({directory, getMemory, linkFile = link}) {
  const journalFile = path.join(directory,'file-journal.json')
  let tail = Promise.resolve()
  function serial(work) {
    const result = tail.then(work)
    tail = result.catch(() => {})
    return result
  }
  async function journal() {
    try {
      const data = JSON.parse(await readFile(journalFile,'utf8'))
      if (!Array.isArray(data)) throw new Error('The archive journal must contain a batch list.')
      return data
    } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  }
  const save = batches => writeAtomic(journalFile,JSON.stringify(batches))

  async function recover(batches) {
    let dirty = false
    for (const batch of batches.filter(entry => entry.pending)) {
      const {from,to,undo,expected,targetFingerprint} = batch.pending
      const [previous, next] = await Promise.all([info(from), info(to)])
      if (!previous && targetFingerprint && fingerprint(next) === targetFingerprint) {
        if (undo) batch.moves.find(move => move.from === to && move.to === from).restoredAt = new Date().toISOString()
        else batch.moves.push({from,to,fingerprint:fingerprint(next)})
      } else if (next || fingerprint(previous) !== expected) {
        throw conflict('An interrupted archive move needs inspection. Both paths are recorded in the journal.')
      }
      delete batch.pending
      dirty = true
    }
    if (dirty) await save(batches)
  }

  function transfer(batches,batch,signal) {
    const {from,to,expected} = batch.pending
    return moveExclusive(from,to,expected,{linkFile,signal,verify:async targetFingerprint => {
      batch.pending.targetFingerprint = targetFingerprint
      await save(batches)
    }})
  }

  async function archive(config = {}, {signal} = {}) {
    const dryRun = config.dryRun === true
    if (!config.sourceDir) return {status:'unconfigured',dryRun,moves:[],summary:'No archive source folder is configured.'}
    if (!path.isAbsolute(config.sourceDir)) throw new Error('Use an absolute archive source folder.')
    const source = await realpath(config.sourceDir)
    const memory = await getMemory()
    const classify = classifier(memory.courses ?? [],memory.rules ?? '')
    const files = (await readdir(source,{withFileTypes:true})).filter(file => file.isFile()).map(file => file.name).sort()
    const moves = [], taken = new Set()
    const batch = {batchId:randomUUID(),timestamp:new Date().toISOString(),moves:[]}
    let batches
    if (!dryRun) {
      batches = await journal()
      await recover(batches)
    }
    for (const filename of files) {
      signal?.throwIfAborted()
      const course = classify(filename)
      if (!course) continue
      const root = await realpath(course.workspaceRoot)
      const destination = path.join(root,archiveFolder)
      if (same(source,destination)) continue
      const current = await info(destination)
      if (current && (!current.isDirectory() || !same(await realpath(destination),destination))) {
        throw conflict('The course Archive path must be a regular directory under its workspace.')
      }
      if (!dryRun && !current) await mkdir(destination,{recursive:true})
      const from = path.join(source,filename)
      const expected = fingerprint(await info(from))
      if (!expected) continue
      let candidate = await uniquePath(destination,filename,taken)
      if (!dryRun) {
        if (!batches.includes(batch)) batches.push(batch)
        while (true) {
          signal?.throwIfAborted()
          batch.pending = {from,to:candidate.to,expected}
          await save(batches)
          try {
            const identity = await transfer(batches,batch,signal)
            batch.moves.push({from,to:candidate.to,fingerprint:identity})
          } catch (error) {
            if (error.code !== 'EEXIST') throw error
            delete batch.pending
            await save(batches)
            candidate = await uniquePath(destination,filename,taken,candidate.counter+1)
            continue
          }
          delete batch.pending
          await save(batches)
          break
        }
      }
      taken.add(comparable(candidate.to))
      moves.push({from,to:candidate.to})
    }
    return {status:'ok',dryRun,moves,...(!dryRun && moves.length ? {batchId:batch.batchId}:{}),
      summary:moves.length ? `${dryRun ? 'Would archive' : 'Archived'} ${moves.length} file(s).` : 'No files matched the archive rules.'}
  }

  async function undo({signal,expectedBatchId} = {}) {
    signal?.throwIfAborted()
    const batches = await journal()
    if (expectedBatchId !== undefined && expectedBatchId !== batches.findLast(entry => !entry.undoneAt && (entry.moves.length || entry.pending))?.batchId) {
      throw conflict('The latest archive batch changed. Refresh the journal before undoing it.')
    }
    await recover(batches)
    const batch = batches.findLast(entry => !entry.undoneAt && entry.moves.length)
    if (!batch) throw Object.assign(new Error('There is no archive batch to undo.'),{status:404})
    const restored = []
    const pending = batch.moves.filter(move => !move.restoredAt).reverse()
    for (const move of pending) {
      const [original,archived] = await Promise.all([info(move.from),info(move.to)])
      if (original || fingerprint(archived) !== move.fingerprint) throw conflict('An archive undo path already exists or the archived file changed.')
    }
    for (const move of pending) {
      signal?.throwIfAborted()
      batch.pending = {from:move.to,to:move.from,expected:move.fingerprint,undo:true}
      await save(batches)
      try { await transfer(batches,batch,signal) }
      catch (error) {
        if (error.code === 'EEXIST') {
          delete batch.pending
          await save(batches)
          throw conflict('An archive undo path already exists.')
        }
        throw error
      }
      move.restoredAt = new Date().toISOString()
      delete batch.pending
      restored.push({from:move.to,to:move.from})
      await save(batches)
    }
    batch.undoneAt = new Date().toISOString()
    await save(batches)
    return {batchId:batch.batchId,moves:restored}
  }

  return {
    archive: (config,context) => serial(() => archive(config,context)),
    readJournal: () => serial(journal),
    undo: options => serial(() => undo(options)),
  }
}
