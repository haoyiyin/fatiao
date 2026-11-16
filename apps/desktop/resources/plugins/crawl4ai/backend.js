// crawl4ai/backend.js — pack backend: JS-rendered page fetch + site crawl.
//
// Pure ESM, loaded by the host via pathToFileURL. This file is the adapter: tool
// schemas, option/config resolution, the app-data out-dir jail, and lifecycle
// (private CPython venv + bundled Playwright Chromium). Actual scraping runs in
// a plugin-private MCP server (`worker.py`, crawl4ai) spoken to over stdio
// JSON-RPC 2.0 via ./mcpClient.mjs. A Playwright Chromium zip ships in
// vendor/<platform>/ so a machine with no Chrome/Edge still crawls offline.
// System Chrome/Edge remains first in the auto channel chain.
//
// Tools (native, declared in tools.json):
//   fetch  — one URL → markdown (+ optional screenshot file)
//   crawl  — BFS crawl from a start URL → markdown files on disk + index.md
//   status — install / browser / worker state (the config page reads the same
//            state file: agent/plugins-cache/crawl4ai/status.json)

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bundledRuntimeTarball,
  bundledWheelDir,
  ensureVenv,
  isVenvReady,
  readJsonFile,
  readPackConfig,
  venvDirFor,
  venvPython,
  watchControl,
  writePackStatus,
} from './pythonenv.mjs'
import { McpWorker } from './mcpClient.mjs'

const SLUG = 'crawl4ai'
const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const PACK_VERSION = String(readJsonFile(join(PACK_DIR, 'plugin.json'))?.version || '0')
const DEPS = ['crawl4ai==0.9.3']
const DEFAULTS = {
  'browser-channel': 'auto',
  'max-pages': 5,
  'time-budget': 90,
  filter: 'on',
  'max-chars': 20_000,
}
const FETCH_TIMEOUT_MS = 90_000
const CRAWL_TIMEOUT_MS = 115_000

let state = { phase: 'idle', message: '', error: null, pct: null }
let installing = null
let browsersInstalling = null
let worker = null
let stopControl = null
let logTail = ''

function dataRoot() {
  return process.env['FATIAO_DATA_ROOT'] || ''
}

function config() {
  const dr = dataRoot()
  return dr ? readPackConfig(dr, SLUG, DEFAULTS) : { ...DEFAULTS }
}

function publish() {
  const dr = dataRoot()
  if (!dr) return
  writePackStatus(dr, SLUG, {
    slug: SLUG,
    phase: state.phase,
    message: state.message,
    pct: state.pct,
    error: state.error,
    installed: isVenvReady(dr, SLUG, DEPS),
    browsers: browsersInstalling ? 'installing' : undefined,
    worker: !!worker?.alive,
    log: logTail.slice(-1200),
  })
}

function setState(patch) {
  state = { ...state, ...patch }
  publish()
}

function log(line) {
  if (line) logTail = (logTail + '\n' + line).slice(-2000)
}

function startInstall() {
  if (installing) return installing
  const dr = dataRoot()
  if (!dr) return null
  installing = ensureVenv({
    dataRoot: dr,
    slug: SLUG,
    deps: DEPS,
    log,
    localTarball: bundledRuntimeTarball(PACK_DIR),
    bundledWheels: bundledWheelDir(PACK_DIR),
    onProgress: (phase, message, pct) => setState({ phase, message, pct, error: null }),
  })
    .then(() => setState({ phase: 'ready', message: 'ready', pct: null, error: null }))
    .catch((err) => setState({ phase: 'error', message: 'install failed', error: String(err?.message ?? err) }))
    .finally(() => {
      installing = null
    })
  return installing
}

function readyNow() {
  const dr = dataRoot()
  return !!dr && isVenvReady(dr, SLUG, DEPS)
}

async function gate() {
  const dr = dataRoot()
  if (dr) ensureBundledChromium(dr)
  if (readyNow()) {
    if (state.phase !== 'ready' && state.phase !== 'idle') setState({ phase: 'ready', message: 'ready', error: null })
    return { ok: true }
  }
  startInstall()
  publish()
  return {
    ok: false,
    value: {
      status: 'installing',
      phase: state.phase || 'starting',
      message: state.message || 'downloading the private Python runtime + crawl4ai',
      pct: state.pct,
      error: state.error,
      hint: 'First use only: ~600MB of Python packages are being installed (no browser download unless you ask for it). Retry in 2-5 minutes, or check plugin.crawl4ai.status.',
    },
  }
}

