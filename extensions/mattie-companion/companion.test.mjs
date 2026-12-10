import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { parseHTML } from 'linkedom'
import './extractors.js'
import { bridgeOrigin, sendNew, transmit } from './service-worker.js'

const { extractItems, sourceFor } = globalThis.MattieExtractors
const moodle = 'https://moodle.scnu.edu.cn'
const abdn = 'https://abdn.blackboard.com'
function extract(html, href, options) {
  const { document } = parseHTML('<!doctype html><html><head><title>Course desk</title></head><body>' + html + '</body></html>')
  return extractItems(document, href, options)
}
test('SCNU assignment extracts its course, deadline, instructions and safe attachment', () => {
  const items = extract('<nav><a href="/course/view.php?id=7">数值方法</a></nav><main><h1>练习二</h1>' +
    '<div id="intro"><p>提交一页说明。</p><a href="/pluginfile.php/34/spec.pdf?sesskey=private">题目 PDF</a></div>' +
    '<table><tr><th>截止时间</th><td>2026年12月12日 17:00</td></tr></table></main>', moodle + '/mod/assign/view.php?id=12')
  assert.equal(items.length, 1)
  assert.equal(items[0].source, 'scnu-moodle')
  assert.equal(items[0].course, '数值方法')
  assert.equal(items[0].title, '练习二')
  assert.match(items[0].body, /提交一页说明/)
  assert.equal(items[0].rawDueText, '2026年12月12日 17:00')
  assert.deepEqual(items[0].attachments, [{ name: '题目 PDF', url: moodle + '/pluginfile.php/34/spec.pdf' }])
})
test('SCNU timeline and an assignment table yield individual items', () => {
  for (const html of ['<div data-region="event-list-item"><span class="coursename">Algebra</span><a href="/mod/assign/view.php?id=8">Sets</a><time datetime="2026-12-12">Sat</time></div>',
    '<table><tr><td><a href="/mod/assign/view.php?id=8">Sets</a></td><td class="due-date">12 Dec</td></tr></table>',
    '<table><thead><tr><th>作业</th><th>截止时间</th></tr></thead><tbody><tr><td><a href="/mod/assign/view.php?id=8">Sets</a></td><td>12 Dec</td></tr></tbody></table>']) {
    const [item] = extract(html, moodle + '/my/', { auto: true })
    assert.equal(item.title, 'Sets')
    assert.ok(item.rawDueText)
    assert.equal(item.url, moodle + '/mod/assign/view.php?id=8')
  }
})
test('SCNU Moodle 4 quiz resolves the breadcrumb, closing time and description attachments', () => {
  const [item] = extract('<main><div class="breadcrumb"><a href="/">首页</a><a href="/course/view.php?id=7">操作系统</a><span>期末测验</span></div>' +
    '<div class="page-header-headings"><h1>期末测验</h1></div><section class="activity-description">请提交实验报告。<a href="/resources/23">实验模板</a></section>' +
    '<div class="activity-dates"><p>开放时间：2026年12月1日 08:00</p></div><table class="generaltable submissionstatustable"><tr><th>关闭时间</th>' +
    '<td>2026年12月15日 星期二 23:59</td></tr></table><div class="fileuploadsubmission"><a href="/resource/42">实验附件</a></div></main>',
  moodle + '/mod/quiz/view.php?id=42', { auto: true })
  assert.equal(item.title, '期末测验')
  assert.equal(item.course, '操作系统')
  assert.equal(item.rawDueText, '2026年12月15日 星期二 23:59')
  assert.match(item.body, /请提交实验报告。/)
  assert.deepEqual(item.attachments.map(({ name }) => name), ['实验模板', '实验附件'])
  const [dashboard] = extract('<div class="event-list-item"><a href="/mod/quiz/view.php?id=42">期末测验</a>' +
    '<time datetime="2026-12-15T23:59:00+08:00">23:59</time></div>', moodle + '/my/', { auto: true })
  assert.equal(dashboard.rawDueText, '2026-12-15T23:59:00+08:00')
})
test('Blackboard Ultra stream captures multiple independent entries and a document with attachments', () => {
  const card = id => '<li data-stream-entry-id="' + id + '"><span class="course-name">History</span>' +
    '<h3 class="stream-title">Week ' + id + '</h3><a href="/ultra/courses/_9/outline/assessment/' + id + '">Open</a>' +
    '<div class="due-date">Due 14 December</div></li>'
  const stream = extract('<main><ol>' + card(1) + card(2) + '</ol></main>', abdn + '/ultra/stream', { auto: true })
  assert.deepEqual(stream.map(item => item.title), ['Week 1', 'Week 2'])
  assert.notEqual(stream[0].url, stream[1].url)
  assert.equal(stream[1].course, 'History')
  assert.equal(stream[1].rawDueText, 'Due 14 December')
  const [doc] = extract('<main><h1>Essay brief</h1><bb-document>Read the chapter<a href="/bbcswebdav/xid-100">Rubric</a></bb-document></main>',
    abdn + '/ultra/courses/_9/outline/document/_10', { auto: true })
  assert.equal(doc.title, 'Essay brief')
  assert.match(doc.body, /Read the chapter/)
  assert.equal(doc.attachments[0].name, 'Rubric')
})
test('Blackboard analytics stream cards and assessment panels preserve UK deadlines', () => {
  const [card] = extract('<main><article data-analytics-id="activity-stream-card"><span class="course-name">History</span>' +
    '<h3>Primary sources</h3><a href="/ultra/courses/_9/outline/assessment/_10">Open</a>' +
    '<p class="stream-dueDate">11 Dec 2026, 17:00</p></article></main>', abdn + '/ultra/stream', { auto: true })
  assert.equal(card.title, 'Primary sources')
  assert.equal(card.rawDueText, '11 Dec 2026, 17:00')
  const [panel] = extract('<main><h1>Course Content</h1><aside data-analytics-id="assessment-detail-panel">' +
    '<h2 data-analytics-id="assessment-title">Primary sources</h2><span class="course-name">History</span>' +
    '<dl><dt>Closes</dt><dd>15/12/2026 17:00</dd></dl><div class="assignment-content">Read the article.</div></aside></main>',
  'https://myaberdeen.abdn.ac.uk/ultra/courses/_9/outline', { auto: true })
  assert.equal(panel.title, 'Primary sources')
  assert.equal(panel.rawDueText, '15/12/2026 17:00')
  assert.match(panel.body, /Read the article/)
})

