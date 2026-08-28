// fatiao-knowledge/backend.js — KB execution layer (S10).
//
// Plain ESM. Ports the host KB execution layer into the pack so S11 can switch
// host callers over without touching host knowledge/ source:
//   - kbStore.ts            → store services (kbList/kbCreate/.../kbClearData)
//   - sidecarManager.ts     → sidecar services (initSidecarManager/ensureReady/
//                             sidecarFetch/stopSidecar/getters) — spawns the
//                             bundled kb-service uvicorn directly via node:child_process
//   - knowledgeTools.ts     → kbScope jail + retrieval handler
//   - kbIpc.ts              → the 9 knowledge:* IPC channels (+ job poller +
//                             knowledge:progress push)
//
// Loaded by pluginRuntime.loadPackBackend via pathToFileURL import; register
// (bridge) wires store/sidecar services, IPC channels, the retrieval handler,
// and lifecycle hooks. Packs run in the host main process but cannot import
// @fatiao/shared or host TS modules, so every constant, error code, schema, and
// helper is inlined. Function names and arg/return shapes mirror the TS sources
// 1:1 so S11 can swap host handlers with zero semantic drift. Node builtins are
// imported bare (node:*). The only host port is bridge.require('electron')
// (allowlisted) for app/dialog/BrowserWindow.

import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { spawn, execFile } from 'node:child_process'
import { request as httpRequest } from 'node:http'

// ── Host require port (captured at register time) ──
let hostRequire = null
let electronMod = null
async function getElectron() {
  if (!electronMod) electronMod = await hostRequire('electron')
  return electronMod
}

// ── Inlined error codes (port of @fatiao/shared FatiaoErrorCode) ──
const E = {
  KB_SIDECAR_UNREACHABLE: 'E_KB_SIDECAR_UNREACHABLE',
  KB_TIMEOUT: 'E_KB_TIMEOUT',
  KB_BOOTSTRAP_FAILED: 'E_KB_BOOTSTRAP_FAILED',
  KB_PYTHON_NOT_FOUND: 'E_KB_PYTHON_NOT_FOUND',
  KB_PARSE_FAILED: 'E_KB_PARSE_FAILED',
  KB_UNSUPPORTED_FORMAT: 'E_KB_UNSUPPORTED_FORMAT',
  KB_NOT_FOUND: 'E_KB_NOT_FOUND',
  KB_DUPLICATE_NAME: 'E_KB_DUPLICATE_NAME',
  PLUGIN_DISABLED: 'E_PLUGIN_DISABLED',
}
const PLUGIN_DISABLED_ZH = '该能力所属出厂插件已关闭。'

// Shared data root (set via setDataRoot / initStore / initSidecarManager).
let _dataRoot = ''

function setDataRoot(root) {
  if (root) _dataRoot = root
}

// ─────────────────────────────────────────────────────────────────────────────
// Store (port of kbStore.ts)
// ─────────────────────────────────────────────────────────────────────────────

const KB_INDEX_VERSION = 1
const EMBED_SPACE = 'gguf-q8-bare-v1'
let kbDataRoot = null

