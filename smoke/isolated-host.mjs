import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkedPath, contains } from '../lib/paths.js'

const mode = process.argv[2]
assert.ok(mode === 'prepare' || mode === 'test', 'usage: node smoke/isolated-host.mjs prepare <test-dir> | test <prepared-run-dir>')
const provided = checkedPath(process.argv[3], { kind: 'dir' })
const source = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
assert.ok(!contains(source, provided) && !contains(provided, source), 'test files must live outside the source directory')
// 这三个位置随安装方式而变，用环境变量指定；默认值只覆盖 Windows 桌面版的默认安装路径。
const electron = process.env.DSH_ELECTRON || (process.platform === 'win32' ? 'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe' : '')
const cli = process.env.DSH_DESKTOP_CLI || (process.platform === 'win32' ? 'C:/Program Files/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js' : '')
const python = process.env.MEMEX_TEST_PYTHON || (process.platform === 'win32' ? 'python.exe' : 'python3')
const browser = fileURLToPath(new URL('browser-smoke.py', import.meta.url))
const mockSource = fileURLToPath(new URL('host-mock.mjs', import.meta.url))
const profile = 'memex-e2e'
const run = mode === 'prepare' ? mkdtempSync(path.join(provided, 'memex-run-')) : provided
assert.ok(/^memex-run-[a-z0-9]+$/i.test(path.basename(run)))
const parent = path.dirname(run)
const workspace = path.join(run, 'workspace')
const home = path.join(run, 'dsh-home')
const agents = path.join(run, 'agents')
const root = path.join(run, 'fixture-memory')
const dataDir = path.join(run, 'plugin-data')
const configDir = path.join(home, 'profiles', profile)
const manifestPath = path.join(configDir, 'package.json')
const receiptPath = path.join(run, 'preflight.json')
const slash = (value) => value.replaceAll('\\', '/')
const envBase = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|pathext|os|processor_architecture|systemdrive|number_of_processors|programfiles(?:\(x86\))?|commonprogramfiles(?:\(x86\))?|programdata)$/i.test(key)))
const env = { ...envBase, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: slash(home), DSH_AGENTS_HOME: slash(agents),
  DSH_TELEMETRY_DISABLED: '1', TEMP: path.join(run, 'temp'), TMP: path.join(run, 'temp'),
  NPM_CONFIG_USERCONFIG: slash(path.join(run, 'npmrc')), NPM_CONFIG_GLOBALCONFIG: slash(path.join(run, 'npmrc')) }
