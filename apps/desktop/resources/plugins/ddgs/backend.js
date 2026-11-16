// ddgs/backend.js — pack backend: thin MCP adapter for the ddgs search pack.
//
// Pure ESM, loaded by the host via pathToFileURL. This file owns only what a
// backend must own: runtime provisioning (`pythonenv.mjs`), pack config, the
// UI status/control channel and the lifecycle. ALL execution lives behind a
// private stdio MCP server (`worker.py`, real JSON-RPC 2.0 MCP) driven by
// `mcpClient.mjs`; this file never imports the ddgs engines itself.
//
// Tools (native, declared in tools.json):
//   search  — DuckDuckGo / Google / Bing / Brave / Yandex / Yahoo / Mojeek / Startpage / Wikipedia
//   extract — URL → markdown / plain text / raw html
//   status  — install / MCP server state (the UI talks to the same state via
//             agent/plugins-cache/ddgs/status.json + control.json)

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpStdioClient } from './mcpClient.mjs'
import {
  bundledRuntimeTarball,
  bundledWheelDir,
  ensureVenv,
  isVenvReady,
  readPackConfig,
  venvDirFor,
  venvPython,
  watchControl,
  writePackStatus,
} from './pythonenv.mjs'

const SLUG = 'ddgs'
const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const DEPS = ['ddgs==9.16.0']
const DEFAULTS = { backend: 'auto', 'max-results': 8, region: '', safesearch: 'moderate', timelimit: '' }
const SEARCH_TIMEOUT_MS = 45_000
const EXTRACT_TIMEOUT_MS = 60_000
const EXTRACT_MAX_CHARS = 20_000

let state = { phase: 'idle', message: '', error: null, pct: null }
let installing = null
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

/** Kick the (idempotent) background install; returns immediately. */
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
    .then((python) => {
      setState({ phase: 'ready', message: 'ready', pct: null, error: null })
      log(`python ready: ${python}`)
    })
    .catch((err) => {
      setState({ phase: 'error', message: 'install failed', error: String(err?.message ?? err) })
    })
    .finally(() => {
      installing = null
    })
  return installing
}

function readyNow() {
  const dr = dataRoot()
  return !!dr && isVenvReady(dr, SLUG, DEPS)
}

/** Ready gate for tools: never throws (a throw would feed the circuit breaker). */
async function gate() {
  if (readyNow()) {
    if (state.phase !== 'ready') setState({ phase: 'ready', message: 'ready', error: null })
    return { ok: true }
  }
  startInstall()
  publish()
  return {
    ok: false,
    value: {
      status: 'installing',
      phase: state.phase || 'starting',
      message: state.message || 'downloading the private Python runtime',
      pct: state.pct,
      error: state.error,
      hint: 'First use only: a ~60MB Python runtime + ddgs is being downloaded. Retry this tool in 30-90s, or check plugin.ddgs.status.',
    },
  }
}

/** The private stdio MCP client; a fresh child after a crash/timeout/stop. */
function getWorker() {
  const dr = dataRoot()
  if (!dr) return null
  if (worker?.alive) return worker
  worker = new McpStdioClient({
    python: venvPython(venvDirFor(dr, SLUG)),
    script: join(PACK_DIR, 'worker.py'),
    cwd: PACK_DIR,
    log,
    clientName: 'fatiao-ddgs-pack',
  })
  return worker
}


/** Accept kebab-case params plus the camelCase/snake_case spellings a model may guess. */
function pick(args, key) {
  if (args[key] !== undefined) return args[key]
  const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  if (args[camel] !== undefined) return args[camel]
  return args[key.replace(/-/g, '_')]
}

// ── tools ──

async function toolSearch(args, ctx) {
  const g = await gate()
  if (!g.ok) return g.value
  const cfg = config()
  const query = String(pick(args, 'query') ?? '').trim()
  if (!query) return { status: 'error', message: 'query is required' }
  const payload = {
    query,
    backend: String(pick(args, 'backend') ?? cfg.backend ?? 'auto'),
    'max-results': clampInt(pick(args, 'max-results') ?? pick(args, 'num-results') ?? cfg['max-results'], 1, 20, 8),
    region: String(pick(args, 'region') ?? cfg.region ?? ''),
    safesearch: String(pick(args, 'safesearch') ?? cfg.safesearch ?? ''),
    timelimit: String(pick(args, 'timelimit') ?? cfg.timelimit ?? ''),
    page: pick(args, 'page') !== undefined ? clampInt(pick(args, 'page'), 1, 10, 1) : undefined,
  }
  const value = await getWorker().callTool('search', payload, { timeoutMs: SEARCH_TIMEOUT_MS, signal: ctx?.signal })
  const results = Array.isArray(value?.results) ? value.results : []
  setState({ phase: 'ready', message: 'ready', error: null })
  return {
    backend: payload.backend,
    query,
    count: results.length,
    results: results.slice(0, payload['max-results']),
    ...(value?.note ? { note: value.note } : {}),
  }
}

async function toolExtract(args, ctx) {
  const g = await gate()
  if (!g.ok) return g.value
  const url = String(pick(args, 'url') ?? '').trim()
  if (!url) return { status: 'error', message: 'url is required' }
  const fmt = String(pick(args, 'format') ?? 'text_markdown')
  const value = await getWorker().callTool('extract', { url, format: fmt }, { timeoutMs: EXTRACT_TIMEOUT_MS, signal: ctx?.signal })
  const content = String(value?.content ?? '')
  const max = clampInt(pick(args, 'max-chars'), 500, 200_000, EXTRACT_MAX_CHARS)
  return {
    url: value?.url ?? url,
    format: fmt,
    chars: content.length,
    truncated: content.length > max,
    content: content.slice(0, max),
  }
}

async function toolStatus(args) {
  const action = String(pick(args, 'action') ?? 'state')
  if (action === 'install') {
    startInstall()
    publish()
    return { action, status: state.phase, message: state.message, pct: state.pct, error: state.error }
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
      const client = getWorker()
      const info = await client.ensureReady(20_000)
      await client.request('ping', {}, 20_000)
      return {
        action,
        status: 'ok',
        installed: true,
        worker: true,
        pong: true,
        transport: 'mcp-stdio',
        protocolVersion: info.protocolVersion,
        tools: (client.tools || []).map((t) => t.name),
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
    message: state.message,
    pct: state.pct,
    error: state.error,
    python: process.platform === 'win32' ? '3.12 (private)' : '3.12 (private)',
    engines: ['auto', 'duckduckgo', 'google', 'bing', 'brave', 'yandex', 'yahoo', 'mojeek', 'startpage', 'wikipedia'],
    log: logTail.slice(-600),
  }
}

function clampInt(v, min, max, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.round(n)))
}

// ── register ──

export async function register(bridge) {
  bridge.registerTool('search', toolSearch)
  bridge.registerTool('extract', toolExtract)
  bridge.registerTool('status', toolStatus)

  const dr = dataRoot()
  if (dr) {
    if (readyNow() && state.phase === 'idle') setState({ phase: 'ready', message: 'ready' })
    stopControl = watchControl(dr, SLUG, (cmd) => {
      const action = String(cmd?.action ?? '')
      if (action === 'state' || action === 'install' || action === 'restart' || action === 'stop' || action === 'check') {
        return toolStatus({ action })
      }
      return undefined
    })
    // Surface state once the app is up so the config page has something to read.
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