function kbEnsureDataRoot() {
  if (!kbDataRoot) throw new Error('Knowledge base dataRoot not initialized')
  return kbDataRoot
}
function kbDir() {
  return join(kbEnsureDataRoot(), 'knowledge')
}
function kbIndexPath() {
  return join(kbDir(), 'index.json')
}
function kbLoad() {
  const fp = kbIndexPath()
  try {
    if (!existsSync(fp)) return { version: KB_INDEX_VERSION, kbs: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    if (!Array.isArray(json && json.kbs)) throw new Error('invalid index')
    return { version: KB_INDEX_VERSION, kbs: json.kbs }
  } catch {
    try {
      if (existsSync(fp)) renameSync(fp, `${fp}.bak`)
    } catch {
      // best-effort
    }
    return { version: KB_INDEX_VERSION, kbs: [] }
  }
}
function kbSave(idx) {
  const dir = kbDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const fp = kbIndexPath()
  const tmp = `${fp}.tmp`
  writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf-8')
  renameSync(tmp, fp)
}
function kbMigrateEmbedSpace() {
  const markerPath = join(kbDir(), 'embed_space')
  const chromaPath = join(kbEnsureDataRoot(), 'chroma')
  let markerValue = ''
  try {
    if (existsSync(markerPath)) markerValue = readFileSync(markerPath, 'utf-8').trim()
  } catch {
    // Unreadable marker counts as old — migrate.
  }
  if (markerValue === EMBED_SPACE) return
  try {
    rmSync(chromaPath, { recursive: true, force: true })
  } catch (err) {
    console.warn('[kbStore] embed-space migration: failed to wipe chroma dir', err)
  }
  let chromaStillNonEmpty = false
  try {
    chromaStillNonEmpty = existsSync(chromaPath) && readdirSync(chromaPath).length > 0
  } catch {
    chromaStillNonEmpty = existsSync(chromaPath)
  }
  if (chromaStillNonEmpty) {
    console.warn('[kbStore] embed-space migration: chroma dir still non-empty; skipping')
    return
  }
  writeFileSync(markerPath, EMBED_SPACE, 'utf-8')
  const idx = kbLoad()
  let dirty = false
  for (const kb of idx.kbs) {
    for (const f of kb.files) {
      if (f.status !== 'done') continue
      f.status = 'error'
      f.error = '嵌入空间已更新，请重新上传'
      delete f.chunks
      delete f.ingestedAt
      dirty = true
    }
  }
  if (dirty) kbSave(idx)
}
function kbInit(dataRootPath) {
  kbDataRoot = dataRootPath
  setDataRoot(dataRootPath)
  const dir = kbDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  kbMigrateEmbedSpace()
  kbLoad()
}
const KB_STALE_PENDING_MS = 30 * 60 * 1000
function kbList() {
  const idx = kbLoad()
  const now = Date.now()
  let dirty = false
  for (const kb of idx.kbs) {
    for (const f of kb.files) {
      if (f.status !== 'pending' || !f.pendingAt) continue
      const t = Date.parse(f.pendingAt)
      if (!Number.isFinite(t) || now - t < KB_STALE_PENDING_MS) continue
      f.status = 'error'
      f.error = f.error || '上传超时'
      dirty = true
    }
  }
  if (dirty) kbSave(idx)
  return idx.kbs
}
function kbCreate(name) {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('知识库名称不能为空')
  const idx = kbLoad()
  if (idx.kbs.some((kb) => kb.name === trimmed)) {
    throw kbErr('知识库名称已存在', E.KB_DUPLICATE_NAME)
  }
  const kb = {
    id: randomUUID(),
    name: trimmed,
    createdAt: new Date().toISOString(),
    files: [],
  }
  idx.kbs.push(kb)
  kbSave(idx)
  return kb
}
function kbRename(id, name) {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('知识库名称不能为空')
  const idx = kbLoad()
  const kb = idx.kbs.find((k) => k.id === id)
  if (!kb) throw kbErr('知识库不存在', E.KB_NOT_FOUND)
  if (idx.kbs.some((k) => k.id !== id && k.name === trimmed)) {
    throw kbErr('知识库名称已存在', E.KB_DUPLICATE_NAME)
  }
  kb.name = trimmed
  kbSave(idx)
  return kb
}
function kbRemove(id) {
  const idx = kbLoad()
  const before = idx.kbs.length
  idx.kbs = idx.kbs.filter((kb) => kb.id !== id)
  if (idx.kbs.length === before) return false
  kbSave(idx)
  return true
}
function kbRemoveFile(kbId, fileId) {
  const idx = kbLoad()
  const kb = idx.kbs.find((k) => k.id === kbId)
  if (!kb) return false
  const before = kb.files.length
  kb.files = kb.files.filter((f) => f.id !== fileId)
  if (kb.files.length === before) return false
  kbSave(idx)
  return true
}
function kbIsIngested(kbId) {
  const kb = kbLoad().kbs.find((k) => k.id === kbId)
  if (!kb || kb.files.length === 0) return false
  return kb.files.some((f) => f.status === 'done')
}
function kbAddFile(kbId, meta) {
  const idx = kbLoad()
  const kb = idx.kbs.find((k) => k.id === kbId)
  if (!kb) return null
  const file = { status: 'pending', pendingAt: new Date().toISOString(), ...meta }
  kb.files.push(file)
  kbSave(idx)
  return file
}
function kbUpdateFile(kbId, fileId, patch) {
  const idx = kbLoad()
  const file = idx.kbs.find((k) => k.id === kbId)?.files.find((f) => f.id === fileId)
  if (!file) return null
  Object.assign(file, patch)
  kbSave(idx)
  return file
}
function kbGetNames(ids) {
  const idx = kbLoad()
  const out = {}
  for (const id of ids) {
    const kb = idx.kbs.find((k) => k.id === id)
    if (kb) out[id] = kb.name
  }
  return out
}
function kbClearKnowledgeData(dataRoot) {
  rmSync(join(dataRoot, 'knowledge'), { recursive: true, force: true })
  rmSync(join(dataRoot, 'chroma'), { recursive: true, force: true })
}

// ─────────────────────────────────────────────────────────────────────────────
// Sidecar (port of sidecarManager.ts)
// ─────────────────────────────────────────────────────────────────────────────

let electronApp = null
async function getApp() {
  if (!electronApp) {
    const e = await getElectron()
    electronApp = e.app
  }
  return electronApp
}

let sidecarDataRoot = ''
let sidecarState = 'idle'
let currentChild = null
let currentPort = 0
let currentToken = ''
let hasBeenReady = false
let modelsReady = false
let bootPromise = null
let discovered = null
let pythonError = null
let lastMessage = ''
let lastCode = undefined
let sidecarQuitHooked = false

async function kbSidecarInit(opts) {
  sidecarDataRoot = opts.dataRoot
  setDataRoot(opts.dataRoot)
  const app = await getApp()
  if (!sidecarQuitHooked) {
    sidecarQuitHooked = true
    app.on('will-quit', () => kbSidecarStop())
  }
}
function kbSidecarGetState() {
  return sidecarState
}
function kbSidecarGetPythonError() {
  return pythonError
}
function kbSidecarGetModelsReady() {
  return modelsReady
}
function kbSidecarGetPort() {
  return currentPort
}
function kbSidecarGetToken() {
  return currentToken
}
function kbServiceDir() {
  return electronApp.isPackaged
    ? join(process.resourcesPath, 'kb-service')
    : join(electronApp.getAppPath(), 'kb-service')
}
function kbBundledModelDir() {
  if (!electronApp.isPackaged) return null
  const dir = join(process.resourcesPath, 'kb-models')
  return existsSync(dir) ? dir : null
}
function kbBundledRuntimePython() {
  if (!electronApp.isPackaged) return null
  const rel =
    process.platform === 'win32'
      ? ['kb-runtime', 'python', 'python.exe']
      : ['kb-runtime', 'python', 'bin', 'python3.12']
  const exe = join(process.resourcesPath, ...rel)
  return existsSync(exe) ? exe : null
}
function kbVenvPythonPath() {
  const rel =
    process.platform === 'win32'
      ? ['knowledge', 'runtime', 'venv', 'Scripts', 'python.exe']
      : ['knowledge', 'runtime', 'venv', 'bin', 'python']
  return join(sidecarDataRoot, ...rel)
}
function kbResolveKbPython() {
  return kbBundledRuntimePython() ?? kbVenvPythonPath()
}
function kbRunFile(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const code = typeof err.code === 'number' ? err.code : 1
        resolve({ code, stdout, stderr: stderr || String(err) })
        return
      }
      resolve({ code: 0, stdout, stderr })
    })
  })
}
async function kbDiscoverPython() {
  if (discovered) return discovered
  const envPy = process.env['FATIAO_KB_PYTHON']
  if (envPy && existsSync(envPy)) {
    discovered = { exe: envPy, launcherArgs: [] }
    pythonError = null
    return discovered
  }
  if (process.platform !== 'win32') {
    try {
      const probe = await kbRunFile('python3', ['-c', 'import sys'])
      if (probe.code === 0) {
        discovered = { exe: 'python3', launcherArgs: [] }
        pythonError = null
        return discovered
      }
      pythonError = probe.stderr || 'python3 probe failed'
    } catch {
      pythonError = 'python3 unavailable'
    }
    pythonError = '未找到 python3 (dev 模式需安装 Python 3.12+)'
    return null
  }
  try {
    const probe = await kbRunFile('py', ['-3.12-64', '-c', 'import sys'])
    if (probe.code === 0) {
      discovered = { exe: 'py', launcherArgs: ['-3.12-64'] }
      pythonError = null
      return discovered
    }
    pythonError = probe.stderr || 'py -3.12-64 probe failed'
  } catch {
    pythonError = 'py launcher unavailable'
  }
  const local = process.env['LOCALAPPDATA'] || ''
  const x64 = join(local, 'Programs', 'Python', 'Python312', 'python.exe')
  if (existsSync(x64)) {
    discovered = { exe: x64, launcherArgs: [] }
    pythonError = null
    return discovered
  }
  const arm64 = join(local, 'Programs', 'Python', 'Python312-arm64', 'python.exe')
  if (existsSync(arm64)) {
    discovered = { exe: arm64, launcherArgs: [] }
    pythonError = null
    return discovered
  }
  pythonError = '未找到 Python 3.12 x64 (chromadb 无 win-arm64 wheel)'
  return null
}
async function kbEnsureVenv() {
  if (kbBundledRuntimePython()) return { ok: true }
  const venvDir = join(sidecarDataRoot, 'knowledge', 'runtime', 'venv')
  const venvPython = kbVenvPythonPath()
  if (existsSync(venvPython)) return { ok: true }
  const py = await kbDiscoverPython()
  if (!py) {
    sidecarState = 'failed'
    lastMessage = pythonError || 'Python not found'
    lastCode = 'E_KB_PYTHON_NOT_FOUND'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  const create = await kbRunFile(py.exe, [...py.launcherArgs, '-m', 'venv', venvDir])
  if (create.code !== 0) {
    sidecarState = 'failed'
    lastMessage = create.stderr || '创建 Python 虚拟环境失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  const logDir = join(sidecarDataRoot, 'logs')
  mkdirSync(logDir, { recursive: true })
  const pipLogFd = openSync(join(logDir, 'kb-pip.log'), 'a')
  const pip = spawn(venvPython, ['-m', 'pip', 'install', '-r', join(kbServiceDir(), 'requirements.txt')], {
    stdio: ['ignore', pipLogFd, pipLogFd],
    windowsHide: true,
  })
  const pipCode = await new Promise((resolve) => {
    pip.once('exit', (c) => resolve(c ?? 0))
    pip.once('error', () => resolve(1))
  })
  closeSync(pipLogFd)
  if (pipCode !== 0) {
    sidecarState = 'failed'
    lastMessage = '安装知识库依赖失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  return { ok: true }
}
function kbFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}
function kbSleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
async function kbWaitHealthy(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) {
        const body = await res.json().catch(() => undefined)
        modelsReady = body && body.models_ready === true
        return true
      }
    } catch {
      // not up yet
    }
    await kbSleep(1000)
  }
  return false
}
function kbOnceExit(child) {
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)))
}
async function kbSidecarStart() {
  modelsReady = false
  const venvPython = kbResolveKbPython()
  const timeoutMs = hasBeenReady ? 10_000 : 120_000
  const backoff = [2000, 4000, 8000]
  for (let attempt = 0; attempt <= 3; attempt++) {
    const port = await kbFreePort()
    const token = randomUUID()
    currentPort = port
    currentToken = token
    const logDir = join(sidecarDataRoot, 'logs')
    mkdirSync(logDir, { recursive: true })
    const sidecarLogFd = openSync(join(logDir, 'kb-sidecar.log'), 'a')
    const child = spawn(
      venvPython,
      ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(port)],
      {
        cwd: kbServiceDir(),
        env: {
          ...process.env,
          FATIAO_KB_DATA_ROOT: sidecarDataRoot,
          FATIAO_KB_TOKEN: token,
          FATIAO_KB_PORT: String(port),
          ...(kbBundledModelDir() ? { FATIAO_KB_MODEL_DIR: kbBundledModelDir() } : {}),
        },
        stdio: ['ignore', sidecarLogFd, sidecarLogFd],
        windowsHide: true,
      },
    )
    currentChild = child
    child.once('exit', () => closeSync(sidecarLogFd))
    const exited = kbOnceExit(child)
    const errored = new Promise((resolve) => child.once('error', () => resolve(null)))
    const healthy = kbWaitHealthy(port, timeoutMs)
    const winner = await Promise.race([
      healthy.then((h) => ({ kind: 'healthy', healthy: h })),
      exited.then(() => ({ kind: 'exit' })),
      errored.then(() => ({ kind: 'error' })),
    ])
    if (winner.kind === 'healthy' && winner.healthy) {
      sidecarState = 'ready'
      hasBeenReady = true
      return { ok: true }
    }
    if (winner.kind === 'healthy') {
      try {
        child.kill()
      } catch {
        // already dead
      }
      lastMessage = '知识库服务启动超时'
    } else if (winner.kind === 'error') {
      lastMessage = '知识库服务启动失败'
    } else {
      lastMessage = '知识库服务进程异常退出'
    }
    currentChild = null
    if (attempt === 3) {
      sidecarState = 'failed'
      lastCode = 'E_KB_SIDECAR_UNREACHABLE'
      return { ok: false, message: lastMessage, fatiaoCode: lastCode }
    }
    await kbSleep(backoff[attempt])
  }
  sidecarState = 'failed'
  lastCode = 'E_KB_SIDECAR_UNREACHABLE'
  return { ok: false, message: lastMessage, fatiaoCode: lastCode }
}
function kbSidecarEnsureReady() {
  if (sidecarState === 'ready') return Promise.resolve({ ok: true })
  if (sidecarState === 'failed') {
    if (bootPromise) return bootPromise
    sidecarState = 'idle'
  }
  if (bootPromise) return bootPromise
  bootPromise = (async () => {
    sidecarState = 'booting'
    const venv = await kbEnsureVenv()
    if (!venv.ok) return venv
    return kbSidecarStart()
  })().finally(() => {
    bootPromise = null
  })
  return bootPromise
}
async function kbSidecarFetch(path, init, opts) {
  if (sidecarState !== 'ready') {
    return { ok: false, fatiaoCode: 'E_KB_SIDECAR_UNREACHABLE', message: '知识库服务不可用' }
  }
  const headers = init && init.headers ? new Headers(init.headers) : new Headers()
  headers.set('X-Fatiao-Token', currentToken)
  const timeoutMs = (opts && opts.timeoutMs) ?? 30_000
  const signal = (init && init.signal) ?? AbortSignal.timeout(timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${currentPort}${path}`, { ...init, headers, signal })
    const body = await res.json().catch(() => undefined)
    return { ok: res.ok, status: res.status, data: body }
  } catch (err) {
    const name = err && err.name
    if (name === 'TimeoutError' || (err instanceof DOMException && err.name === 'TimeoutError')) {
      return { ok: false, fatiaoCode: 'E_KB_TIMEOUT', message: '知识库服务响应超时' }
    }
    if (sidecarState === 'ready') {
      kbSidecarStop()
    }
    return { ok: false, fatiaoCode: 'E_KB_SIDECAR_UNREACHABLE', message: '知识库服务不可用' }
  }
}
function kbSidecarStop() {
  modelsReady = false
  const child = currentChild
  currentChild = null
  if (child && child.pid) {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'])
    } else {
      child.kill()
    }
  }
  sidecarState = 'idle'
}

// ─────────────────────────────────────────────────────────────────────────────
// capability gate (port of capabilityRegistry.knowledgeWanted)
// ─────────────────────────────────────────────────────────────────────────────

const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
function readDisabledSet(dataRoot) {
  const p = join(dataRoot, 'agent', 'plugins', 'disabled.json')
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'))
    if (!Array.isArray(raw)) return new Set()
    return new Set(raw.filter((x) => typeof x === 'string' && SAFE_SLUG_RE.test(x)))
  } catch {
    return new Set()
  }
}
// Mirrors capabilityEnabled(dataRoot,'knowledge') || capabilityEnabled(...,'retrieval').
// Scans the plugins root for enabled manifests declaring either capability
// truthy. Only fatiao-knowledge declares these caps, so this equals the host
// gate; inlined because the pack cannot import capabilityRegistry.
// ponytail: host reads a richer capability set; this pack only needs the two
// caps the KB retrieval path gates on. Expand if more caps are gated here.
function knowledgeWanted(dataRoot) {
  if (!dataRoot) return false
  const root = join(dataRoot, 'agent', 'plugins')
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return false
  }
  const disabled = readDisabledSet(dataRoot)
  for (const ent of entries) {
    if (!ent.isDirectory() || !SAFE_SLUG_RE.test(ent.name)) continue
    if (disabled.has(ent.name)) continue
    const manifestPath = join(root, ent.name, 'plugin.json')
    let manifest
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
    } catch {
      continue
    }
    const caps = manifest && manifest.capabilities
    if (!caps) continue
    const v = caps.knowledge ?? caps.retrieval
    if (v === true) return true
    if (v && typeof v === 'object') return true
  }
  return false
}

// ─────────────────────────────────────────────────────────────────────────────
// kbScope jail + retrieval (port of knowledgeTools.ts)
// ─────────────────────────────────────────────────────────────────────────────

const kbScope = new Map()
function setKnowledgeScope(sessionId, ids) {
  kbScope.set(sessionId, [...ids])
}
function clearKnowledgeScope(sessionId) {
  kbScope.delete(sessionId)
}

function parseSearchArgs(args) {
  if (!args || typeof args !== 'object') return null
  const kbIds = args.kbIds
  const query = args.query
  const limit = args.limit
  if (!Array.isArray(kbIds) || kbIds.length < 1 || kbIds.length > 8) return null
  for (const k of kbIds) if (typeof k !== 'string' || k.length < 1) return null
  if (typeof query !== 'string' || query.length < 1) return null
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) return null
  }
  return { kbIds, query, limit }
}

async function searchKnowledge(sessionId, args) {
  if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) {
    return { ok: false, message: PLUGIN_DISABLED_ZH, fatiaoCode: E.PLUGIN_DISABLED }
  }
  const attached = sessionId ? kbScope.get(sessionId) ?? [] : []
  if (attached.length === 0) {
    return { ok: false, message: '当前会话未挂载知识库', fatiaoCode: E.KB_NOT_FOUND }
  }
  for (const id of args.kbIds) {
    if (!attached.includes(id)) {
      return { ok: false, message: '该知识库未挂载到当前会话', fatiaoCode: E.KB_NOT_FOUND }
    }
  }
  const ensure = await kbSidecarEnsureReady()
  if (!ensure.ok) {
    return { ok: false, message: ensure.message ?? '知识库服务不可用', fatiaoCode: ensure.fatiaoCode }
  }
  const res = await kbSidecarFetch('/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kb_ids: args.kbIds, query: args.query, limit: args.limit ?? 5 }),
  })
  const body = (res.data ?? {}) || {}
  if (!res.ok || body.ok === false) {
    return {
      ok: false,
      message: body.error ?? res.message ?? '知识库检索失败',
      fatiaoCode: body.code ?? res.fatiaoCode,
    }
  }
  const items = (body.chunks ?? []).map((c) => ({
    source: c.source,
    tag: c.tag,
    chunk: c.chunk,
    score: c.score,
  }))
  return { ok: true, value: { items } }
}

async function runPluginRetrieval(sessionId, args) {
  const parsed = parseSearchArgs(args)
  if (!parsed) {
    return { ok: false, message: 'retrieval 参数无效（需要 query 与 kbIds）' }
  }
  return searchKnowledge(sessionId, parsed)
}

// ─────────────────────────────────────────────────────────────────────────────
// IPC channels (port of kbIpc.ts — 9 channels) + job poller + progress push
// ─────────────────────────────────────────────────────────────────────────────

function success(value) {
  return { ok: true, value }
}
function failure(message, fatiaoCode) {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}
function denyKb() {
  return failure(PLUGIN_DISABLED_ZH, E.PLUGIN_DISABLED)
}

// knowledge:progress push — the host used getMainWindow().webContents.send.
// The pack cannot reach the host's main window directly (host service allowlist
// excludes it), so it scans BrowserWindow.getAllWindows() via the allowlisted
// electron require and sends to every renderer. The single-window case is
// byte-identical to the host push; multi-window fan-out is harmless because the
// preload onKbProgress listener only lives in the KB renderer.
function push(payload) {
  void (async () => {
    try {
      const e = await getElectron()
      const wins = e.BrowserWindow.getAllWindows()
      for (const w of wins) {
        try {
          w.webContents.send('knowledge:progress', payload)
        } catch {
          // skip a window whose webContents is gone
        }
      }
    } catch {
      // electron not available (non-Electron harness) — no-op
    }
  })()
}

const ALLOW_EXT = [
  'txt', 'md', 'pdf', 'docx', 'pptx', 'xlsx', 'xlsm', 'csv', 'html', 'htm',
  'json', 'yaml', 'yml', 'epub', 'rtf', 'msg', 'ipynb', 'png', 'jpg', 'jpeg',
  'bmp', 'tiff', 'webp', 'mp3', 'wav', 'm4a', 'flac', 'ogg',
]
const MAX_FILE_BYTES = 5 * 1024 * 1024
function mimeFor(ext) {
  switch (ext) {
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case 'pptx': return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case 'xlsx':
    case 'xlsm': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case 'pdf': return 'application/pdf'
    case 'html':
    case 'htm': return 'text/html'
    case 'json': return 'application/json'
    case 'csv': return 'text/csv'
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'bmp': return 'image/bmp'
    case 'tiff': return 'image/tiff'
    case 'webp': return 'image/webp'
    case 'mp3': return 'audio/mpeg'
    case 'wav': return 'audio/wav'
    case 'm4a': return 'audio/mp4'
    case 'flac': return 'audio/flac'
    case 'ogg': return 'audio/ogg'
    default: return 'application/octet-stream'
  }
}

// Stream a file to the sidecar as multipart/form-data via Node's http module
// (mirrors kbIpc.sidecarUploadFile — never use Electron's undici fetch/bare
// curl for 127.0.0.1 large bodies).
function sidecarUploadFile(port, token, filePath, fileName, mime, kbId) {
  return new Promise((resolve) => {
    const fail = (error, code = 'E_KB_SIDECAR_UNREACHABLE') => {
      resolve({ data: { ok: false, code, error } })
    }
    const boundary = `----FatiaoKb${randomUUID().replace(/-/g, '')}`
    const safeName = fileName.replace(/["\r\n]/g, '_')
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="kb_id"\r\n\r\n` +
        `${kbId}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: ${mime}\r\n\r\n`,
      'utf8',
    )
    const closing = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
    const fileStream = createReadStream(filePath)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/ingest',
        method: 'POST',
        headers: {
          'X-Fatiao-Token': token,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Connection: 'close',
        },
        timeout: 0,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          try {
            resolve({ data: JSON.parse(raw) })
          } catch {
            resolve({ data: raw })
          }
        })
      },
    )
    req.on('error', (err) => fail(err.message || 'upload failed'))
    req.on('timeout', () => {
      req.destroy()
      fail('知识库服务响应超时', 'E_KB_TIMEOUT')
    })
    req.write(preamble)
    fileStream.on('error', (err) => {
      req.destroy()
      fail(err.message || '无法读取文件', E.KB_PARSE_FAILED)
    })
    fileStream.on('end', () => {
      req.end(closing)
    })
    fileStream.pipe(req, { end: false })
  })
}

