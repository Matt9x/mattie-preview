import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { chunkMarkdown, extractPdf } from './extractor.mjs'
import { createKnowledgeIndex, formatKnowledgeContext } from './knowledgeIndex.mjs'
import { createDdlGuardian } from '../ddlGuardian.mjs'
import { openStore } from '../store.mjs'
import { openComms } from '../comms/chatOrchestrator.mjs'
import { createVoiceService } from '../voice/voiceService.mjs'

function lecturePdf() {
  const stream = text => `<< /Length ${Buffer.byteLength(text, 'ascii')} >>\nstream\n${text}\nendstream`
  const page = (contents, font) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F ${font} 0 R >> >> /Contents ${contents} 0 R >>`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page(5, 7), page(6, 8),
    stream('BT /F 14 Tf 72 700 Td (Parser lab tokenization) Tj ET'),
    stream('BT /F 14 Tf 72 700 Td <6570636E7ED36784> Tj ET'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [9 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 10 0 R /DW 1000 >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>',
  ]
  let output = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = output.length
    output += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = output.length
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) output += `${String(offset).padStart(10, '0')} 00000 n \n`
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(output, 'ascii')
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mattie-knowledge-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dataDir = path.join(directory, 'state')
  const lectures = path.join(directory, 'lectures')
  const other = path.join(directory, 'other')
  await Promise.all([mkdir(lectures), mkdir(other)])
  const index = createKnowledgeIndex({ dataDir })
  await index.setKnowledgeFolders([
    {id:'lectures', path:lectures, label:'Lectures', courseCode:'CS101', enabled:true},
    {id:'other', path:other, label:'Other', courseCode:'CS202', enabled:true},
  ])
  return { index, dataDir, directory, lectures, other }
}

test('Markdown chunks preserve heading hierarchy and line citations', () => {
  const filePath = path.resolve('Notes.markdown')
  const text = '# Data Structures\r\n\r\n## Trees ###\r\nBinary nodes\r\n### Traversal in C#\r\n' +
    'Walk left and right through each child.\r\n'.repeat(35) + '```md\r\n# not a heading\r\n```\r\n'
  const chunks = chunkMarkdown(text, filePath)
  assert.equal(chunks[0].filePath, filePath)
  assert.equal(chunks[0].sectionTitle, 'Trees')
  assert.equal(chunks[0].lineStart, 3)
  assert.equal(chunks[0].citation, 'Notes.markdown § Trees')
  assert.ok(chunks.length >= 3)
  assert.ok(chunks.slice(1).every(chunk => chunk.sectionTitle === 'Traversal in C#' && chunk.text.length <= 900))
  assert.equal(chunks[1].lineStart, 5)
  assert.ok(chunks[2].lineStart > chunks[1].lineStart)
})

test('PDF extracts English and built-in CJK encodings on their exact original pages', async () => {
  const chunks = await extractPdf(lecturePdf(), path.resolve('Week04.pdf'))
  assert.deepEqual(chunks.map(chunk => [chunk.page, chunk.citation, chunk.text]), [
    [1, 'Week04.pdf · p.1', 'Parser lab tokenization'],
    [2, 'Week04.pdf · p.2', '数据结构'],
  ])
})

test('incremental refresh reuses unchanged files, updates changed content, and drops deleted files', async t => {
  const {index, dataDir, lectures, other} = await fixture(t)
  const notes = path.join(lectures, 'Notes.md')
  const broken = path.join(lectures, 'broken.pdf')
  await mkdir(path.join(lectures, 'node_modules'))
  await mkdir(path.join(lectures, '.private'))
  await Promise.all([
    writeFile(notes, '# Parser lab\nParser partitions; 数据结构采用递归算法。'),
    writeFile(path.join(other, 'Other.md'), '# Trees\nExplain how the nonrecursive allocators work.'),
    writeFile(path.join(lectures, 'node_modules', 'Ignored.md'), '# GhostDependency'),
    writeFile(path.join(lectures, '.private', 'Ignored.md'), '# HiddenSource'),
    writeFile(broken, 'plain text with a PDF extension'),
  ])
  const first = await index.reindexKnowledge()
  assert.equal(first.updatedFiles, 3)
  assert.equal(first.chunkCount, 2)
  assert.ok(first.warnings.some(warning => warning.filePath === broken && /PDF/i.test(warning.message)))
  assert.equal((await index.searchKnowledge('HiddenSource')).length, 0)
  assert.equal((await index.searchKnowledge('GhostDependency')).length, 0)
  assert.equal((await index.searchKnowledge('数据结构'))[0].citation, 'Notes.md § Parser lab')
  assert.equal((await index.searchKnowledge('partitioning'))[0].filePath, notes)
  assert.deepEqual(await index.searchKnowledge('How is the quadrature calculated?'), [])
  assert.deepEqual(await index.searchKnowledge('partition', {courseCode:'CS202'}), [])
  const persisted = JSON.parse(await readFile(path.join(dataDir, 'knowledge-index.json'), 'utf8'))
  const record = persisted.files.find(file => file.filePath === notes)
  assert.match(record.sha256, /^[a-f0-9]{64}$/)
  assert.equal(typeof record.mtimeMs, 'number')
  const restarted = createKnowledgeIndex({dataDir})
  assert.equal((await restarted.reindexKnowledge()).unchangedFiles, 3)
  await Promise.all([writeFile(notes, '# Rust lab\nOwnership and borrowing.'), unlink(broken)])
  const updated = await restarted.reindexKnowledge()
  assert.deepEqual([updated.unchangedFiles, updated.updatedFiles, updated.removedFiles], [1, 1, 1])
  assert.equal((await restarted.searchKnowledge('ownership'))[0].citation, 'Notes.md § Rust lab')
  assert.deepEqual(await restarted.searchKnowledge('partition'), [])
})