const cliArgs = (args) => ['--expose-internals', cli, ...args]
const safeTrace = (text) => String(text).replace(/https?:\/\/[^\s\x1b]+/g, (url) => url.replace(/[?#].*$/, ''))

function invoke(args, label) {
  const result = spawnSync(electron, cliArgs(args), { cwd: workspace, env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
  assert.equal(result.error, undefined, `${label} could not execute: ${result.error?.code}`)
  if (result.status !== 0) {
    console.error(safeTrace(result.stderr || result.stdout || '').slice(-6000))
    throw new Error(`${label} exited ${result.status}`)
  }
  return result.stdout
}

function prepare() {
  const version = JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8')).version
  assert.match(version, /^\d+\.\d+\.\d+$/)
  const pkg = path.join(parent, `dsh-memex-${version}.tgz`)
  checkedPath(pkg, { kind: 'file' })
  for (const dir of [workspace, home, agents, dataDir, env.TEMP]) mkdirSync(dir)
  cpSync(fileURLToPath(new URL('../test-fixture/记忆库/', import.meta.url)), root, { recursive: true, errorOnExist: true, force: false })
  mkdirSync(path.join(root, '02-事'), { recursive: true })
  writeFileSync(path.join(root, '02-事', '记忆库.md'), '# 记忆库\n', { flag: 'wx' })
  const node = path.join(root, '01-人', '咖喱饭.md')
  const initial = readFileSync(node, 'utf8')
  const aged = initial.replaceAll('2026-11-29', '2026-10-01')
  assert.notEqual(initial, aged, 'fixture must exercise actual decay')
  writeFileSync(node, aged, 'utf8')
  const mock = path.join(run, 'host-mock.mjs')
  cpSync(mockSource, mock, { errorOnExist: true, force: false })
  writeFileSync(env.NPM_CONFIG_USERCONFIG, '', { flag: 'wx' })
  assert.equal(existsSync(configDir), false)
  const template = invoke(['--profile', profile, '--from-default-profile', 'web', '--dump-config'], 'initialize isolated profile')
  assert.ok(template.includes("name: '@deepseek-ai/dsh-host-webserver'"), 'expected the official Web template')
  checkedPath(manifestPath, { kind: 'file' })
  const installedOutput = invoke(['plugin', '--profile', profile, 'add', `file:${slash(pkg)}`, '--registry=https://registry.npmjs.org',
    '--ignore-scripts', `--store-dir=${slash(path.join(run, 'pnpm-store'))}`], 'install isolated package')
  console.log(safeTrace(installedOutput).split(/\r?\n/).filter((line) => line.includes('dsh-memex')).join('\n'))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-memex'])
  const requireFromProfile = createRequire(manifestPath)
  const pluginFile = requireFromProfile.resolve('dsh-memex')
  assert.ok(contains(configDir, realpathSync(pluginFile)), 'plugin resolved outside prepared profile')
  const schema = createRequire(pluginFile).resolve('@deepseek-ai/schemastery')
  assert.ok(contains(configDir, realpathSync(schema)), 'schema resolved outside prepared profile')
  const disabled = ['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'session-log-deepseek',
    'plugin-package-inventory-deepseek', 'web-search-deepseek', 'web-deepseek-api']
  const lines = [
    ...disabled.map((id) => `- id: ${id}\n  disabled: true`),
    '- id: agent-default-model\n  config:\n    provider: memex-smoke\n    model: synthetic\n    reasoningEffort: off',
    `- insert:\n    - id: memex-smoke-llm\n      name: ${JSON.stringify(slash(mock))}`,
    `- id: dsh-memex\n  config:\n    root: ${JSON.stringify(slash(root))}\n    dataDir: ${JSON.stringify(slash(dataDir))}`,
  ]
  const patchPath = path.join(configDir, 'cordis.patch.yml')
  assert.equal(readFileSync(patchPath, 'utf8').trim().split(/\r?\n/).filter((line) => line && !line.startsWith('#')).join(''), '[]', 'expected an empty profile patch')
  writeFileSync(patchPath, `${lines.join('\n')}\n`, 'utf8')
  const dump = invoke(['--profile', profile, '--dump-config'], 'verify isolated composition')
  writeFileSync(path.join(run, 'composed.yml'), dump, { flag: 'wx' })
  assert.equal((dump.match(/^- id: dsh-memex\r?$/gm) || []).length, 1)
  assert.equal((dump.match(/^- id: webserver\r?$/gm) || []).length, 1)
  const entries = dump.replaceAll('\r\n', '\n').split(/\n(?=- id: )/)
  const entry = (id) => entries.find((part) => part.startsWith(`- id: ${id}\n`)) ?? ''
  // DSH's YAML dumper folds long paths and normalizes module names to file URLs.
  function value(id, key, indent) {
    const prefix = `${' '.repeat(indent)}${key}: `
    const rows = entry(id).split('\n')
    const index = rows.findIndex((line) => line.startsWith(prefix))
    assert.ok(index >= 0, `missing ${key} on ${id}`)
    const inline = rows[index].slice(prefix.length)
    if (inline !== '>-') return inline
    const parts = []
    for (const line of rows.slice(index + 1)) {
      if (!line.startsWith(' '.repeat(indent + 2))) break
      parts.push(line.trim())
    }
    return parts.join(' ')
  }
  assert.equal(value('dsh-memex', 'root', 4), slash(root))
  assert.equal(value('dsh-memex', 'dataDir', 4), slash(dataDir))
  assert.equal(value('memex-smoke-llm', 'name', 2), pathToFileURL(mock).href)
  for (const id of disabled) assert.equal(value(id, 'disabled', 2), 'true', `${id} remains active`)
  writeFileSync(receiptPath, JSON.stringify({ home, agents, root, dataDir, profile, pluginFile, schema }, null, 2) + '\n', { flag: 'wx' })
  console.log(`Prepared isolated DSH profile at ${run}`)
}

function checkListenerClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(3000, () => socket.destroy(new Error('isolated listener check timed out')))
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error('isolated listener did not close'))
    })
    socket.once('error', (error) => error.code === 'ECONNREFUSED' ? resolve() : reject(error))
  })
}