const pendingPicks = new Map()
const commitLocks = new Set()
const inflightJobs = new Map()
let pollTimer = null
function dropPicks(pred) {
  for (const [id, p] of pendingPicks) {
    if (pred(p)) pendingPicks.delete(id)
  }
}
function dropJobs(pred) {
  for (const [jobId, t] of inflightJobs) {
    if (pred(jobId, t)) inflightJobs.delete(jobId)
  }
  if (inflightJobs.size === 0 && pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}
function registerJob(jobId, track) {
  inflightJobs.set(jobId, track)
  if (pollTimer) return
  pollTimer = setInterval(() => {
    const jobIds = [...inflightJobs.keys()]
    for (const id of jobIds) {
      const t = inflightJobs.get(id)
      if (!t) continue
      void (async () => {
        if (!inflightJobs.has(id)) return
        try {
          const res = await kbSidecarFetch('/job/' + id)
          if (!inflightJobs.has(id)) return
          const data = (res.data ?? {}) || {}
          if (res.ok && data.status === 'done') {
            kbUpdateFile(t.kbId, t.fileId, {
              status: 'done',
              chunks: data.chunks,
              ingestedAt: new Date().toISOString(),
            })
            push({ kbId: t.kbId, fileId: t.fileId, name: t.name, phase: 'done', chunks: data.chunks })
            inflightJobs.delete(id)
          } else if (res.ok && data.status === 'failed') {
            kbUpdateFile(t.kbId, t.fileId, {
              status: 'error',
              error: data.error ?? '入库失败',
            })
            push({
              kbId: t.kbId,
              fileId: t.fileId,
              name: t.name,
              phase: 'error',
              error: data.error ?? '入库失败',
              code: data.code,
            })
            inflightJobs.delete(id)
          }
        } catch {
          // sidecarFetch itself does not throw; keep the job pending if it does.
        }
        if (inflightJobs.size === 0 && pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
      })()
    }
  }, 1500)
}

async function ingestPickedFile(kbId, pick) {
  const { absPath: path, name, ext, size } = pick
  const fileId = randomUUID()
  kbAddFile(kbId, { id: fileId, name, ext, size })
  push({ kbId, fileId, name, phase: 'uploading' })
  const ensure = await kbSidecarEnsureReady()
  if (!ensure.ok) {
    kbUpdateFile(kbId, fileId, { status: 'error', error: ensure.message })
    push({ kbId, fileId, name, phase: 'error', error: ensure.message, code: ensure.fatiaoCode })
    return { fileId, error: ensure.message || '知识库服务启动失败' }
  }
  const upload = await sidecarUploadFile(
    kbSidecarGetPort(),
    kbSidecarGetToken(),
    path,
    name,
    mimeFor(ext),
    kbId,
  )
  const body = (upload.data ?? {}) || {}
  const kbNow = kbList().find((k) => k.id === kbId)
  if (!kbNow) {
    if (body.job_id) {
      try {
        await kbSidecarFetch('/delete_kb', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kb_id: kbId }),
        })
      } catch (err) {
        console.error('[kb] sidecar delete_kb (post-upload) failed', err)
      }
    }
    return { fileId }
  }
  if (!kbNow.files.find((f) => f.id === fileId)) {
    if (body.job_id) {
      try {
        await kbSidecarFetch('/delete_file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kb_id: kbId, file_name: name }),
        })
      } catch (err) {
        console.error('[kb] sidecar delete_file (post-upload) failed', err)
      }
    }
    return { fileId }
  }
  if (body.ok && body.status === 'queued' && body.job_id) {
    kbUpdateFile(kbId, fileId, { jobId: body.job_id })
    registerJob(body.job_id, { kbId, fileId, name })
    return { fileId }
  }
  if (body.ok && (body.status === 'done' || !body.status)) {
    kbUpdateFile(kbId, fileId, {
      status: 'done',
      chunks: body.chunks,
      ingestedAt: new Date().toISOString(),
    })
    push({ kbId, fileId, name, phase: 'done', chunks: body.chunks })
    return { fileId }
  }
  const error = body.error ?? body.code ?? '解析失败'
  kbUpdateFile(kbId, fileId, { status: 'error', error })
  push({ kbId, fileId, name, phase: 'error', error, code: body.code })
  return { fileId, error }
}