test('knowledge context keeps complete bracketed citations within the prompt budget', () => {
  const context = formatKnowledgeContext(Array.from({length:6}, (_, i) => ({
    citation: `Lecture.pdf · p.${i+1}`, snippet:'数据结构 '.repeat(150),
  })))
  assert.ok(context.length <= 2800)
  assert.match(context, /\[Lecture\.pdf · p\.1\]/)
  assert.match(context, /cite/i)
  assert.match(context, /evidence/i)
  assert.equal(formatKnowledgeContext([]), '')
})

test('Mattie Lead uses indexed citations in typed and voice replies without a model API', {timeout:5000}, async t => {
  const {index, dataDir, lectures} = await fixture(t)
  await writeFile(path.join(lectures, 'Week04.pdf'), lecturePdf())
  await index.reindexKnowledge()
  const settings = { plannerMode:'heuristic' }
  const typed = Promise.withResolvers()
  const comms = await openComms({ dataDir, searchKnowledge:index.searchKnowledge, getSettings:()=>settings,
    emit(event, payload) {
      if (event === 'comms_message' && payload.message.senderId === 'lead' && payload.message.status === 'done') {
        typed.resolve(payload.message)
      }
    },
  })
  t.after(() => comms.close())
  const [status] = await comms.route('POST', '/api/comms/rooms/dm-lead/messages', {content:'Explain Parser lab tokenization'})
  assert.equal(status, 202)
  assert.match((await typed.promise).content, /Parser lab tokenization.*\[Week04\.pdf · p\.1\]/s)
  const voice = createVoiceService({getSettings:()=>settings, command:comms.voiceCommand})
  const reply = await voice.command({transcript:'Explain Parser lab tokenization'})
  assert.match(reply.replyText, /\[Week04\.pdf · p\.1\]/)
  assert.match(reply.spokenSummary, /Parser lab tokenization/)
  assert.doesNotMatch(reply.spokenSummary, /\[Week04\.pdf/)
})

test('24h guardian drafts a new SPEC citing matching course PDF pages and Markdown sections', async t => {
  const {index, dataDir, directory, lectures, other} = await fixture(t)
  const workspaceRoot = path.join(directory, 'coursework')
  await Promise.all([
    mkdir(workspaceRoot),
    writeFile(path.join(lectures, 'Week04.pdf'), lecturePdf()),
    writeFile(path.join(lectures, 'Lab.md'), '# Parser lab\nImplement the tokenizer.'),
    writeFile(path.join(other, 'Other.md'), '# Parser lab\nParser lab tokenizer.'),
  ])
  await index.reindexKnowledge()
  const store = await openStore(dataDir)
  t.after(() => store.close())
  const now = Date.parse('2026-12-03T08:00:00Z')
  await store.update(state => state.todos.push({
    id:'lab-one', title:'Parser lab', course:'Systems', status:'ready',
    dueAt:new Date(now + 20 * 3600000).toISOString(), requirements:['Implement the parser'],
  }))
  const guardian = createDdlGuardian({
    store, searchKnowledge:index.searchKnowledge,
    memory:{ read:async () => ({ courses:[{code:'CS101', name:'Systems', workspaceRoot}] }), buildMemoryContext:async () => '' },
    askGate:() => assert.fail('A new SPEC requires no gate'), reportSlot:async () => {},
    postReport:async () => {}, emitAlert:async () => {}, signal:new AbortController().signal, now:() => now, sanitize:String,
  })
  await guardian.tick()
  const todo = store.select(({todos}) => todos[0])
  assert.equal(todo.ddlPrepStatus, 'drafted')
  const spec = await readFile(path.join(todo.targetDir, 'SPEC.md'), 'utf8')
  assert.match(spec, /\[Week04\.pdf · p\.1\]/)
  assert.match(spec, /\[Lab\.md § Parser lab\]/)
  assert.doesNotMatch(spec, /Other\.md/)
})