async function testHost(phase) {
  checkedPath(receiptPath, { kind: 'file' })
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
  assert.deepEqual([receipt.home, receipt.agents, receipt.root, receipt.dataDir, receipt.profile], [home, agents, root, dataDir, profile])
  for (const dir of [workspace, home, agents, dataDir, root]) checkedPath(dir, { kind: 'dir' })
  assert.ok(!existsSync(path.join(home, 'profiles', 'desktop')))
  const child = spawn(electron, cliArgs(['--profile', profile, '--no-open', '--host', '127.0.0.1', '--port', '0']), {
    cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let output = ''
  let failure
  let browserChild
  let port
  function onData(chunk) { output = (output + chunk.toString('utf8')).slice(-160000) }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  child.on('error', (error) => { failure = error.code || 'spawn failure' })
  function stopTree(process) {
    if (process && process.exitCode === null && process.signalCode === null && process.pid) {
      try { execFileSync('taskkill.exe', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 }) }
      catch { process.kill() }
    }
  }
  try {
    const deadline = Date.now() + 60000
    let launch
    while (Date.now() < deadline && child.exitCode === null && !failure) {
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w.%~-]+/)
      if (match) { launch = match[0]; break }
      await delay(200)
    }
    if (!launch) throw new Error(`isolated host did not report a launch URL; exit=${child.exitCode}; error=${failure ?? 'none'}`)
    const address = new URL(launch)
    assert.ok(address.port && !['50058', '64574'].includes(address.port))
    port = Number(address.port)
    // The launcher may suppress plugin info logs. The browser test below must
    // prove the authenticated route and the mounted settings surface.
    const identity = JSON.parse(readFileSync(checkedPath(path.join(dataDir, 'settings-v2.json'), { kind: 'file' }), 'utf8'))
    assert.equal(identity.root, root, 'plugin initialization did not bind to the prepared fixture')
    console.log(`Isolated Web ${phase} ready on 127.0.0.1:${port}`)
    const pyEnv = { ...envBase, TEMP: env.TEMP, TMP: env.TMP, PYTHONIOENCODING: 'utf-8', PYTHONPATH: path.join(parent, 'python-deps'),
      MEMEX_SMOKE_URL: launch, MEMEX_SMOKE_ROOT: root, MEMEX_SMOKE_DATA: dataDir, MEMEX_SMOKE_PHASE: phase }
    browserChild = spawn(python, [browser], { cwd: workspace, env: pyEnv, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { stopTree(browserChild); reject(new Error('browser smoke timed out')) }, 150000)
      browserChild.once('exit', (code) => { clearTimeout(timer); resolve(code) })
      browserChild.once('error', (error) => { clearTimeout(timer); reject(error) })
    })
    assert.equal(code, 0, 'browser smoke failed')
  } catch (error) {
    const safe = safeTrace(output)
    writeFileSync(path.join(run, 'host-failure.log'), safe)
    console.error(safe.split(/\r?\n/).filter((line) => /memex|error|fail|ready|pending|warning|listening/i.test(line)).slice(-16).join('\n'))
    throw error
  } finally {
    stopTree(browserChild)
    stopTree(child)
  }
  await checkListenerClosed(port)
}

if (mode === 'prepare') {
  prepare()
} else {
  await testHost('initial')
  const file = checkedPath(path.join(dataDir, 'settings-v2.json'), { kind: 'file' })
  const saved = readFileSync(file)
  await testHost('restart')
  assert.deepEqual(readFileSync(file), saved, 'host restart rewrote saved settings or identity')
  console.log('PASS: isolated listeners closed; restarts preserved the settings file byte-for-byte')
}