function vendorPlat() {
  return process.platform === 'win32' ? 'win32-x64' : process.platform === 'darwin' ? 'darwin-arm64' : null
}
function vendorChromiumZip() {
  const plat = vendorPlat()
  if (!plat) return null
  const zip = join(PACK_DIR, 'vendor', plat, 'chromium-1243.zip')
  return existsSync(zip) ? zip : null
}
function vendorHeadlessShellZip() {
  const plat = vendorPlat()
  if (!plat) return null
  const zip = join(PACK_DIR, 'vendor', plat, 'chromium-headless-shell-1243.zip')
  return existsSync(zip) ? zip : null
}

function playwrightBrowsersDir(dr) {
  return join(dr, SLUG, 'ms-playwright')
}

function chromiumReadyMarker(browsersDir) {
  return join(browsersDir, 'chromium-1243', 'INSTALLATION_COMPLETE')
}
function headlessReadyMarker(browsersDir) {
  return join(browsersDir, 'chromium_headless_shell-1243', 'INSTALLATION_COMPLETE')
}

const FOLDER_MAP = {
  'chrome-win64': 'chrome-win',
  'chrome-win': 'chrome-win',
  'chrome-mac-arm64': 'chrome-mac',
  'chrome-mac-x64': 'chrome-mac',
  'chrome-mac': 'chrome-mac',
  'chrome-headless-shell-win64': 'chrome-headless-shell-win64',
  'chrome-headless-shell-mac-arm64': 'chrome-headless-shell-mac-arm64',
  'chrome-headless-shell-mac-x64': 'chrome-headless-shell-mac-x64',
}

function unzipTo(zip, dest) {
  mkdirSync(dest, { recursive: true })
  const tarBin = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : '/usr/bin/tar'
  let r = spawnSync(tarBin, ['-xf', zip, '-C', dest], { windowsHide: true, encoding: 'utf8', timeout: 180000 })
  if (r.status !== 0 && process.platform === 'win32') {
    r = spawnSync('powershell', ['-NoProfile', '-Command', 'Expand-Archive -Force \'' + zip.replace(/'/g, "''") + '\' \'' + dest.replace(/'/g, "''") + '\''], { windowsHide: true, encoding: 'utf8', timeout: 180000 })
  }
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'extract pack chromium failed').slice(0, 400))
  try {
    for (const k of readdirSync(dest)) {
      const want = FOLDER_MAP[k]
      if (want && k !== want && !existsSync(join(dest, want))) renameSync(join(dest, k), join(dest, want))
    }
  } catch {
    /* layout probe happens at launch */
  }
}

function extractBundledChromium(dr) {
  if (!vendorChromiumZip() && !vendorHeadlessShellZip()) return null
  const browsersDir = playwrightBrowsersDir(dr)
  if (existsSync(chromiumReadyMarker(browsersDir)) && (!vendorHeadlessShellZip() || existsSync(headlessReadyMarker(browsersDir)))) {
    return browsersDir
  }
  const full = vendorChromiumZip()
  if (full && !existsSync(chromiumReadyMarker(browsersDir))) {
    unzipTo(full, join(browsersDir, 'chromium-1243'))
    writeFileSync(chromiumReadyMarker(browsersDir), 'ok\n')
  }
  const shell = vendorHeadlessShellZip()
  if (shell && !existsSync(headlessReadyMarker(browsersDir))) {
    unzipTo(shell, join(browsersDir, 'chromium_headless_shell-1243'))
    writeFileSync(headlessReadyMarker(browsersDir), 'ok\n')
  }
  return browsersDir
}

function ensureBundledChromium(dr) {
  try {
    return extractBundledChromium(dr)
  } catch (e) {
    log('bundled chromium extract: ' + (e && e.message ? e.message : e))
    return null
  }
}