test('Blackboard retries during a late render and reads accessible same-origin frames only', async () => {
  const href = abdn + '/ultra/courses/_9/outline'
  const { document } = parseHTML('<html><body><main><h1>Course Content</h1></main>' +
    '<iframe></iframe><iframe></iframe><iframe></iframe></body></html>')
  const [foreign, inaccessible, frame] = document.querySelectorAll('iframe')
  const { document: foreignDoc } = parseHTML('<bb-assignment><h2>Foreign assessment</h2></bb-assignment>')
  Object.defineProperties(foreign, { contentDocument: { value: foreignDoc }, contentWindow: { value: { location: { href: 'https://example.org/' } } } })
  Object.defineProperty(inaccessible, 'contentDocument', { get() { throw new Error('cross origin') } })
  const { document: frameDoc } = parseHTML('<html><body><main></main></body></html>')
  Object.defineProperties(frame, { contentDocument: { value: frameDoc }, contentWindow: { value: { location: { href: href + '/assessment/_10' } } } })
  const { waitForItems } = globalThis.MattieExtractors
  assert.equal(typeof waitForItems, 'function')
  const pending = waitForItems(document, href, { auto: true, timeoutMs: 400 })
  setTimeout(() => { frameDoc.querySelector('main').innerHTML = '<bb-assignment><h2>Late assessment</h2><p class="dueDate">Due: 15 Dec 2026, 17:00</p></bb-assignment>' }, 40)
  const items = await pending
  assert.deepEqual(items.map(item => item.title), ['Late assessment'])
  assert.equal(items[0].rawDueText, 'Due: 15 Dec 2026, 17:00')
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await waitForItems(document, href, { auto: true, signal: controller.signal }), [])
})