async function deleteCommittedFile(kbId, fileId) {
  const kb = kbList().find((k) => k.id === kbId)
  if (!kb) return failure('知识库不存在', E.KB_NOT_FOUND)
  const file = kb.files.find((f) => f.id === fileId)
  if (!file) return null
  dropJobs((_, t) => t.kbId === kbId && t.fileId === fileId)
  const ensure = await kbSidecarEnsureReady()
  if (!ensure.ok) {
    return failure(
      ensure.message || '知识库服务不可用',
      ensure.fatiaoCode ?? E.KB_SIDECAR_UNREACHABLE,
    )
  }
  const res = await kbSidecarFetch('/delete_file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kb_id: kbId, file_name: file.name }),
  })
  if (!res.ok) {
    const body = (res.data ?? {}) || {}
    return failure(body.error ?? res.message ?? '删除失败', body.code ?? res.fatiaoCode)
  }
  kbRemoveFile(kbId, fileId)
  return null
}

// ── Channel validators (port of kbIpc zod schemas) ──
function vCreate(params) {
  if (!params || typeof params !== 'object') return 'name: Required'
  if (typeof params.name !== 'string') return 'name: Required'
  const t = params.name.trim()
  if (t.length < 1) return 'name: String must contain at least 1 character(s)'
  if (t.length > 40) return 'name: String must contain at most 40 character(s)'
  return null
}
function vRename(params) {
  if (!params || typeof params !== 'object') return 'kbId: Required'
  if (typeof params.kbId !== 'string' || params.kbId.length < 1) return 'kbId: String must contain at least 1 character(s)'
  if (typeof params.name !== 'string') return 'name: Required'
  const t = params.name.trim()
  if (t.length < 1) return 'name: String must contain at least 1 character(s)'
  if (t.length > 40) return 'name: String must contain at most 40 character(s)'
  return null
}
function vKbId(params) {
  if (!params || typeof params !== 'object') return 'kbId: Required'
  if (typeof params.kbId !== 'string' || params.kbId.length < 1) return 'kbId: String must contain at least 1 character(s)'
  return null
}
function vRemoveFile(params) {
  if (!params || typeof params !== 'object') return 'kbId: Required'
  if (typeof params.kbId !== 'string' || params.kbId.length < 1) return 'kbId: String must contain at least 1 character(s)'
  if (typeof params.fileId !== 'string') return 'fileId: Required'
  return null
}
function vPickFiles(params) {
  if (!params || typeof params !== 'object') return 'kbId: Required'
  if (typeof params.kbId !== 'string' || params.kbId.length < 1) return 'kbId: String must contain at least 1 character(s)'
  if (params.__testPaths !== undefined) {
    if (!Array.isArray(params.__testPaths) || params.__testPaths.length > 200) return '__testPaths: Array must contain at most 200 element(s)'
    for (const p of params.__testPaths) if (typeof p !== 'string' || p.length < 1) return '__testPaths: Invalid'
  }
  return null
}
function vCommitFiles(params) {
  if (!params || typeof params !== 'object') return 'kbId: Required'
  if (typeof params.kbId !== 'string' || params.kbId.length < 1) return 'kbId: String must contain at least 1 character(s)'
  if (params.addPickIds !== undefined) {
    if (!Array.isArray(params.addPickIds) || params.addPickIds.length > 200) return 'addPickIds: Array must contain at most 200 element(s)'
  }
  if (params.removeFileIds !== undefined) {
    if (!Array.isArray(params.removeFileIds) || params.removeFileIds.length > 200) return 'removeFileIds: Array must contain at most 200 element(s)'
  }
  return null
}
function vDropPicks(params) {
  if (!params || typeof params !== 'object') return 'kbId: Required'
  if (typeof params.kbId !== 'string' || params.kbId.length < 1) return 'kbId: String must contain at least 1 character(s)'
  if (params.pickIds !== undefined) {
    if (!Array.isArray(params.pickIds) || params.pickIds.length > 200) return 'pickIds: Array must contain at most 200 element(s)'
  }
  return null
}