function getWorker() {
  const dr = dataRoot()
  if (!dr) return null
  if (worker?.alive) return worker
  const browsersDir = playwrightBrowsersDir(dr)
  worker = new McpWorker({
    python: venvPython(venvDirFor(dr, SLUG)),
    script: join(PACK_DIR, 'worker.py'),
    cwd: PACK_DIR,
    env: {
      FATIAO_CRAWL4AI_DIR: join(dr, SLUG),
      PLAYWRIGHT_BROWSERS_PATH: browsersDir,
      FATIAO_CRAWL4AI_BROWSERS: browsersDir,
    },
    client: { name: `fatiao-desktop-${SLUG}`, version: PACK_VERSION },
    log,
  })
  return worker
}

/** out-dir must stay inside the app data root; default is a fresh folder there. */
function resolveOutDir(raw) {
  const dr = dataRoot()
  if (!dr) return { error: 'no data root' }
  const rootAbs = resolve(dr)
  if (!raw) return { dir: join(rootAbs, SLUG, 'out', String(Date.now())) }
  const abs = resolve(String(raw))
  const cmp = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s
  if (cmp(abs) !== cmp(rootAbs) && !cmp(abs).startsWith(cmp(rootAbs + sep))) {
    return { error: `out-dir must be inside ${rootAbs}` }
  }
  return { dir: abs }
}

async function toolFetch(args) {
  const g = await gate()
  if (!g.ok) return g.value
  const url = String(pick(args, 'url') ?? '').trim()
  if (!url) return { status: 'error', message: 'url is required' }
  const cfg = config()
  const outDir = resolveOutDir(pick(args, 'out-dir'))
  const payload = {
    url,
    'browser-channel': String(pick(args, 'browser-channel') ?? cfg['browser-channel'] ?? 'auto'),
    markdown: String(pick(args, 'markdown') ?? 'raw'),
    filter: String(pick(args, 'filter') ?? cfg.filter ?? 'on'),
    'max-chars': clampInt(pick(args, 'max-chars') ?? cfg['max-chars'], 500, 200_000, 20_000),
    'page-timeout': pick(args, 'page-timeout') !== undefined ? clampInt(pick(args, 'page-timeout'), 5_000, 120_000, 30_000) : undefined,
    screenshot: pick(args, 'screenshot') === true,
    ...(pick(args, 'css-selector') ? { 'css-selector': String(pick(args, 'css-selector')) } : {}),
    ...(pick(args, 'wait-for') ? { 'wait-for': String(pick(args, 'wait-for')) } : {}),
    ...(outDir.error ? {} : { 'out-dir': outDir.dir }),
  }
  const value = await getWorker().callTool('fetch', payload, FETCH_TIMEOUT_MS)
  setState({ phase: 'ready', message: 'ready', error: null })
  return value
}

async function toolCrawl(args) {
  const g = await gate()
  if (!g.ok) return g.value
  const url = String(pick(args, 'url') ?? '').trim()
  if (!url) return { status: 'error', message: 'url is required' }
  const outDir = resolveOutDir(pick(args, 'out-dir'))
  if (outDir.error) return { status: 'error', message: outDir.error }
  const cfg = config()
  const payload = {
    url,
    'out-dir': outDir.dir,
    'browser-channel': String(pick(args, 'browser-channel') ?? cfg['browser-channel'] ?? 'auto'),
    markdown: String(pick(args, 'markdown') ?? 'fit'),
    filter: String(pick(args, 'filter') ?? cfg.filter ?? 'on'),
    'max-depth': clampInt(pick(args, 'max-depth') ?? 1, 0, 3, 1),
    'max-pages': clampInt(pick(args, 'max-pages') ?? cfg['max-pages'], 1, 30, 5),
    'time-budget': clampInt(pick(args, 'time-budget') ?? cfg['time-budget'], 10, 105, 90),
    'include-external': pick(args, 'include-external') === true,
  }
  const value = await getWorker().callTool('crawl', payload, CRAWL_TIMEOUT_MS)
  setState({ phase: 'ready', message: 'ready', error: null })
  return value
}

async function installBrowsers() {
  if (browsersInstalling) return browsersInstalling
  const dr = dataRoot()
  if (dr && vendorChromiumZip()) {
    const extracted = ensureBundledChromium(dr)
    if (extracted) {
      setState({ phase: 'ready', message: 'browsers ready', pct: null, error: null })
      return
    }
  }
  if (!readyNow()) {
    startInstall()
    return
  }
  const py = venvPython(venvDirFor(dr, SLUG))
  browsersInstalling = runStreaming(py, ['-m', 'playwright', 'install', 'chromium'], setState)
    .then((code) => setState({ phase: code === 0 ? 'ready' : 'error', message: code === 0 ? 'browsers ready' : 'browser install failed', pct: null }))
    .finally(() => {
      browsersInstalling = null
    })
  return browsersInstalling
}