test('DOM debug exports structural selectors and allowlisted labels without private strings', () => {
  const { document } = parseHTML('<html><body><main><h1>Jane Student (student@example.org)</h1>' +
    '<section class="activity-description jane-student tokenABC-Secret" data-analytics-id="secretStudent" data-jane-student="secretStudent">' +
    '<p>Private coursework instructions ' + 'c'.repeat(1200) + '</p><table class="submissionstatustable"><tr><th>截止时间</th><td>2026年12月15日 星期二 23:59</td></tr></table>' +
    '<h2 class="due-date">Due date: 15 Dec 2026, 17:00 — Jane Student</h2><input value="cookie=ABC123"><a href="https://student.example.org/?token=secretStudent">Jane</a></section></main></body></html>')
  const { debugSnapshot } = globalThis.MattieExtractors
  assert.equal(typeof debugSnapshot, 'function')
  const output = JSON.stringify(debugSnapshot(document, moodle + '/my/?token=secretStudent'))
  assert.match(output, /"tag":"h1"/)
  for (const label of ['activity-description', 'submissionstatustable', 'data-analytics-id', '截止时间', 'Due date']) assert.ok(output.includes(label), label)
  assert.doesNotMatch(output, /Jane|jane|student@example|secretStudent|tokenABC|cookie|ABC123|Private coursework|2026|cccccc/i)
})
test('manual generic clipping respects selection and safe canonical; automatic capture ignores ordinary pages and login views', () => {
  const { document } = parseHTML('<html><head><title>Lab guide</title><link rel="canonical" href="/guide"></head><body><main><p>Summary</p></main></body></html>')
  const [clip] = extractItems(document, 'https://research.example/guide?utm_source=mail', { selection: 'A selected sentence.' })
  assert.equal(clip.body, 'A selected sentence.')
  assert.equal(clip.source, 'web-clip')
  assert.equal(clip.url, 'https://research.example/guide')
  document.querySelector('link').setAttribute('href', 'https://elsewhere.example/')
  assert.equal(extractItems(document, 'https://research.example/guide')[0].url, 'https://research.example/guide')
  assert.deepEqual(extractItems(document, 'https://research.example/guide', { auto: true }), [])
  assert.deepEqual(extractItems(document, moodle + '/login/index.php', { auto: true }), [])
  assert.equal(sourceFor('https://abdn.blackboard.com.attacker.invalid/ultra'), '')
  assert.equal(sourceFor('https://www.abdn.ac.uk/elsewhere'), '')
  assert.equal(sourceFor('https://myaberdeen.abdn.ac.uk/ultra'), 'abdn-blackboard')
})
test('durable dedup survives restart, bounds stored keys, and retries failed deliveries', async () => {
  let saved = Array.from({ length: 2048 }, (_, i) => String(i)), sends = 0
  const one = { source: 'web-clip', title: 'A', body: 'selected', url: 'https://example.org/' }
  const persist = keys => { saved = keys }
  const ok = async () => { sends++; return { duplicate: false } }
  await assert.rejects(sendNew([one], saved, () => { throw new Error('offline') }, persist))
  assert.equal((await sendNew([one, one], saved, ok, persist)).duplicates, 1)
  assert.equal(saved.length, 2048)
  assert.equal((await sendNew([one], saved, ok, persist)).added, 0)
  assert.equal(sends, 1)
  assert.ok(!saved.includes('0'))
  assert.ok(!saved.join('').includes('selected'))
})
test('manifest limits automatic access to optional LMS domains and manual capture has activeTab', async () => {
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.ok(manifest.permissions.includes('activeTab'))
  assert.ok(!manifest.content_scripts)
  assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*', 'http://localhost/*'])
  assert.deepEqual(manifest.optional_host_permissions, ['*://moodle.scnu.edu.cn/*','*://*.blackboard.com/*',
    '*://myaberdeen.abdn.ac.uk/*','*://www.abdn.ac.uk/myaberdeen*'])
})
test('popup preview and DOM debug stay dry; capture uses edited fields and rejects a stale preview', async t => {
  const previousChrome = globalThis.chrome
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.chrome = previousChrome; globalThis.fetch = previousFetch })
  const tab = { id: 17, url: moodle + '/mod/assign/view.php?id=42' }
  const item = { source: 'scnu-moodle', course: 'Lab', title: 'Old title', rawDueText: 'Before', body: 'Some work', url: tab.url, attachments: [] }
  let listen, sent, inspections = 0
  globalThis.chrome = {
    runtime: { id: 'fixture', getURL: name => 'chrome-extension://fixture/' + name, onMessage: { addListener: listener => { listen = listener } } },
    tabs: { query: async () => [tab] },
    storage: { local: { setAccessLevel: async () => {}, set: async () => {}, get: async defaults => ({ ...defaults, origin: 'http://127.0.0.1:4191', token: 'fixture' }) } },
    scripting: { executeScript: async ({ args }) => {
      if (!args) return []
      inspections++
      return [{ result: args[0] === 'debug' ? { version: 1, frames: [] } : { href: tab.url, items: [item] } }]
    } },
  }
  globalThis.fetch = async (_, options) => { sent = JSON.parse(options.body); return { ok: true, json: async () => ({ duplicate: false }) } }
  await import('./service-worker.js?popup-fixture')
  const message = msg => new Promise(resolve => listen(msg, { id: 'fixture', url: chrome.runtime.getURL('popup.html') }, resolve))
  const preview = await message({ type: 'preview' })
  assert.equal(preview.ok, true)
  assert.equal(preview.items[0].title, 'Old title')
  assert.equal((await message({ type: 'debug' })).snapshot.version, 1)
  assert.equal(sent, undefined)
  const edited = { ...preview, items: [{ ...preview.items[0], title: 'Edited title', rawDueText: '2026-12-15 23:59' }] }
  assert.equal((await message({ type: 'clip', preview: edited })).added, 1)
  assert.equal(inspections, 2)
  assert.equal(sent.title, 'Edited title')
  assert.equal(sent.rawDueText, '2026-12-15 23:59')
  tab.url = moodle + '/mod/assign/view.php?id=43'
  assert.equal((await message({ type: 'clip', preview: edited })).ok, false)
})
test('HTTP transport posts only to local ingest with Bearer auth and rejects redirects', async t => {
  let received
  const server = http.createServer((req, res) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      received = { method: req.method, path: req.url, auth: req.headers.authorization, body: data ? JSON.parse(data) : null }
      if (received.path === '/health') { res.end('{"ok":true}'); return }
      if (received.body.title === 'redirect') { res.writeHead(302, { Location: '/untrusted' }); res.end(); return }
      res.end('{"duplicate":false}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const config = { origin: 'http://127.0.0.1:' + server.address().port, token: 'test-only' }
  const item = { title: 'Fixture', source: 'web-clip' }
  await transmit(config)
  assert.deepEqual(received, { method: 'GET', path: '/health', auth: 'Bearer test-only', body: null })
  await transmit(config, item)
  assert.deepEqual(received, { method: 'POST', path: '/api/ingest', auth: 'Bearer test-only', body: item })
  await assert.rejects(transmit(config, { title: 'redirect' }))
  assert.equal(received.path, '/api/ingest')
  for (const bad of ['https://external.example', 'http://localhost@external.example', 'http://user@localhost',
    'http://127.0.0.1/path', 'http://localhost/?token=x']) assert.throws(() => bridgeOrigin(bad))
})