function registerKnowledgeIpc(bridge) {
  const P = 'fatiao-knowledge' // channel namespace (slug prefix enforced by hostBridge)

  bridge.registerIpcChannel(`${P}:list`, async () => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      return success(kbList())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:create`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vCreate(params)
      if (v) return failure(v)
      return success(kbCreate(params.name))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:rename`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vRename(params)
      if (v) return failure(v)
      return success(kbRename(params.kbId, params.name))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:remove`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vKbId(params)
      if (v) return failure(v)
      const kbId = params.kbId
      dropJobs((_, t) => t.kbId === kbId)
      dropPicks((p) => p.kbId === kbId)
      const removed = kbRemove(kbId)
      if (kbSidecarGetState() === 'ready') {
        try {
          await kbSidecarFetch('/delete_kb', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kb_id: kbId }),
          })
        } catch (err) {
          console.error('[kb] sidecar delete_kb failed', err)
        }
      }
      return success({ removed })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:removeFile`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vRemoveFile(params)
      if (v) return failure(v)
      const del = await deleteCommittedFile(params.kbId, params.fileId)
      if (del) return del
      return success({ removed: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:pickFiles`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vPickFiles(params)
      if (v) return failure(v)
      const kbId = params.kbId
      const kb = kbList().find((k) => k.id === kbId)
      if (!kb) return failure('知识库不存在', E.KB_NOT_FOUND)
      const testPaths = params.__testPaths
      let filePaths
      if (Array.isArray(testPaths) && testPaths.length > 0) {
        filePaths = testPaths
      } else {
        const e = await getElectron()
        const win = e.BrowserWindow.getAllWindows()[0] || null
        const opts = {
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'Documents', extensions: ALLOW_EXT }],
        }
        const picked = win
          ? await e.dialog.showOpenDialog(win, opts)
          : await e.dialog.showOpenDialog(opts)
        if (picked.canceled) return success({ files: [] })
        filePaths = picked.filePaths
      }
      const { basename } = await import('node:path')
      const { extname } = await import('node:path')
      const files = []
      const skipped = []
      for (const path of filePaths) {
        const name = basename(path)
        const ext = extname(name).slice(1).toLowerCase()
        if (!ALLOW_EXT.includes(ext)) {
          skipped.push({ name, error: '不支持的文件格式' })
          continue
        }
        let size
        try {
          size = (await stat(path)).size
        } catch {
          skipped.push({ name, error: '无法读取文件' })
          continue
        }
        if (size > MAX_FILE_BYTES) {
          skipped.push({ name, error: '文件超过 5MB 上限' })
          push({ kbId, name, phase: 'error', error: '文件超过 5MB 上限', code: E.KB_UNSUPPORTED_FORMAT })
          continue
        }
        const pendingForKb = [...pendingPicks.values()].filter((p) => p.kbId === kbId).length
        if (pendingForKb + files.length >= 200) {
          skipped.push({ name, error: '一次最多 200 个文件' })
          continue
        }
        const pickId = randomUUID()
        pendingPicks.set(pickId, { pickId, kbId, absPath: path, name, ext, size })
        files.push({ pickId, name, ext, size })
      }
      return success({ files, skipped })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:commitFiles`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vCommitFiles(params)
      if (v) return failure(v)
      const kbId = params.kbId
      const addPickIds = params.addPickIds ?? []
      const removeFileIds = params.removeFileIds ?? []
      const kb = kbList().find((k) => k.id === kbId)
      if (!kb) return failure('知识库不存在', E.KB_NOT_FOUND)
      if (commitLocks.has(kbId)) return failure('正在保存')
      commitLocks.add(kbId)
      try {
        const picks = []
        for (const pickId of addPickIds) {
          const pick = pendingPicks.get(pickId)
          if (!pick || pick.kbId !== kbId) continue
          picks.push(pick)
        }
        const pickNames = new Set(picks.map((p) => p.name))
        const replaceIds = kb.files
          .filter((f) => removeFileIds.includes(f.id) && pickNames.has(f.name))
          .map((f) => f.id)
        const leftoverRemove = removeFileIds.filter((id) => !replaceIds.includes(id))
        const removed = []
        for (const fileId of replaceIds) {
          const del = await deleteCommittedFile(kbId, fileId)
          if (del) return del
          removed.push(fileId)
        }
        const fileIds = []
        let attempted = 0
        let errors = 0
        let firstError = ''
        const consumedPickIds = []
        for (const pick of picks) {
          attempted++
          try {
            await stat(pick.absPath)
          } catch {
            pendingPicks.delete(pick.pickId)
            consumedPickIds.push(pick.pickId)
            errors++
            if (!firstError) firstError = '无法读取文件'
            push({ kbId, name: pick.name, phase: 'error', error: '无法读取文件', code: E.KB_PARSE_FAILED })
            continue
          }
          const r = await ingestPickedFile(kbId, pick)
          pendingPicks.delete(pick.pickId)
          consumedPickIds.push(pick.pickId)
          if (r.fileId) fileIds.push(r.fileId)
          if (r.error) {
            errors++
            if (!firstError) firstError = r.error
          }
        }
        for (const fileId of leftoverRemove) {
          const del = await deleteCommittedFile(kbId, fileId)
          if (del) {
            if (!firstError) firstError = del.message
            continue
          }
          removed.push(fileId)
        }
        if (fileIds.length === 0 && removed.length === 0 && (attempted > 0 || removeFileIds.length > 0)) {
          return failure(firstError || '保存失败')
        }
        if (firstError && fileIds.length === 0 && removed.length === 0) {
          return failure(firstError)
        }
        return success({ fileIds, removed, consumedPickIds, error: firstError || undefined })
      } finally {
        commitLocks.delete(kbId)
      }
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:dropPicks`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vDropPicks(params)
      if (v) return failure(v)
      const { kbId, pickIds } = params
      if (pickIds && pickIds.length > 0) {
        for (const id of pickIds) {
          const p = pendingPicks.get(id)
          if (p && p.kbId === kbId) pendingPicks.delete(id)
        }
      } else {
        dropPicks((p) => p.kbId === kbId)
      }
      return success({ dropped: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:status`, async () => {
    return success({
      state: kbSidecarGetState(),
      modelsReady: kbSidecarGetModelsReady(),
      error: kbSidecarGetPythonError(),
    })
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Register
// ─────────────────────────────────────────────────────────────────────────────

export function register(bridge) {
  hostRequire = bridge.require

  // ── Store services ──
  bridge.registerService('initStore', (args) => {
    kbInit(args.dataRoot)
  })
  bridge.registerService('kbList', () => kbList())
  bridge.registerService('kbCreate', (args) => kbCreate(args.name))
  bridge.registerService('kbRename', (args) => kbRename(args.id, args.name))
  bridge.registerService('kbRemove', (args) => kbRemove(args.id))
  bridge.registerService('kbRemoveFile', (args) => kbRemoveFile(args.kbId, args.fileId))
  bridge.registerService('kbAddFiles', (args) => {
    const out = []
    for (const meta of args.files || []) {
      const f = kbAddFile(args.kbId, meta)
      if (f) out.push(f)
    }
    return out
  })
  bridge.registerService('kbUpdateFile', (args) => kbUpdateFile(args.kbId, args.fileId, args.patch))
  bridge.registerService('kbGetNames', (args) => kbGetNames(args.ids || []))
  bridge.registerService('kbIsIngested', (args) => kbIsIngested(args.kbId))
  bridge.registerService('kbClearData', (args) => {
    kbClearKnowledgeData(args.dataRoot)
  })

  // ── Sidecar services ──
  bridge.registerService('initSidecarManager', (args) => kbSidecarInit(args))
  bridge.registerService('ensureReady', () => kbSidecarEnsureReady())
  bridge.registerService('sidecarFetch', (args) => {
    const init =
      args.init ??
      (args.body !== undefined
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args.body) }
        : undefined)
    return kbSidecarFetch(args.path, init, args.opts)
  })
  bridge.registerService('stopSidecar', () => {
    kbSidecarStop()
  })
  bridge.registerService('getSidecarState', () => kbSidecarGetState())
  bridge.registerService('getPort', () => kbSidecarGetPort())
  bridge.registerService('getToken', () => kbSidecarGetToken())
  bridge.registerService('getModelsReady', () => kbSidecarGetModelsReady())
  bridge.registerService('getPythonError', () => kbSidecarGetPythonError())

  // ── kbScope + retrieval ──
  bridge.registerService('setKnowledgeScope', (args) => {
    setKnowledgeScope(args.sessionId, args.kbIds || [])
  })
  bridge.registerService('clearKnowledgeScope', (args) => {
    clearKnowledgeScope(args.sessionId)
  })
  bridge.registerRetrieval((sessionId, args) => runPluginRetrieval(sessionId, args))

  // ── Data root (host calls at S11 boot) ──
  bridge.registerService('setDataRoot', (args) => {
    setDataRoot(args.root)
  })

  // ── IPC channels (9) ──
  registerKnowledgeIpc(bridge)

  // ── Lifecycle (mirrors index.ts:244-261 boot wiring) ──
  bridge.onLifecycle(async (event) => {
    if (event.type === 'app-ready') {
      if (knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) {
        kbInit(_dataRoot)
        await kbSidecarInit({ dataRoot: _dataRoot })
        // Prewarm the sidecar in the background so KB calls never wait on a cold
        // start (first-ever boot may download models — async, non-blocking).
        setTimeout(() => {
          void kbSidecarEnsureReady().catch(() => {})
        }, 3000)
      }
    } else if (event.type === 'before-quit') {
      kbSidecarStop()
    }
  })

  // Disposer: stop the sidecar on unload/disable.
  return () => {
    kbSidecarStop()
  }
}

export function dispose() {
  kbSidecarStop()
}
