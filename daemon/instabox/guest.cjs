const { lstatSync, statfsSync, readFileSync, writeFileSync, mkdirSync, rmSync, readlinkSync } = require('node:fs')
const { spawn, spawnSync } = require('node:child_process')
const { lookup } = require('node:dns/promises')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')

const [, operation, id] = process.argv
if (!/^mattie-[a-f\d-]{36}$/.test(id)) process.exit(1)
const root = '/dev/shm/' + id
const cwd = root + '/workspace'
const home = root + '/home'
const pidFile = root + '/process'
const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
  XDG_STATE_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: root, LANG: 'C.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }

function git(args, options) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, ...options })
  if (result.status !== 0 || result.error) throw new Error('Unable to assemble the guest workspace diff.')
  return result.stdout
}

function terminate() {
  try {
    const pid = Number(readFileSync(pidFile, 'utf8'))
    const processCwd = readlinkSync('/proc/' + pid + '/cwd')
    if (Number.isSafeInteger(pid) && pid > 1 && (processCwd === cwd || processCwd.startsWith(cwd + '/'))) process.kill(-pid, 'SIGKILL')
  } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error }
}

async function command(executable, args, input, variables = {}, timeout = 550_000) {
  const child = spawn(executable, args, { cwd, env: { ...env, ...variables }, detached: true, stdio: ['pipe', 'inherit', 'inherit'] })
  if (child.pid) writeFileSync(pidFile, String(child.pid), { mode: 0o600 })
  function stop() { try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error } }
  const timer = setTimeout(stop, timeout)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', code => { stop(); resolve(code ?? 1) })
    })
  } finally {
    clearTimeout(timer)
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
    rmSync(pidFile, { force: true })
  }
}

async function publicAddress(host) {
  if (!host || !host.includes('.') || host.endsWith('.localhost')) throw new Error('Patrol destination is not public.')
  const addresses = await lookup(host, { all: true, family: 4 })
  if (!addresses.length || addresses.some(({ address }) => {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && [0, 168].includes(b)) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && [18, 19].includes(b))
  })) throw new Error('Patrol destination is not public.')
  return addresses[0].address
}

async function chromium(url) {
  const first = new URL(url)
  if (!['http:', 'https:'].includes(first.protocol) || first.username || first.password || first.port) throw new Error('Invalid patrol URL.')
  await publicAddress(first.hostname)
  const server = http.createServer(async (request, response) => {
    try {
      const target = new URL(request.url)
      if (target.protocol !== 'http:' || target.port || target.username || target.password) throw new Error('Invalid patrol URL.')
      const address = await publicAddress(target.hostname)
      const upstream = http.request({ host: address, port: 80, method: request.method, path: target.pathname + target.search,
        headers: { ...request.headers, host: target.hostname }, timeout: 12_000 }, result => {
        response.writeHead(result.statusCode, result.headers)
        result.pipe(response)
      })
      upstream.on('error', () => response.destroy())
      upstream.on('timeout', () => upstream.destroy())
      request.pipe(upstream)
    } catch { response.writeHead(403).end() }
  })
  server.on('connect', async (request, socket, head) => {
    socket.on('error', () => {})
    try {
      const host = /^([a-z\d.-]+):443$/i.exec(request.url)?.[1]
      const upstream = net.connect(443, await publicAddress(host))
      upstream.on('error', () => socket.destroy())
      socket.on('close', () => upstream.destroy())
      upstream.on('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(head)
        upstream.pipe(socket).pipe(upstream)
      })
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  try {
    return await command('chromium', ['--headless', '--disable-quic', '--disable-background-networking',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--proxy-bypass-list=<-loopback>',
      '--proxy-server=http://127.0.0.1:' + server.address().port, '--user-data-dir=' + home, '--dump-dom', url], '', {}, 45_000)
  } finally { server.closeAllConnections(); server.close() }
}

function testForWorkspace() {
  const regular = name => lstatSync(path.join(cwd, name), { throwIfNoEntry: false })?.isFile()
  if (regular('package.json') && lstatSync(cwd + '/package.json').size < 512 * 1024 &&
    JSON.parse(readFileSync(cwd + '/package.json', 'utf8')).scripts?.test) return ['npm', 'test']
  if (regular('Cargo.toml')) return ['cargo', 'test']
  if (regular('go.mod')) return ['go', 'test', './...']
  if (regular('pytest.ini') || regular('pyproject.toml')) return ['python3', '-m', 'pytest']
}

async function dispatch() {
  if (operation === 'cleanup') {
    terminate()
    rmSync(root, { force: true, recursive: true })
    return
  }
  if (operation === 'prepare') {
    if (statfsSync('/dev/shm').type !== 0x01021994) throw new Error('InstaBox guest needs a memory-backed workspace.')
    const files = JSON.parse(readFileSync(0, 'utf8'))
    mkdirSync(root, { mode: 0o700 })
    mkdirSync(home, { mode: 0o700 }); mkdirSync(cwd, { mode: 0o700 })
    for (const file of files) {
      const output = path.resolve(cwd, file.path)
      if (!output.startsWith(cwd + '/') || file.path.split('/').includes('.git')) throw new Error('Unsafe source archive path.')
      mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 })
      writeFileSync(output, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 })
    }
    if (files.length) {
      git(['init', '-q'])
      git(['add', '-f', '--', '.'])
      writeFileSync(root + '/tree', git(['write-tree']).trim(), { mode: 0o600 })
    }
    return
  }
  if (operation === 'patch') {
    const baseline = readFileSync(root + '/tree', 'utf8')
    const gitPolicy = ['-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false']
    git([...gitPolicy, 'add', '--intent-to-add', '--', '.'])
    const result = git([...gitPolicy, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--binary', baseline, '--', '.'])
    if (result) process.stdout.write(result)
    return
  }
  const request = JSON.parse(readFileSync(0, 'utf8'))
  if (operation === 'browser') { process.exitCode = await chromium(request.url); return }
  const [name, ...args] = {
    claude: ['claude', '-p', '--no-session-persistence'],
    codex: ['codex', '-a', 'never', 'exec', '--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '--sandbox', 'workspace-write', '-'],
    bash: ['bash', '--noprofile', '--norc', '-s'],
  }[request.provider] ?? []
  if (!name) throw new Error('Unsupported InstaBox provider.')
  const keyName = { claude: 'ANTHROPIC_API_KEY', codex: 'OPENAI_API_KEY' }[name]
  const key = keyName && process.env[keyName]
  process.exitCode = await command(name, args, request.prompt, key ? { [keyName]: key } : {})
  if (!process.exitCode && (request.testCommand || ['scaffold', 'repair'].includes(request.role))) {
    const tests = request.testCommand ?? testForWorkspace()
    if (!tests) { process.stderr.write('No InstaBox workspace test command was found.\n'); process.exitCode = 1; return }
    const [test, ...testArgs] = tests
    process.stdout.write('Running tests in InstaBox.\n')
    process.exitCode = await command(test, testArgs, '', {}, 150_000)
  }
}

dispatch().catch(() => { process.stderr.write('InstaBox guest operation failed.\n'); process.exitCode = 1 })
