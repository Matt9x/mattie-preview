import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import * as watcher from './windows-notifications.mjs'

const { createObserver, matchesFilter, loopback } = watcher

const toast = (id, overrides = {}) => ({ id: String(id), appName: 'Campus Desk',
  timestamp: '2026-12-03T08:00:00Z', title: 'Course update', body: 'Lecture moved', ...overrides })
test('filters require an exact app name or a case-insensitive non-empty text keyword', () => {
  assert.ok(matchesFilter(toast(1), { apps: ['CAMPUS DESK'] }))
  assert.ok(matchesFilter(toast(1), { keywords: ['LECTURE'] }))
  assert.ok(!matchesFilter(toast(1), { apps: ['Campus'], keywords: [' ', 0] }))
  assert.ok(!matchesFilter(toast(1), undefined))
})
test('WinRT NDJSON events deduplicate and failed matching events remain pending until acknowledged', async () => {
  const observe = createObserver(), calls = []
  const filters = { apps: ['Campus Desk'] }
  const saved = async data => { calls.push(data); return true }
  observe.accept(toast(1), filters)
  observe.accept(toast(1), filters)
  observe.accept(toast(3, { appName: 'Personal messaging' }), filters)
  await observe.flush(filters, saved)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { source: 'win-notification', title: 'Course update', course: 'Campus Desk',
    body: 'Lecture moved', capturedAt: '2026-12-03T08:00:00Z' })
  observe.accept(toast(4), filters)
  await observe.flush(filters, () => false)
  await observe.flush(undefined, saved)
  await observe.flush(filters, saved)
  observe.accept(toast(5), filters)
  await observe.flush({ apps: [] }, saved)
  await observe.flush(filters, saved)
  assert.equal(calls.length, 2)
})
test('watcher endpoint cannot contain URL credentials, paths or an external destination', () => {
  assert.equal(loopback('http://127.0.0.1:4190'), 'http://127.0.0.1:4190')
  for (const bad of ['http://somebody.invalid', 'http://127.0.0.1@outside.invalid', 'http://abc@localhost',
    'https://localhost', 'http://localhost/api', 'http://localhost/?token=x']) assert.throws(() => loopback(bad))
})
test('offline backlog is bounded and only contains previously matched notifications', async () => {
  const observer = createObserver(), settings = { keywords: ['lecture'] }
  for (let i = 1; i <= 300; i++) observer.accept(toast(i, { title: 'Item ' + i }), settings)
  observer.accept(toast(400, { body: 'Personal note' }), settings)
  const sent = []
  await observer.flush(settings, item => { sent.push(item.title); return true })
  assert.equal(sent.length, 256)
  assert.equal(sent[0], 'Item 45')
  assert.equal(sent.at(-1), 'Item 300')
})

test('dry-run reports every complete UTF-8 toast without sending intake', async () => {
  const requests = []
  const events = [
    toast(11, { appName: '课程中心', title: '教务通知', body: '不打印正文' }),
    toast(12, { appName: '桌面提醒', title: '新提醒', body: '新作业已发布' }),
    toast(13, { appName: '天气提醒', title: '晴朗' }),
  ].map(event => JSON.stringify(event) + '\r\n').join('') + JSON.stringify(toast(14, { title: '未完成一行' }))
  const bytes = Buffer.from(events)
  const cut = bytes.indexOf(Buffer.from('课')) + 1
  const source = `process.stdout.write(Buffer.from('${bytes.subarray(0, cut).toString('base64')}', 'base64'));` +
    `setTimeout(() => process.stdout.write(Buffer.from('${bytes.subarray(cut).toString('base64')}', 'base64')), 25);`
  const output = []
  const exitCode = await watcher.runWindowsNotificationWatcher({
    args: ['--dry-run'], platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', MATTIE_BRIDGE_URL: 'http://127.0.0.1:9190', MATTIE_INGEST_TOKEN: 'local-fixture' },
    start: () => spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'pipe'] }),
    requestJson: async (...args) => { requests.push(args); return { apps: ['课程中心'], keywords: ['作业'] } },
    print: line => output.push(line), warn: line => assert.fail(line),
  })

  assert.equal(exitCode, 0)
  assert.deepEqual(requests, [['http://127.0.0.1:9190', '/api/notification-filters']])
  assert.match(output.join('\n'), /课程中心.*教务通知.*[Mm]atched.*app/)
  assert.match(output.join('\n'), /桌面提醒.*新提醒.*[Mm]atched.*keyword/)
  assert.match(output.join('\n'), /天气提醒.*晴朗.*[Ff]iltered.*app.*keyword/)
  assert.doesNotMatch(output.join('\n'), /不打印正文|新作业已发布|未完成一行|\uFFFD/)
})

