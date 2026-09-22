// pythonPackFresh.probe.mjs — fresh-device offline install probe for the crawl4ai pack.
//
//   node apps/desktop/scripts/pythonPackFresh.probe.mjs
//
// Exit 0 = bundled runtime and wheels install offline. Exit 1 = install failed
// or entered a network phase.

import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = join(HERE, '..', 'resources', 'plugins', 'crawl4ai')
const root = mkdtempSync(join(tmpdir(), 'crawl4ai-fresh-'))
const pack = join(root, 'agent', 'plugins', 'crawl4ai')
mkdirSync(dirname(pack), { recursive: true })
cpSync(SOURCE, pack, { recursive: true, clone: true })
process.env.FATIAO_DATA_ROOT = root

console.log(`pack : ${SOURCE}`)
console.log(`root : ${root}`)
const vendorZip = process.platform === 'win32'
  ? join(pack, 'vendor', 'win32-x64', 'chromium-1243.zip')
  : join(pack, 'vendor', 'darwin-arm64', 'chromium-1243.zip')
console.log('bundled:', JSON.stringify({
  runtime: existsSync(join(pack, 'runtime')) ? readdirSync(join(pack, 'runtime')) : [],
  wheels: existsSync(join(pack, 'wheels', process.platform === 'win32' ? 'win32-x64' : 'darwin-arm64'))
    ? readdirSync(join(pack, 'wheels', process.platform === 'win32' ? 'win32-x64' : 'darwin-arm64')).length
    : 0,
  chromiumZip: existsSync(vendorZip),
}))
if (!existsSync(vendorZip)) throw new Error('pack Chromium zip missing: ' + vendorZip)

const tools = new Map()
const bridge = {
  registerTool: (name, fn) => tools.set(name, fn),
  registerIpcChannel: () => {},
  registerService: () => {},
  registerRetrieval: () => {},
  require: async () => { throw new Error('no host modules') },
  host: { call: async () => ({}) },
  onLifecycle: () => {},
}

let dispose = null
let last = null
const phases = []
const logs = new Set()
const t0 = Date.now()
let exitCode = 1

function observe(status) {
  last = status
  const phase = String(status?.status ?? '')
  if (phase && !phases.includes(phase)) phases.push(phase)
  for (const line of String(status?.log ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed) logs.add(trimmed)
  }
}

try {
  const backend = await import(pathToFileURL(join(pack, 'backend.js')).href)
  dispose = await backend.register(bridge)
  const status = tools.get('status')
  if (!status) throw new Error('crawl4ai status tool was not registered')

  observe(await status({ action: 'state' }))
  await status({ action: 'install' })

  for (let i = 0; i < 2400; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    observe(await status({ action: 'state' }))
    if (last?.status === 'ready' || last?.status === 'error') break
  }

  const elapsed = (Date.now() - t0) / 1000
  const bundledLines = [...logs].filter((line) => /bundled/i.test(line))
  const networkPhases = phases.filter((phase) => phase === 'python-download' || phase === 'pip-upgrade')
  const usedBundledRuntime = phases.includes('python-extract') || phases.includes('python-verify')
  const usedBundledWheels = phases.includes('pip-install')
  const failed = last?.status === 'error' ? String(last?.error || last?.message || 'unknown install error') : ''

  console.log(`phases: ${phases.join(' → ')}`)
  console.log(`elapsed: ${elapsed.toFixed(1)}s`)
  for (const line of bundledLines) console.log(`bundled: ${line}`)
  if (failed) console.log(`error: ${failed}`)

  if (networkPhases.length) {
    console.log(`RESULT: failed — network phases observed: ${networkPhases.join(', ')}`)
  } else if (!usedBundledRuntime) {
    console.log('RESULT: failed — no bundled runtime phase observed')
  } else if (!usedBundledWheels) {
    console.log('RESULT: failed — no pip-install phase observed')
  } else if (last?.status !== 'ready') {
    console.log(`RESULT: failed — final status ${last?.status || 'unknown'}`)
  } else {
    const page = await new Promise((resolvePage) => {
      const srv = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body><h1>Fatiao crawl probe</h1><p>unique-probe-token-梧桐</p></body></html>')
      })
      srv.listen(0, '127.0.0.1', () => resolvePage({ srv, port: srv.address().port }))
    })
    const fetch = tools.get('fetch')
    const got = await fetch({ url: 'http://127.0.0.1:' + page.port + '/', 'browser-channel': 'chromium' })
    page.srv.close()
    const md = String(got?.markdown || got?.value?.markdown || JSON.stringify(got))
    const channel = got?.channel || got?.value?.channel
    console.log('fetch channel:', channel)
    console.log('fetch ok:', /unique-probe-token/.test(md))
    if (!/unique-probe-token/.test(md)) {
      console.log('fetch payload:', JSON.stringify(got).slice(0, 800))
      console.log('RESULT: failed — pack Chromium did not render local page')
    } else {
      console.log('RESULT: ready — offline runtime, wheels and pack Chromium used')
      exitCode = 0
    }
  }
} catch (error) {
  const elapsed = (Date.now() - t0) / 1000
  console.log(`phases: ${phases.join(' → ') || '(none)'}`)
  console.log(`elapsed: ${elapsed.toFixed(1)}s`)
  console.log(`error: ${error?.stack || error}`)
  console.log('RESULT: failed — probe exception')
} finally {
  try { await dispose?.() } catch { /* probe cleanup */ }
  try { rmSync(root, { recursive: true, force: true }) } catch { /* probe cleanup */ }
}

process.exit(exitCode)