function runStreaming(cmd, argv, onProgress) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, argv, { windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1' } })
    child.stdout.on('data', (b) => log(b.toString('utf-8').trim().split('\n').slice(-2).join(' | ')))
    child.stderr.on('data', (b) => {
      const text = b.toString('utf-8').trim()
      log(text.split('\n').slice(-2).join(' | '))
      const pct = /(\d+)%/.exec(text)
      if (pct) onProgress({ phase: 'browsers', message: 'downloading browser', pct: Number(pct[1]) })
    })
    child.on('close', (code) => resolvePromise(code ?? -1))
    child.on('error', () => resolvePromise(-1))
  })
}

async function toolStatus(args) {
  const action = String(pick(args, 'action') ?? 'state')
  if (action === 'install') {
    startInstall()
    publish()
    return { action, status: state.phase, message: state.message, pct: state.pct, error: state.error }
  }
  if (action === 'install-browsers') {
    await installBrowsers()
    return { action, status: state.phase, message: state.message, error: state.error }
  }
  if (action === 'restart' || action === 'stop') {
    worker?.dispose()
    worker = null
    if (action === 'stop') setState({ phase: 'stopped', message: 'worker stopped', pct: null })
    publish()
    return { action, status: state.phase, installed: readyNow(), worker: false }
  }
  if (action === 'check') {
    const g = await gate()
    if (!g.ok) return { ...g.value, action }
    try {
      const w = getWorker()
      await w.ready()
      await w.ping(20_000)
      const facts = await w.callTool('status', { action: 'check' }, 20_000)
      return {
        action,
        status: 'ok',
        installed: true,
        worker: true,
        pong: facts?.pong === true,
        mcp: {
          protocolVersion: w.protocolVersion,
          serverInfo: w.serverInfo,
          tools: w.tools.map((t) => t.name),
          engine: facts?.engine,
          browsers: facts?.browsers,
        },
        log: logTail.slice(-600),
      }
    } catch (e) {
      return { action, status: 'error', installed: true, worker: false, error: String(e?.message ?? e), log: logTail.slice(-600) }
    }
  }
  publish()
  return {
    action: 'state',
    status: readyNow() ? state.phase : state.phase === 'idle' ? 'not-installed' : state.phase,
    installed: readyNow(),
    worker: !!worker?.alive,
    mcp: worker?.alive ? { protocolVersion: worker.protocolVersion, tools: worker.tools.map((t) => t.name) } : undefined,
    message: state.message,
    pct: state.pct,
    error: state.error,
    hint: 'fetch/crawl use the pack Chromium when present, else Chrome/Edge. status action=install-browsers only downloads when the pack has no browser.',
    log: logTail.slice(-600),
  }
}

function clampInt(v, min, max, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.round(n)))
}


/** Accept kebab-case params plus the camelCase/snake_case spellings a model may guess. */
function pick(args, key) {
  if (args[key] !== undefined) return args[key]
  const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  if (args[camel] !== undefined) return args[camel]
  return args[key.replace(/-/g, '_')]
}

// ── register ──

export async function register(bridge) {
  bridge.registerTool('fetch', toolFetch)
  bridge.registerTool('crawl', toolCrawl)
  bridge.registerTool('status', toolStatus)

  const dr = dataRoot()
  if (dr) {
    if (readyNow() && state.phase === 'idle') setState({ phase: 'ready', message: 'ready' })
    stopControl = watchControl(dr, SLUG, (cmd) => {
      const action = String(cmd?.action ?? '')
      if (['state', 'install', 'install-browsers', 'restart', 'stop', 'check'].includes(action)) {
        return toolStatus({ action })
      }
      return undefined
    })
    publish()
  }

  bridge.onLifecycle((event) => {
    if (event.type === 'before-quit' || event.type === 'plugin-disabled') {
      stopControl?.()
      stopControl = null
      worker?.dispose()
      worker = null
    }
  })

  return () => {
    stopControl?.()
    stopControl = null
    worker?.dispose()
    worker = null
  }
}