test('doctor picks Windows PowerShell 5.1 and explains denied access without requesting consent', async () => {
  const output = []
  const exitCode = await watcher.runWindowsNotificationWatcher({
    args: ['--doctor', '--request-access'], platform: 'win32', env: { SystemRoot: 'D:\\Windows' },
    start(exe, args, options) {
      assert.equal(exe, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      assert.ok(args.includes('-NonInteractive'))
      assert.ok(args.includes('-Doctor'))
      assert.ok(!args.includes('-RequestAccess'))
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe'])
      return spawn(process.execPath, ['-e', 'process.stdout.write("Denied\\n"); process.exitCode = 3'], { ...options, env: process.env })
    },
    print: line => output.push(line), warn: line => output.push(line),
  })
  assert.equal(exitCode, 3)
  assert.match(output.join('\n'), /Denied/)
  assert.match(output.join('\n'), /Settings > Privacy & security > Notifications/)
  assert.match(output.join('\n'), /ms-settings:privacy-notifications/)
})

test('doctor returns Allowed only when a permission probe exits successfully', async () => {
  const start = (_exe, _args, options) => spawn(process.execPath, ['-e', 'process.stdout.write("Allowed\\n")'], options)
  const output = []
  const exitCode = await watcher.runWindowsNotificationWatcher({ args: ['--doctor'], platform: 'win32', start,
    print: line => output.push(line), warn: line => assert.fail(line) })
  assert.equal(exitCode, 0)
  assert.match(output.join('\n'), /Allowed/)
})

test('doctor kills a stalled permission check and returns Unavailable', async () => {
  let closed
  const result = await watcher.checkNotificationAccess({ platform: 'win32', timeoutMs: 100, start(_, __, options) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], options)
    closed = once(child, 'close')
    return child
  } })
  assert.equal(result.status, 'Unavailable')
  assert.match(result.detail, /timed out/i)
  assert.equal((await closed)[1], 'SIGKILL')
})

test('doctor identifies a PowerShell authorization failure without exposing process output', async () => {
  const result = await watcher.checkNotificationAccess({ platform: 'win32', start(_exe, _args, options) {
    return spawn(process.execPath, ['-e', 'process.stderr.write("AuthorizationManager check failed. fixture-private-output"); process.exitCode = 1'], options)
  } })
  assert.equal(result.status, 'Unavailable')
  assert.match(result.detail, /could not authorize.*script/)
  assert.doesNotMatch(result.detail, /fixture-private-output/)
})

test('Windows PowerShell emits one five-field NDJSON event per new synthetic toast', { skip: process.platform !== 'win32' }, () => {
  // Load only the pure function's AST; the listener and permission APIs never run.
  const worker = fileURLToPath(new URL('./windows-notifications.ps1', import.meta.url))
  const script = [
    "$ErrorActionPreference='Stop'",
    '$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:MATTIE_PS_FIXTURE,[ref]$null,[ref]$null)',
    '$fn=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq "Write-NewToasts"},$true)',
    '. ([scriptblock]::Create($fn.Extent.Text))',
    "$ast.EndBlock.Statements | Where-Object { $_.Left.Extent.Text -match 'Encoding$' } | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }",
    'if ([Console]::InputEncoding.CodePage -ne 65001 -or [Console]::OutputEncoding.CodePage -ne 65001 -or $OutputEncoding.CodePage -ne 65001) { throw "Expected UTF-8 for all three encodings" }',
    '$binding=[pscustomobject]@{}',
    'Add-Member -InputObject $binding -MemberType ScriptMethod -Name GetTextElements -Value { @([pscustomobject]@{Text="教务通知"},[pscustomobject]@{Text="课程提醒"}) }',
    '$visual=[pscustomobject]@{Binding=$binding}',
    'Add-Member -InputObject $visual -MemberType ScriptMethod -Name GetBinding -Value {param($name) $this.Binding}',
    'function New-FakeToast($id) { [pscustomobject]@{Id=$id;CreationTime=[datetimeoffset]"2026-12-03T08:00:00Z";AppInfo=@{AppUserModelId="a";DisplayInfo=@{DisplayName="课程中心"}};Notification=@{Visual=$visual}} }',
    '$first=[Collections.Generic.HashSet[string]]::new()',
    '$second=[Collections.Generic.HashSet[string]]::new()',
    '$rows=@((New-FakeToast 1),(New-FakeToast 2),(New-FakeToast 2))',
    'Write-NewToasts @($rows[0]) ([Collections.Generic.HashSet[string]]::new()) $first $true',
    'Write-NewToasts $rows $first $second $false',
    'Write-NewToasts $rows $second ([Collections.Generic.HashSet[string]]::new()) $false',
  ].join('\n')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, MATTIE_PS_FIXTURE: worker } })
  assert.equal(result.status, 0, result.stderr)
  const events = result.stdout.trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { id: '2', appName: '课程中心', title: '教务通知', body: '课程提醒',
    timestamp: '2026-12-03T08:00:00.0000000+00:00' })
})
