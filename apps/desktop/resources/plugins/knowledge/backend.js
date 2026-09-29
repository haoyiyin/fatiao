// knowledge/backend.js — KB execution layer (S10).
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

import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, copyFileSync, cpSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, dirname, resolve, basename, extname, isAbsolute } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { spawn, execFile } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { get as httpsGet } from 'node:https'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

// Pack root — backend.js always lives at <pack>/backend.js; kb-service sidecar ships inside the pack (S7 decouple).
const here = dirname(fileURLToPath(import.meta.url))

// Pure config parser. Never throws: invalid values fall back to defaults; concurrency null means automatic.
export function parseEmbedConfig(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const mode = r.embeddingMode === 'cloud' ? 'cloud' : 'local'
  const baseUrl =
    typeof r.cloudBaseUrl === 'string' && r.cloudBaseUrl.trim()
      ? r.cloudBaseUrl.trim().replace(/\/+$/, '')
      : 'https://api.openai.com'
  const apiKey = typeof r.cloudApiKey === 'string' ? r.cloudApiKey : ''
  const model =
    typeof r.cloudModel === 'string' && r.cloudModel.trim()
      ? r.cloudModel.trim()
      : 'text-embedding-3-small'
  const concurrency = Number.isFinite(r.embedConcurrency) && Number.isInteger(r.embedConcurrency) && r.embedConcurrency >= 1 && r.embedConcurrency <= 16
    ? r.embedConcurrency
    : null
  return { mode, baseUrl, apiKey, model, concurrency }
}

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
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg'])
let audioDepsReady = false
let audioDepsInFlight = null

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
/** KB names render verbatim into the model-facing prompt ({{kbs}} JSON), so
 * collapse whitespace/newlines and cap the length — a name must not be able to
 * smuggle prompt instructions text (local-user self-inflicted today, but the
 * prompt is an UNTRUSTED boundary by policy). */
export function kbSanitizeName(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
}
function kbCreate(name) {
  const trimmed = kbSanitizeName(name)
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
  const trimmed = kbSanitizeName(name)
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
let lastEmbedCfgKey = null

function kbReadEmbedConfig() {
  const fp = join(here, 'config.json')
  if (!existsSync(fp)) return parseEmbedConfig({})
  try {
    return parseEmbedConfig(JSON.parse(readFileSync(fp, 'utf-8')))
  } catch {
    return parseEmbedConfig({})
  }
}
function kbApplyEmbedConfig() {
  const cfg = kbReadEmbedConfig()
  const key = JSON.stringify(cfg)
  if (lastEmbedCfgKey !== null && lastEmbedCfgKey !== key) kbSidecarStop()
  lastEmbedCfgKey = key
  return cfg
}

// ── PBS on-demand bootstrap (S11) ──
// Printed once at load: which revision of the pack is running and whether the payload
// that ships inside it is present. Device-side debugging used to be guesswork.
try {
  console.log(
    '[knowledge] bundled payload revision 1.2.0 | runtime=' + existsSync(new URL('./runtime', import.meta.url)) +
      ' wheels=' + existsSync(new URL('./wheels', import.meta.url)) +
      ' models=' + existsSync(new URL('./models', import.meta.url)) +
      ' onnx=' + existsSync(new URL('./models/embeddinggemma-300m-onnx/model_quantized.onnx', import.meta.url)),
  )
} catch {
  /* logging must never break the pack */
}

const PBS_RELEASE = '20260825'
const PY_VER = '3.12.14'
const PBS_BASE = `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}`
const PBS_HASHES = {
  'cpython-3.12.14+20260825-aarch64-pc-windows-msvc-install_only.tar.gz':
    '57dd692b459609127d1b2d448e2033606da7089b9c5d3f9868a54899a87fad26',
  'cpython-3.12.14+20260825-x86_64-pc-windows-msvc-install_only.tar.gz':
    '15d25c455ea25d6b24d7e58eabdf744fd0db3cfb977934ae08fd2237acd8ccc1',
  'cpython-3.12.14+20260825-aarch64-apple-darwin-install_only.tar.gz':
    '62eef3fcf48fa4f792d0d6d267c140b81aaea0edca4ae0641d8021854314f966',
  'cpython-3.12.14+20260825-x86_64-apple-darwin-install_only.tar.gz':
    '65da7bc373ea36cb7e413f2a20bcced9eeb7e5a83fa554ce9f6ec79abb8d7e31',
}
const EXTRA_INDEX_URL = 'https://abetlen.github.io/llama-cpp-python/whl/cpu'
// Pinned: an unpinned resolve picks 0.3.35, whose macosx_11_0_arm64 wheel is
// corrupt ("Bad uncompressed size ... lib/libggml-base.0.20.0.dylib"). 0.3.29 on
// this CPU index is clean on macosx_11_0_arm64 (Phase 0.8). Keep in sync with
// kb-service/requirements.txt and kbBootstrap.selfcheck.mjs.
const LLAMA_CPP_PIN = 'llama-cpp-python==0.3.29'

// ── embedding model on-demand (S11) ──
const MODEL_FILENAME = 'embeddinggemma-300M-Q8_0.gguf'
const MODEL_SHA256 = 'b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63'
const MODEL_FILENAME_Q4 = 'embeddinggemma-300M-Q4_K_M.gguf'
const MODEL_SHA256_Q4 = '1116f16ff6b3e24361d1a030a51797607820810da38c744e270f7b0eb59fde2c'
function kbModelUrl() {
  const src = process.env['FATIAO_KB_MODEL_SRC']
  if (src) {
    if (src.endsWith('.gguf')) return src
    return src.replace(/\/+$/, '') + '/' + MODEL_FILENAME
  }
  const hf = process.env['HF_ENDPOINT'] || 'https://huggingface.co'
  return `${hf}/ggml-org/embeddinggemma-300M-GGUF/resolve/main/${MODEL_FILENAME}`
}
async function kbEnsureModel() {
  // Default runtime is ONNX: a present ONNX payload is enough. Do not fetch GGUF
  // just because the sidecar still sets FATIAO_KB_MODEL_DIR for the gguf fallback.
  if (kbBundledOnnxDir()) {
    const ggufDir = kbBundledModelDir()
    if (existsSync(join(ggufDir, MODEL_FILENAME_Q4)) || existsSync(join(ggufDir, MODEL_FILENAME))) return ggufDir
    return kbBundledOnnxDir()
  }
  const bundledDirQ4 = existsSync(join(kbBundledModelDir(), MODEL_FILENAME_Q4))
  if (bundledDirQ4) return kbBundledModelDir()
  const bundledDir = kbBundledModelDir()
  if (existsSync(join(bundledDir, MODEL_FILENAME))) return bundledDir
  const destQ4 = join(sidecarDataRoot, 'knowledge', 'models', MODEL_FILENAME_Q4)
  if (existsSync(destQ4)) {
    const got = await kbHashFile(destQ4)
    if (got.toLowerCase() === MODEL_SHA256_Q4.toLowerCase()) return join(sidecarDataRoot, 'knowledge', 'models')
  }
  const destDir = join(sidecarDataRoot, 'knowledge', 'models')
  const dest = join(destDir, MODEL_FILENAME)
  const part = dest + '.part'
  mkdirSync(destDir, { recursive: true })
  if (existsSync(dest)) {
    lastMessage = '校验模型哈希…'
    const got = await kbHashFile(dest)
    if (got.toLowerCase() === MODEL_SHA256.toLowerCase()) return destDir
    try { rmSync(dest, { force: true }) } catch {}
    lastMessage = '模型哈希校验失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  const url = kbModelUrl()
  const delays = [2000, 5000, 10000]
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt === 0) lastMessage = '下载嵌入模型…'
      let sz = 0
      try { if (existsSync(part)) sz = (await stat(part)).size } catch {}
      await kbHttpsDownload(url, part, sz)
      lastMessage = '校验模型哈希…'
      const got = await kbHashFile(part)
      if (got.toLowerCase() !== MODEL_SHA256.toLowerCase()) {
        try { rmSync(part, { force: true }) } catch {}
        lastMessage = '模型哈希校验失败'
        lastCode = 'E_KB_BOOTSTRAP_FAILED'
        throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
      }
      renameSync(part, dest)
      break
    } catch (e) {
      lastErr = e
      if (e && e.fatiaoCode === 'E_KB_BOOTSTRAP_FAILED') throw e
      if (attempt === 2) break
      await kbSleep(delays[attempt] ?? 5000)
    }
  }
  if (!existsSync(dest)) {
    if (lastErr && lastErr.fatiaoCode) throw lastErr
    lastMessage = (lastErr && lastErr.message) || '下载嵌入模型失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  return destDir
}
function kbPbsAsset() {
  const p = process.platform
  const a = process.arch
  let asset = null
  // win-arm64 has no chromadb wheel and no llama-cpp-python CPU build, so an ARM64
  // Windows device runs the x64 interpreter under emulation instead (see the
  // system-python probe, which refuses Python312-arm64 for the same reason).
  if (p === 'win32' && (a === 'x64' || a === 'arm64')) asset = `cpython-${PY_VER}+${PBS_RELEASE}-x86_64-pc-windows-msvc-install_only.tar.gz`
  else if (p === 'darwin' && a === 'x64') asset = `cpython-${PY_VER}+${PBS_RELEASE}-x86_64-apple-darwin-install_only.tar.gz`
  else if (p === 'darwin' && a === 'arm64') asset = `cpython-${PY_VER}+${PBS_RELEASE}-aarch64-apple-darwin-install_only.tar.gz`
  else return null
  const sha256 = PBS_HASHES[asset] ?? null
  const base = process.env['FATIAO_KB_PYTHON_SRC'] || PBS_BASE
  const url = `${base.replace(/\/+$/, '')}/${asset.replace('+', '%2B')}`
  return { asset, url, sha256 }
}
function kbHttpsDownload(url, dest, resumeFrom) {
  return new Promise((resolve, reject) => {
    const headers = {}
    if (resumeFrom > 0) headers['Range'] = `bytes=${resumeFrom}-`
    const req = httpsGet(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        kbHttpsDownload(res.headers.location, dest, resumeFrom).then(resolve, reject)
        return
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume()
        reject(new Error(`HTTP ${res.statusCode} for ${url}`))
        return
      }
      const flags = res.statusCode === 206 ? 'a' : 'w'
      const ws = createWriteStream(dest, { flags })
      pipeline(res, ws).then(() => resolve(), reject)
    })
    req.on('error', reject)
  })
}
async function kbHashFile(file) {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}
// ── bundled payload (真随包) ──────────────────────────────────────────────────
// The interpreter tarball and the wheel set ship inside this pack so the first run
// needs no network at all. Both are verified against the same pinned hashes the
// download path uses; the network stays as a fallback when a platform is missing.
let kbBundledWheelsUsed = false
function kbPbsPlatformKey() {
  const p = process.platform
  const a = process.arch
  // always x64 on Windows: see kbPbsAsset()
  if (p === 'win32') return 'x86_64-pc-windows-msvc'
  if (p === 'darwin') return a === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  return 'linux'
}
function kbBundledPbsTarball(info) {
  const dir = join(here, 'runtime')
  if (!existsSync(dir)) return null
  if (existsSync(join(dir, info.asset))) return join(dir, info.asset)
  const hit = readdirSync(dir).filter((f) => f.endsWith('.tar.gz') && f.includes(kbPbsPlatformKey()))
  return hit.length ? join(dir, hit[0]) : null
}
function kbBundledWheelDir() {
  const base = join(here, 'wheels')
  if (!existsSync(base)) return null
  // always the x64 wheel set on Windows: see kbPbsAsset()
  const key = process.platform === 'win32' ? 'win32-x64' : process.platform === 'darwin' ? 'darwin-arm64' : 'linux'
  const dir = join(base, key)
  if (!existsSync(dir)) return null
  return readdirSync(dir).some((f) => f.endsWith('.whl')) ? dir : null
}
function kbPipIndexArgs() {
  return kbBundledWheelsUsed ? ['--no-index'] : ['--extra-index-url', EXTRA_INDEX_URL]
}

function kbLog(msg) { try { console.log('[knowledge] ' + msg) } catch {} }
async function kbBootstrapPbs() {
  const info = kbPbsAsset()
  if (!info || !info.sha256) return { ok: false }
  const pbsRoot = join(sidecarDataRoot, 'knowledge', 'runtime', 'pbs')
  const dest = join(pbsRoot, info.asset)
  const part = dest + '.part'
  const extracted = join(pbsRoot, 'extracted')
  mkdirSync(pbsRoot, { recursive: true })
  let skipDownload = false
  if (existsSync(dest)) {
    try {
      const got = await kbHashFile(dest)
      if (got.toLowerCase() === info.sha256.toLowerCase()) skipDownload = true
      else try { rmSync(dest, { force: true }) } catch {}
    } catch {}
  }
  // The pack ships this very tarball (runtime/). Use it before touching the network: a
  // machine that cannot reach the release host could otherwise never finish setup, and
  // the download failure surfaced as a Python-not-found hint (see kbEnsureVenv's catch).
  if (!skipDownload) {
    const bundled = kbBundledPbsTarball(info)
    if (bundled) {
      try {
        const got = await kbHashFile(bundled)
        if (got.toLowerCase() === info.sha256.toLowerCase()) {
          try { rmSync(part, { force: true }) } catch {}
          copyFileSync(bundled, dest)
          skipDownload = true
          kbLog('python runtime taken from the pack: ' + info.asset)
        } else {
          kbLog('bundled python runtime hash mismatch → downloading instead: ' + bundled)
        }
      } catch (e) {
        kbLog('bundled python runtime unusable (' + ((e && e.message) || 'error') + ') → downloading instead')
      }
    }
  }
  const delays = [2000, 5000, 10000]
  let lastErr = null
  for (let attempt = 0; skipDownload ? false : attempt < 3; attempt++) {
    try {
      if (attempt === 0) lastMessage = '下载 Python 运行时…'
      let sz = 0
      try { if (existsSync(part)) sz = (await stat(part)).size } catch {}
      await kbHttpsDownload(info.url, part, sz)
      lastMessage = '校验哈希…'
      const got = await kbHashFile(part)
      if (got.toLowerCase() !== info.sha256.toLowerCase()) {
        try { rmSync(part, { force: true }) } catch {}
        lastMessage = '哈希校验失败'
        lastCode = 'E_KB_BOOTSTRAP_FAILED'
        throw Object.assign(new Error('哈希校验失败'), { fatiaoCode: 'E_KB_BOOTSTRAP_FAILED' })
      }
      try { rmSync(dest, { force: true }) } catch {}
      renameSync(part, dest)
      break
    } catch (e) {
      lastErr = e
      if (e && e.fatiaoCode === 'E_KB_BOOTSTRAP_FAILED') throw e
      if (attempt === 2) break
      await kbSleep(delays[attempt] ?? 5000)
    }
  }
  if (!existsSync(dest)) {
    if (lastErr && lastErr.fatiaoCode) throw lastErr
    lastMessage = (lastErr && lastErr.message) || '下载 Python 运行时失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  lastMessage = '解压…'
  mkdirSync(extracted, { recursive: true })
  const tarBin = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : '/usr/bin/tar'
  const tarRes = await kbRunFile(tarBin, ['-xzf', dest, '-C', extracted])
  if (tarRes.code !== 0) {
    // ponytail: pure-JS untar only if system tar missing
    lastMessage = tarRes.stderr || '解压失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  let pyExe = null
  const winExe = join(extracted, 'python', 'python.exe')
  const posixExe = join(extracted, 'python', 'bin', 'python3')
  const altPosix = join(extracted, 'python', 'bin', 'python3.12')
  if (existsSync(winExe)) pyExe = winExe
  else if (existsSync(posixExe)) pyExe = posixExe
  else if (existsSync(altPosix)) pyExe = altPosix
  else {
    // fallback: search one level
    try {
      for (const e of readdirSync(extracted)) {
        const c = join(extracted, e, 'python.exe')
        const d = join(extracted, e, 'bin', 'python3')
        if (existsSync(c)) { pyExe = c; break }
        if (existsSync(d)) { pyExe = d; break }
      }
    } catch {}
  }
  if (!pyExe || !existsSync(pyExe)) {
    lastMessage = '未找到解压后的 Python'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  lastMessage = '创建虚拟环境…'
  const venvDir = join(sidecarDataRoot, 'knowledge', 'runtime', 'venv')
  const venvCreate = await kbRunFile(pyExe, ['-m', 'venv', venvDir])
  if (venvCreate.code !== 0) {
    lastMessage = venvCreate.stderr || '创建 Python 虚拟环境失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  lastMessage = '校验依赖…'
  const venvPython = kbVenvPythonPath()
  let wheelDir
  try {
    wheelDir = await kbVerifyPinnedWheels(venvPython)
  } catch (e) {
    lastMessage = (e && e.message) || '知识库依赖校验失败'
    lastCode = (e && e.fatiaoCode) || 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  lastMessage = '安装依赖…'
  const logDir = join(sidecarDataRoot, 'logs')
  mkdirSync(logDir, { recursive: true })
  const pipLogFd = openSync(join(logDir, 'kb-pip.log'), 'a')
  const pip = spawn(venvPython, ['-m', 'pip', 'install', '-r', join(kbServiceDir(), 'requirements.txt'), ...kbPipIndexArgs(), '--find-links', wheelDir], {
    stdio: ['ignore', pipLogFd, pipLogFd],
    windowsHide: true,
  })
  const pipCode = await new Promise((resolve) => {
    pip.once('exit', (c) => resolve(c ?? 0))
    pip.once('error', () => resolve(1))
  })
  closeSync(pipLogFd)
  if (pipCode === 0) {
    kbWriteDepsMarker(venvDir)
    pythonError = null
  }
  if (pipCode !== 0) {
    lastMessage = '安装知识库依赖失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    throw Object.assign(new Error(lastMessage), { fatiaoCode: lastCode })
  }
  return { ok: true }
}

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
  // Probe leftovers (no system Python) must not survive a successful bundled boot.
  return sidecarState === 'failed' ? pythonError : null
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
  return join(here, 'kb-service')
}
function kbBundledVenvPython() {
  const rel = process.platform === 'win32'
    ? ['runtime', 'venv', 'Scripts', 'python.exe']
    : ['runtime', 'venv', 'bin', 'python']
  return join(here, ...rel)
}
function kbBundledPythonHome() {
  return join(here, 'runtime', 'python')
}
function kbBundledModelDir() {
  return join(here, 'models', 'embeddinggemma-300m')
}
function kbBundledOnnxDir() {
  const d = join(here, 'models', 'embeddinggemma-300m-onnx')
  return existsSync(join(d, 'model_quantized.onnx')) ? d : null
}
function kbBundledTesseractDir() {
  return join(here, 'runtime', 'tesseract')
}
function kbRelocateBundledVenv() {
  const cfg = join(here, 'runtime', 'venv', 'pyvenv.cfg')
  if (!existsSync(cfg)) return
  const home = kbBundledPythonHome()
  if (!existsSync(home)) return
  let text = readFileSync(cfg, 'utf8')
  const next = text.replace(/^home\s*=\s*.*$/m, 'home = ' + home)
  if (next !== text) writeFileSync(cfg, next, 'utf8')
}
function kbVenvPythonPath() {
  if (existsSync(kbBundledVenvPython())) return kbBundledVenvPython()
  const rel =
    process.platform === 'win32'
      ? ['knowledge', 'runtime', 'venv', 'Scripts', 'python.exe']
      : ['knowledge', 'runtime', 'venv', 'bin', 'python']
  return join(sidecarDataRoot, ...rel)
}
function kbResolveKbPython() {
  return kbVenvPythonPath()
}
function kbRunFile(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const code = typeof err.code === 'number' ? err.code : 1
        // Node wraps spawn failures as "Command failed: …". Never surface that
        // as the user-facing pythonError — the probe is only a capability check.
        resolve({ code, stdout, stderr: (stderr || '').trim() })
        return
      }
      resolve({ code: 0, stdout, stderr })
    })
  })
}
// Pre-flight integrity gate for the pinned llama-cpp-python wheel. Downloads
// the exact pinned wheel, verifies the ZIP (zipfile.testzip) BEFORE pip install,
// and fails closed with a message naming the file and the expected pin. This is
// what stops a future CPU-index change from silently reintroducing the corrupt
// 0.3.35 arm64 wheel. Returns the wheel dir so pip can install from it.
async function kbVerifyPinnedWheels(venvPython) {
  const wheelDir = join(sidecarDataRoot, 'knowledge', 'runtime', 'wheels')
  rmSync(wheelDir, { recursive: true, force: true })
  mkdirSync(wheelDir, { recursive: true })
  const bundledWheels = kbBundledWheelDir()
  if (bundledWheels) {
    cpSync(bundledWheels, wheelDir, { recursive: true })
    kbBundledWheelsUsed = true
    kbLog('installing from bundled wheels ' + bundledWheels)
    return wheelDir
  }
  const dl = await kbRunFile(venvPython, [
    '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input',
    '--no-deps', '--only-binary', 'llama-cpp-python',
    LLAMA_CPP_PIN, '--extra-index-url', EXTRA_INDEX_URL, '-d', wheelDir,
  ])
  if (dl.code !== 0) {
    const msg = `下载知识库依赖 ${LLAMA_CPP_PIN} 失败：${(dl.stderr || '').trim() || '未知错误'}`
    throw Object.assign(new Error(msg), { fatiaoCode: 'E_KB_BOOTSTRAP_FAILED' })
  }
  const wheels = readdirSync(wheelDir).filter((f) => f.toLowerCase().endsWith('.whl'))
  if (wheels.length === 0) {
    const msg = `未下载到 ${LLAMA_CPP_PIN} 的 wheel，无法校验完整性`
    throw Object.assign(new Error(msg), { fatiaoCode: 'E_KB_BOOTSTRAP_FAILED' })
  }
  for (const w of wheels) {
    const fp = join(wheelDir, w)
    const check = await kbRunFile(venvPython, [
      '-c', 'import zipfile,sys; print(zipfile.ZipFile(sys.argv[1]).testzip() or "")', fp,
    ])
    const bad = (check.stdout || '').trim()
    if (check.code !== 0 || bad !== '') {
      const detail = bad ? `（损坏的 ZIP 成员：${bad}）` : `（ZIP 无法打开：${(check.stderr || '').trim()}）`
      const msg =
        `知识库依赖 wheel 完整性校验失败：${w}${detail}。` +
        `期望版本 ${LLAMA_CPP_PIN}（CPU 索引可能已提供损坏的 wheel）。` +
        '请稍后重试，或改用其它已知可用的版本。'
      throw Object.assign(new Error(msg), { fatiaoCode: 'E_KB_BOOTSTRAP_FAILED' })
    }
  }
  return wheelDir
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
      const probe = await kbRunFile('python3', [
        '-c', 'import sys; raise SystemExit(0 if sys.version_info[:2] >= (3, 12) else 1)',
      ])
      if (probe.code === 0) {
        discovered = { exe: 'python3', launcherArgs: [] }
        pythonError = null
        return discovered
      }
      pythonError = kbPythonRequirementHint()
    } catch {
      pythonError = kbPythonRequirementHint()
    }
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
  pythonError = kbPythonRequirementHint()
  return null
}
// Platform-aware "no usable Python" copy. The x64 requirement is a Windows
// constraint (chromadb ships no win-arm64 wheel); it must never be shown as a
// global/macOS requirement.
function kbPythonRequirementHint() {
  if (process.platform === 'darwin') {
    return '未找到 Python 3.12+（开发模式需安装，例如 brew install python@3.12；也可由首次使用时的内置运行时自动下载）'
  }
  if (process.platform === 'win32') {
    const arch = process.arch === 'arm64' ? '（本机为 arm64，仍需 64 位 x64 Python）' : ''
    return `未找到 Python 3.12 x64${arch} (chromadb 无 win-arm64 wheel，请安装 64 位 Python 3.12)`
  }
  return '未找到 Python 3.12+'
}
/** Records that a venv finished provisioning — the readiness check keys off it. */
function kbWriteDepsMarker(venvDir) {
  try { writeFileSync(join(venvDir, '.fatiao-deps-ok'), new Date().toISOString() + '\n') } catch { /* ignore */ }
}

async function kbEnsureVenv() {
  pythonError = null
  if (existsSync(kbBundledVenvPython())) {
    kbRelocateBundledVenv()
    // A shipped venv is complete by construction.
    kbWriteDepsMarker(join(sidecarDataRoot, 'knowledge', 'runtime', 'venv'))
    return { ok: true }
  }
  const venvDir = join(sidecarDataRoot, 'knowledge', 'runtime', 'venv')
  const venvPython = kbVenvPythonPath()
  const depsMarker = join(venvDir, '.fatiao-deps-ok')
  // Ready only when the install COMPLETED (marker). A half-provisioned venv still
  // has bin/python — an interrupted pip run (e.g. a wheel that failed its CRC
  // check) used to count as ready, so the sidecar crash-looped on
  // ModuleNotFoundError forever with a Chinese "abnormal exit" in the UI.
  if (existsSync(venvPython) && existsSync(depsMarker)) {
    pythonError = null
    return { ok: true }
  }
  if (existsSync(venvDir)) {
    console.log('[knowledge] venv incomplete (no deps marker) → reprovisioning')
    try { rmSync(venvDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  // Pack PBS first. macOS /usr/bin/python3 is often <3.12; probing it first used to
  // paint "Command failed: python3 -c …" while the pack runtime would have worked.
  try {
    const boot = await kbBootstrapPbs()
    if (boot.ok) {
      pythonError = null
      return { ok: true }
    }
  } catch (e) {
    sidecarState = 'failed'
    lastMessage = (e && e.message) || lastMessage || pythonError || 'Python not found'
    lastCode = (e && e.fatiaoCode) || lastCode || 'E_KB_BOOTSTRAP_FAILED'
    pythonError = lastMessage
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  const py = await kbDiscoverPython()
  if (!py) {
    sidecarState = 'failed'
    lastMessage = pythonError || kbPythonRequirementHint()
    lastCode = 'E_KB_PYTHON_NOT_FOUND'
    pythonError = lastMessage
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  const create = await kbRunFile(py.exe, [...py.launcherArgs, '-m', 'venv', venvDir])
  if (create.code !== 0) {
    sidecarState = 'failed'
    lastMessage = create.stderr || '创建 Python 虚拟环境失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  let wheelDir
  try {
    wheelDir = await kbVerifyPinnedWheels(venvPython)
  } catch (e) {
    sidecarState = 'failed'
    lastMessage = (e && e.message) || '知识库依赖校验失败'
    lastCode = (e && e.fatiaoCode) || 'E_KB_BOOTSTRAP_FAILED'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  const logDir = join(sidecarDataRoot, 'logs')
  mkdirSync(logDir, { recursive: true })
  const pipLogFd = openSync(join(logDir, 'kb-pip.log'), 'a')
  const pip = spawn(venvPython, ['-m', 'pip', 'install', '-r', join(kbServiceDir(), 'requirements.txt'), ...kbPipIndexArgs(), '--find-links', wheelDir], {
    stdio: ['ignore', pipLogFd, pipLogFd],
    windowsHide: true,
  })
  const pipCode = await new Promise((resolve) => {
    pip.once('exit', (c) => resolve(c ?? 0))
    pip.once('error', () => resolve(1))
  })
  closeSync(pipLogFd)
  if (pipCode !== 0) {
    // A truncated/corrupt cached wheel fails its CRC on every retry — drop the
    // cache so the next attempt re-downloads instead of failing identically.
    try {
      const tail = readFileSync(join(logDir, 'kb-pip.log'), 'utf8').slice(-4000)
      if (/Bad CRC|BadZipFile/i.test(tail)) {
        console.log('[knowledge] corrupt wheel detected in pip log → clearing wheel cache')
        rmSync(join(sidecarDataRoot, 'knowledge', 'runtime', 'wheels'), { recursive: true, force: true })
      }
    } catch { /* ignore */ }
    sidecarState = 'failed'
    lastMessage = '安装知识库依赖失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }
  // Marker written only after a successful install — see the readiness check.
  kbWriteDepsMarker(venvDir)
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
  const embedCfg = kbApplyEmbedConfig()
  modelsReady = false
  const venvPython = kbResolveKbPython()
  if (existsSync(kbBundledVenvPython())) kbRelocateBundledVenv()
  let modelDir = null
  if (embedCfg.mode !== 'cloud') {
    try {
      modelDir = await kbEnsureModel()
    } catch (e) {
      sidecarState = 'failed'
      lastMessage = (e && e.message) || lastMessage || '模型哈希校验失败'
      lastCode = (e && e.fatiaoCode) || lastCode || 'E_KB_BOOTSTRAP_FAILED'
      return { ok: false, message: lastMessage, fatiaoCode: lastCode }
    }
  }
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
          ...(modelDir ? { FATIAO_KB_MODEL_DIR: modelDir } : {}),
          ...(kbBundledOnnxDir() ? { FATIAO_KB_ONNX_DIR: kbBundledOnnxDir() } : {}),
          ...(existsSync(kbBundledTesseractDir()) ? { FATIAO_KB_TESSERACT_DIR: kbBundledTesseractDir() } : {}),
          ...(embedCfg.concurrency !== null ? { FATIAO_KB_EMBED_CONCURRENCY: String(embedCfg.concurrency) } : {}),
          ...(embedCfg.mode === 'cloud'
            ? {
                FATIAO_KB_EMBED_MODE: 'cloud',
                FATIAO_KB_EMBED_BASE_URL: embedCfg.baseUrl,
                ...(embedCfg.apiKey ? { FATIAO_KB_EMBED_API_KEY: embedCfg.apiKey } : {}),
                FATIAO_KB_EMBED_MODEL: embedCfg.model,
              }
            : {}),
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
// ── Test seam (kbTools.selfcheck.mjs) ──
// The chat-tool selfcheck drives the import path (index registration, status,
// per-file outcome) without booting the python venv — a cold bootstrap is
// minutes of network work. Setting an override replaces ONLY the readiness
// gate; production code never calls it. Pass null to restore.
let kbEnsureReadyOverride = null
export function __setSidecarEnsureForTest(fn) {
  kbEnsureReadyOverride = typeof fn === 'function' ? fn : null
}

function kbSidecarEnsureReady() {
  if (kbEnsureReadyOverride) return Promise.resolve(kbEnsureReadyOverride())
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
// truthy. Only the knowledge pack declares these caps, so this equals the host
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

/**
 * Per-session KB mount, kept as TWO sources so neither entry path can silently
 * drop the other:
 *   - composer: the @ picker's selection. The host REPLACES this part at every
 *     run start (setKnowledgeScope), including @-removal semantics — unchanged
 *     from before.
 *   - chat: knowledge bases attached by the model through
 *     plugin.knowledge.mount, which outlive an @-send.
 * The EFFECTIVE scope (union, composer first, de-duplicated) is what retrieval
 * jails against and what getKnowledgeScope hands back to the host for the
 * {{kbs}} prompt list.
 */
const kbScope = new Map()
function effectiveKnowledgeScope(sessionId) {
  const entry = kbScope.get(sessionId)
  if (!entry) return []
  const out = []
  const seen = new Set()
  for (const id of [...entry.composer, ...entry.chat]) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}
function setKnowledgeScope(sessionId, ids) {
  const entry = kbScope.get(sessionId) ?? { composer: [], chat: [] }
  entry.composer = [...ids]
  kbScope.set(sessionId, entry)
}
function clearKnowledgeScope(sessionId) {
  kbScope.delete(sessionId)
}
/** Chat part only — the @-mounted part is never touched from this path. */
function setChatKnowledgeScope(sessionId, ids) {
  const entry = kbScope.get(sessionId) ?? { composer: [], chat: [] }
  entry.chat = [...ids]
  kbScope.set(sessionId, entry)
}
/**
 * Composer part only — used by the host when a RUN ENDS: the @ selection is
 * per-send (the renderer re-sends it on the next message), while chat mounts
 * (`plugin.knowledge.mount`) are meant to outlive the run that created them.
 * Dropping the whole entry here would silently un-mount a chat-attached KB the
 * moment its own run finished.
 */
function clearComposerKnowledgeScope(sessionId) {
  const entry = kbScope.get(sessionId)
  if (!entry) return
  if (entry.chat.length === 0) kbScope.delete(sessionId)
  else kbScope.set(sessionId, { composer: [], chat: entry.chat })
}

function parseSearchArgs(args) {
  if (!args || typeof args !== 'object') return null
  const query = args.query
  const limit = args.limit
  if (typeof query !== 'string' || query.length < 1) return null
  // kbIds is OPTIONAL. The jail is the SESSION scope (kbScope), not the caller's
  // list, so a model that omits ids (or echoes a KB *name* instead of an id)
  // must still get an answer over the mounted set — resolving happens against
  // the session scope in searchKnowledge. A present-but-malformed list is still
  // rejected (the tool schema declares an array of strings).
  let kbIds
  if (args.kbIds !== undefined && args.kbIds !== null) {
    if (!Array.isArray(args.kbIds) || args.kbIds.length > 8) return null
    for (const k of args.kbIds) if (typeof k !== 'string' || k.length < 1) return null
    kbIds = args.kbIds
  }
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) return null
  }
  return { kbIds, query, limit }
}

/**
 * Resolve the caller's kbIds against the session's mounted set.
 * Mounted = allowed, so an unknown/name-shaped id never fails the call:
 * keep the ids that DO match, otherwise search every mounted KB.
 */
function resolveScopedKbIds(attached, requested) {
  const asked = Array.isArray(requested) ? requested : []
  const hit = asked.filter((id) => attached.includes(id))
  if (hit.length === asked.length && hit.length > 0) return hit
  if (asked.length > 0) {
    try {
      console.warn(
        '[knowledge] plugin.knowledge.ask adjusted kbIds',
        JSON.stringify({ asked, mounted: attached, using: hit.length > 0 ? hit : attached }),
      )
    } catch { /* logging only */ }
  }
  return hit.length > 0 ? hit : attached
}

/**
 * Test seam for askScope.selfcheck.mjs — the argument parsing + session-scope
 * resolution are pure and must be provable without booting the python sidecar.
 */
export const __askScope = { parseSearchArgs, resolveScopedKbIds }

async function searchKnowledge(sessionId, args) {
  if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) {
    return { ok: false, message: PLUGIN_DISABLED_ZH, fatiaoCode: E.PLUGIN_DISABLED }
  }
  const attached = sessionId ? effectiveKnowledgeScope(sessionId) : []
  if (attached.length === 0) {
    try {
      console.warn(
        '[knowledge] plugin.knowledge.ask denied: session has no mounted KB',
        JSON.stringify({ sessionId, asked: args.kbIds ?? null }),
      )
    } catch { /* logging only */ }
    return {
      ok: false,
      // The model reads this, so it names the self-correcting path (attach it
      // itself) as well as the user's. '未挂载' is asserted by askScope.selfcheck.
      message: '当前会话未挂载知识库（先用 plugin.knowledge.mount action=attach 挂载，或让用户在输入框用 @ 选择）。',
      fatiaoCode: E.KB_NOT_FOUND,
    }
  }
  const kbIds = resolveScopedKbIds(attached, args.kbIds)
  const ensure = await kbSidecarEnsureReady()
  if (!ensure.ok) {
    return { ok: false, message: ensure.message ?? '知识库服务不可用', fatiaoCode: ensure.fatiaoCode }
  }
  const res = await kbSidecarFetch('/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kb_ids: kbIds, query: args.query, limit: args.limit ?? 5 }),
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
    return { ok: false, message: 'retrieval 参数无效（需要 query）' }
  }
  return searchKnowledge(sessionId, parsed)
}

// ─────────────────────────────────────────────────────────────────────────────
// Chat-driven KB management — plugin.knowledge.kb / plugin.knowledge.mount
// ─────────────────────────────────────────────────────────────────────────────
//
// Host-seat native tools: the handlers run in the MAIN-process pack instance,
// because that instance owns the KB index, the python sidecar and the
// per-session kbScope Map (the sandbox worker's instance owns none of them).
// They let the model create/import/attach a KB from the chat instead of relying
// on the composer @ picker, and they never throw — every failure is an
// actionable { ok:false, message } the model can self-correct from.

const KB_MAX_BATCH = 200
const KB_IMPORT_BUDGET_MS = 3000
const KB_NOT_INGESTED_ZH = '知识库尚未入库文档，请先上传文件'

/** kbList, but a broken store reads as null instead of throwing. */
function kbTryList() {
  try {
    return kbList()
  } catch {
    return null
  }
}
/** First non-empty string among `keys` (declared kebab-case key first, then
 * the camelCase spelling some callers emit). */
function kbFirstString(args, keys) {
  for (const key of keys) {
    const v = args[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return ''
}
function kbFlag(args, keys) {
  for (const key of keys) if (typeof args[key] === 'boolean') return args[key]
  return false
}
/** Split a model-supplied multi-value string (newlines and/or commas). */
function kbSplitRefs(raw) {
  const text = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '')
  return [...new Set(text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean))]
}
/** Names of every KB, for a self-correcting not-found message. */
function kbNameHint() {
  const kbs = kbTryList() ?? []
  if (kbs.length === 0) return '还没有任何知识库（用 plugin.knowledge.kb action=create name=… 创建）'
  return '可用：' + kbs.map((kb) => kb.name).join('、')
}

/**
 * Resolve one KB reference (id, exact name, or unique case-insensitive
 * substring) to a KB record. Not-found AND ambiguous fail with the available
 * names attached, so the model can retry in the same turn instead of guessing.
 */
function kbResolveRef(ref) {
  const raw = String(ref ?? '').trim()
  if (!raw) return { ok: false, message: '缺少知识库名称或 id。' + kbNameHint() }
  const kbs = kbTryList()
  if (!kbs) return { ok: false, message: '知识库索引不可用（数据目录未初始化）' }
  if (kbs.length === 0) return { ok: false, message: kbNameHint() }
  const byId = kbs.find((kb) => kb.id === raw)
  if (byId) return { ok: true, kb: byId }
  const byName = kbs.find((kb) => kb.name === raw)
  if (byName) return { ok: true, kb: byName }
  const needle = raw.toLowerCase()
  const hits = kbs.filter((kb) => kb.name.toLowerCase().includes(needle))
  if (hits.length === 1) return { ok: true, kb: hits[0] }
  const quoted = kbSanitizeName(raw)
  if (hits.length > 1) {
    return {
      ok: false,
      message: `"${quoted}" 匹配到多个知识库（${hits.map((kb) => kb.name).join('、')}），请用完整的名称或 id。${kbNameHint()}`,
    }
  }
  return { ok: false, message: `未找到知识库 "${quoted}"。${kbNameHint()}` }
}

/** Resolve the KB a single-KB action applies to. */
function kbRequireTarget(args) {
  const ref = kbFirstString(args, ['kb', 'kb-id', 'kbId'])
  if (!ref) {
    return { ok: false, message: '需要 kb（知识库名称或 id；先用 action=list 查看）' }
  }
  return kbResolveRef(ref)
}

function kbFileView(f) {
  const out = { id: f.id, name: f.name, status: f.status }
  if (typeof f.ext === 'string') out.ext = f.ext
  if (typeof f.size === 'number') out.size = f.size
  if (typeof f.chunks === 'number') out.chunks = f.chunks
  if (f.error) out.error = f.error
  return out
}
function kbView(kb, includeFiles) {
  const files = Array.isArray(kb.files) ? kb.files : []
  const view = {
    id: kb.id,
    name: kb.name,
    files: files.length,
    doneFiles: files.filter((f) => f.status === 'done').length,
    ingested: kbIsIngested(kb.id),
  }
  if (includeFiles) view.fileList = files.map(kbFileView)
  return view
}
function kbFileIds(kbId) {
  const kb = (kbTryList() ?? []).find((k) => k.id === kbId)
  return kb ? (kb.files || []).map((f) => f.id) : []
}
/** The id of the file ingestPickedFile just registered (its kbAddFile runs
 * synchronously before its first await, so the diff is already visible here). */
function kbNewFileId(kbId, before) {
  const kb = (kbTryList() ?? []).find((k) => k.id === kbId)
  if (!kb) return null
  const added = (kb.files || []).filter((f) => !before.has(f.id))
  return added.length > 0 ? added[added.length - 1].id : null
}

// ── kb action=… ──

function kbActionList(args) {
  const includeFiles = kbFlag(args, ['include-files', 'includeFiles'])
  const refs = kbSplitRefs(kbFirstString(args, ['kb', 'kb-id', 'kbId']))
  let kbs = kbTryList()
  if (!kbs) return { ok: false, message: '知识库索引不可用（数据目录未初始化）' }
  if (refs.length > 0) {
    const picked = []
    for (const ref of refs) {
      const r = kbResolveRef(ref)
      if (!r.ok) return r
      picked.push(r.kb)
    }
    kbs = picked
  }
  if (kbs.length === 0) return { ok: true, kbs: [], note: kbNameHint() }
  return { ok: true, kbs: kbs.map((kb) => kbView(kb, includeFiles)) }
}

function kbActionCreate(args) {
  const name = kbSanitizeName(kbFirstString(args, ['name', 'kb']))
  if (!name) return { ok: false, message: '需要 name（新知识库的名称）' }
  const existing = (kbTryList() ?? []).find((kb) => kb.name === name)
  if (existing) return { ok: false, message: `知识库 "${name}" 已存在（id ${existing.id}）` }
  const kb = kbCreate(name)
  return {
    ok: true,
    kb: { id: kb.id, name: kb.name },
    note: '已创建（空的）。用 action=add-files paths=<每行一个文件路径> 导入文件，入库完成后再用 plugin.knowledge.mount action=attach 挂载。',
  }
}

function kbActionRename(args) {
  const target = kbRequireTarget(args)
  if (!target.ok) return target
  const name = kbSanitizeName(kbFirstString(args, ['name']))
  if (!name) return { ok: false, message: '需要 name（新名称）' }
  const clash = (kbTryList() ?? []).find((kb) => kb.id !== target.kb.id && kb.name === name)
  if (clash) return { ok: false, message: `已存在同名知识库 "${name}"（id ${clash.id}）` }
  const renamed = kbRename(target.kb.id, name)
  return { ok: true, kb: { id: renamed.id, name: renamed.name }, renamedFrom: target.kb.name }
}

function kbActionDelete(args) {
  const target = kbRequireTarget(args)
  if (!target.ok) return target
  const kbId = target.kb.id
  const name = target.kb.name
  dropJobs((_, t) => t.kbId === kbId)
  dropPicks((p) => p.kbId === kbId)
  const removed = kbRemove(kbId)
  if (!removed) return { ok: false, message: `知识库 "${name}" 已不存在` }
  // Detach everywhere: a deleted KB must not linger in a mounted session's
  // prompt or in the retrieval jail.
  for (const [sessionId, sidEntry] of [...kbScope]) {
    const composer = sidEntry.composer.filter((id) => id !== kbId)
    const chat = sidEntry.chat.filter((id) => id !== kbId)
    if (composer.length !== sidEntry.composer.length || chat.length !== sidEntry.chat.length) {
      kbScope.set(sessionId, { composer, chat })
    }
  }
  kbSidecarForgetKb(kbId)
  return { ok: true, removed: true, kb: { id: kbId, name } }
}

function kbActionRemoveFile(args) {
  const target = kbRequireTarget(args)
  if (!target.ok) return target
  const kb = target.kb
  const fileId = kbFirstString(args, ['file-id', 'fileId'])
  if (!fileId) return { ok: false, message: '需要 file-id（用 action=files 查看每个文件的 id）' }
  const file = (kb.files || []).find((f) => f.id === fileId)
  if (!file) return { ok: false, message: `知识库 "${kb.name}" 中没有文件 ${fileId}（用 action=files 查看）` }
  dropJobs((_, t) => t.kbId === kb.id && t.fileId === fileId)
  const removed = kbRemoveFile(kb.id, fileId)
  kbSidecarForgetFile(kb.id, file.name)
  return { ok: true, removed, kb: { id: kb.id, name: kb.name }, file: { id: fileId, name: file.name } }
}

function kbActionFiles(args) {
  const target = kbRequireTarget(args)
  if (!target.ok) return target
  const kb = target.kb
  const files = Array.isArray(kb.files) ? kb.files : []
  return {
    ok: true,
    kb: { id: kb.id, name: kb.name },
    ingested: kbIsIngested(kb.id),
    files: files.map(kbFileView),
  }
}

async function kbActionAddFiles(args, ctx) {
  const target = kbRequireTarget(args)
  if (!target.ok) return target
  const kb = target.kb
  const refs = kbSplitRefs(kbFirstString(args, ['paths', 'path', 'files']))
  if (refs.length === 0) return { ok: false, message: '需要 paths（每行或逗号分隔一个文件路径）' }
  if (refs.length > KB_MAX_BATCH) {
    return { ok: false, message: `一次最多导入 ${KB_MAX_BATCH} 个文件（收到 ${refs.length} 个），请分批导入` }
  }
  // Same gate the file dialog applies: supported extension, real file, ≤5MB.
  const cwd = ctx && typeof ctx.cwd === 'string' && ctx.cwd ? ctx.cwd : process.cwd()
  const accepted = []
  const warnings = []
  for (const ref of refs) {
    const absPath = isAbsolute(ref) ? ref : resolve(cwd, ref)
    const name = basename(absPath)
    const ext = extname(name).slice(1).toLowerCase()
    if (!ext || !ALLOW_EXT.includes(ext)) {
      warnings.push({ path: ref, reason: `不支持的文件格式（${ext || '无扩展名'}）` })
      continue
    }
    let info
    try {
      info = await stat(absPath)
    } catch {
      // Name the resolved path: a RELATIVE path resolves against the session cwd
      // (ctx.cwd) — the model can retry with the absolute path in the same turn.
      warnings.push({ path: ref, reason: `文件不存在或无法读取（按 ${absPath} 找）` })
      continue
    }
    if (!info.isFile()) {
      warnings.push({ path: ref, reason: '不是一个文件' })
      continue
    }
    if (info.size > MAX_FILE_BYTES) {
      warnings.push({
        path: ref,
        reason: `超过 5MB 上限（${(info.size / 1024 / 1024).toFixed(1)}MB）`,
      })
      continue
    }
    accepted.push({ path: ref, absPath, name, ext, size: info.size })
  }
  if (accepted.length === 0) {
    return {
      ok: false,
      message: '没有可导入的文件：' + warnings.map((w) => `${w.path}（${w.reason}）`).join('；'),
      rejected: warnings,
    }
  }

  const entries = []
  const inflight = []
  for (const item of accepted) {
    const before = new Set(kbFileIds(kb.id))
    let promise
    try {
      // ingestPickedFile's sync prefix already does kbAddFile + progress push,
      // so calling it non-awaited registers the file here — adding it again
      // would double-list it in the index.
      promise = ingestPickedFile(kb.id, {
        absPath: item.absPath,
        name: item.name,
        ext: item.ext,
        size: item.size,
      })
    } catch (err) {
      entries.push({
        path: item.path,
        name: item.name,
        fileId: null,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
      continue
    }
    const entry = { path: item.path, name: item.name, fileId: kbNewFileId(kb.id, before), status: 'pending' }
    entries.push(entry)
    inflight.push(
      Promise.resolve(promise)
        .then((r) => {
          if (r && r.fileId) entry.fileId = r.fileId
          if (r && r.error) {
            entry.status = 'error'
            entry.error = r.error
          } else {
            entry.status = 'done'
          }
        })
        .catch((err) => {
          entry.status = 'error'
          entry.error = err instanceof Error ? err.message : String(err)
        }),
    )
  }

  // Bounded wait. The FIRST import bootstraps the python venv (minutes on a
  // cold machine), so report what is known after ~3s and let the rest finish in
  // the background — the job poller keeps writing status into the KB index.
  await Promise.race([
    Promise.allSettled(inflight),
    new Promise((resolveDone) => {
      const t = setTimeout(resolveDone, KB_IMPORT_BUDGET_MS)
      // Never hold the event loop open for the reporting deadline alone.
      if (typeof t.unref === 'function') t.unref()
    }),
  ])

  const pending = entries.filter((e) => e.status === 'pending')
  const failed = entries.filter((e) => e.status === 'error')
  const note = []
  if (failed.length > 0) {
    note.push(failed.map((e) => `${e.name}（${e.error || '入库失败'}）`).join('；'))
  }
  if (pending.length > 0) {
    note.push(`${pending.length} 个文件仍在后台入库，用 action=files 查看进度`)
  }
  return {
    ok: true,
    kb: { id: kb.id, name: kb.name },
    files: entries,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(note.length > 0 ? { note: note.join('；') + '。' } : {}),
  }
}

const KB_ACTIONS = 'list | create | rename | delete | add-files | remove-file | files'

async function executeKbTool(args, ctx) {
  try {
    if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) {
      return { ok: false, message: PLUGIN_DISABLED_ZH }
    }
    const a = args && typeof args === 'object' ? args : {}
    const action = String(a.action ?? '').trim()
    switch (action) {
      case 'list': return kbActionList(a)
      case 'create': return kbActionCreate(a)
      case 'rename': return kbActionRename(a)
      case 'delete': return kbActionDelete(a)
      case 'add-files': return await kbActionAddFiles(a, ctx)
      case 'remove-file': return kbActionRemoveFile(a)
      case 'files': return kbActionFiles(a)
      default:
        return {
          ok: false,
          message: action
            ? `未知 action "${kbSanitizeName(action)}"，可用：${KB_ACTIONS}`
            : `缺少 action，可用：${KB_ACTIONS}`,
        }
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

// ── best-effort sidecar cleanup (never blocks the tool) ──

function kbSidecarForgetKb(kbId) {
  if (kbSidecarGetState() !== 'ready') return
  try {
    void kbSidecarFetch(
      '/delete_kb',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kb_id: kbId }),
      },
      { timeoutMs: 5000 },
    ).catch(() => {})
  } catch {
    /* best effort */
  }
}
function kbSidecarForgetFile(kbId, fileName) {
  if (kbSidecarGetState() !== 'ready') return
  try {
    void kbSidecarFetch(
      '/delete_file',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kb_id: kbId, file_name: fileName }),
      },
      { timeoutMs: 5000 },
    ).catch(() => {})
  } catch {
    /* best effort */
  }
}

// ── mount action=… (per-session attach / detach / list) ──

function kbSessionIdOf(ctx) {
  return ctx && typeof ctx.sessionId === 'string' && ctx.sessionId ? ctx.sessionId : null
}
function kbRequireSession(ctx) {
  const sessionId = kbSessionIdOf(ctx)
  if (!sessionId) {
    return {
      ok: false,
      message:
        '挂载知识库需要一个活动会话（本次调用没有 sessionId），请在用户对话中调用本工具；用户也可以直接在输入框用 @ 选择知识库。',
    }
  }
  return { ok: true, sessionId }
}
/** Attached KBs with their name and which path mounted them. */
function kbMountView(sessionId) {
  const entry = kbScope.get(sessionId)
  const composer = entry ? entry.composer : []
  const chat = entry ? entry.chat : []
  const byId = new Map((kbTryList() ?? []).map((kb) => [kb.id, kb]))
  const out = []
  const add = (id, source) => {
    const kb = byId.get(id)
    if (!kb) return
    const seen = out.find((o) => o.id === id)
    if (seen) {
      if (!seen.source.split('+').includes(source)) seen.source = `${seen.source}+${source}`
      return
    }
    out.push({ id, name: kbSanitizeName(kb.name) || id, source })
  }
  for (const id of composer) add(id, 'composer')
  for (const id of chat) add(id, 'chat')
  return out
}

/** Cosmetic echo: renders the same @KB chip the composer produces. */
async function annotateMountedKbs(bridge, ctx, sessionId, kbs) {
  try {
    if (!kbs.length) return
    if (!bridge || !bridge.host || typeof bridge.host.call !== 'function') return
    await bridge.host.call('annotateMessage', {
      sessionId,
      ...(ctx && ctx.runId ? { runId: ctx.runId } : {}),
      target: 'user',
      annotation: {
        kind: 'kb',
        items: kbs.map((kb) => ({ id: kb.id, label: kbSanitizeName(kb.name), prefix: '@' })),
      },
    })
  } catch {
    // Best effort only — a failed annotation must never fail the mount.
  }
}

async function executeMountTool(bridge, args, ctx) {
  try {
    if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) {
      return { ok: false, message: PLUGIN_DISABLED_ZH }
    }
    const a = args && typeof args === 'object' ? args : {}
    const action = String(a.action ?? '').trim()
    const session = kbRequireSession(ctx)
    if (!session.ok) return session
    const sessionId = session.sessionId
    const refs = kbSplitRefs(kbFirstString(a, ['kbs', 'kb', 'kbIds', 'kb-ids', 'ids']))

    if (action === 'list') {
      const attached = kbMountView(sessionId)
      return {
        ok: true,
        attached,
        note:
          attached.length === 0
            ? `当前会话没有挂载知识库。${kbNameHint()}`
            : '检索用 plugin.knowledge.ask（不传 kbIds 搜索全部已挂载的知识库）。source=composer 是用户在输入框用 @ 选的，source=chat 是通过本工具挂载的。',
      }
    }

    if (action === 'attach') {
      if (refs.length === 0) {
        return { ok: false, message: `需要 kbs（逗号或换行分隔的知识库名称或 id）。${kbNameHint()}` }
      }
      const entry = kbScope.get(sessionId) ?? { composer: [], chat: [] }
      const chat = [...entry.chat]
      const added = []
      const refused = []
      const unresolved = []
      for (const ref of refs) {
        const r = kbResolveRef(ref)
        if (!r.ok) {
          unresolved.push(r.message)
          continue
        }
        const kb = r.kb
        // Same rule the host applies to @-mounted KBs at run start: an empty
        // (or all-failed) KB cannot be searched, so it cannot be attached.
        if (!kbIsIngested(kb.id)) {
          refused.push(kbSanitizeName(kb.name))
          continue
        }
        if (!chat.includes(kb.id)) chat.push(kb.id)
        if (!added.some((x) => x.id === kb.id)) added.push({ id: kb.id, name: kbSanitizeName(kb.name) })
      }
      if (added.length === 0) {
        return {
          ok: false,
          message:
            refused.length > 0
              ? `${KB_NOT_INGESTED_ZH}（${refused.join('、')}；先用 plugin.knowledge.kb action=add-files 导入，再用 action=files 确认 status=done）`
              : unresolved.join('；') || '没有可挂载的知识库',
          ...(unresolved.length > 0 ? { rejected: unresolved } : {}),
          ...(refused.length > 0 ? { refused } : {}),
        }
      }
      // Additive: the @-mounted part is untouched, so a mount can never drop
      // what the composer picked (and vice versa).
      setChatKnowledgeScope(sessionId, chat)
      await annotateMountedKbs(bridge, ctx, sessionId, added)
      const warnings = []
      if (refused.length > 0) warnings.push({ refused, reason: KB_NOT_INGESTED_ZH })
      if (unresolved.length > 0) warnings.push({ unresolved })
      return {
        ok: true,
        added,
        attached: kbMountView(sessionId),
        ...(warnings.length > 0 ? { warnings } : {}),
        note: '已挂载。现在可以用 plugin.knowledge.ask 检索（不传 kbIds 会搜索全部已挂载的知识库）。',
      }
    }

    if (action === 'detach') {
      const entry = kbScope.get(sessionId)
      const chat = entry ? [...entry.chat] : []
      const composer = entry ? entry.composer : []
      if (kbFlag(a, ['all'])) {
        setChatKnowledgeScope(sessionId, [])
        return {
          ok: true,
          attached: kbMountView(sessionId),
          note: '已取消全部由本工具挂载的知识库；用户用 @ 选择的仍然保留。',
        }
      }
      if (refs.length === 0) {
        return { ok: false, message: '需要 kbs（要取消挂载的名称或 id），或用 all=true 取消全部聊天挂载。' }
      }
      const removed = []
      const composerKept = []
      const unknown = []
      for (const ref of refs) {
        const r = kbResolveRef(ref)
        if (!r.ok) {
          unknown.push(r.message)
          continue
        }
        const kb = r.kb
        if (chat.includes(kb.id)) removed.push({ id: kb.id, name: kbSanitizeName(kb.name) })
        else if (composer.includes(kb.id)) composerKept.push(kbSanitizeName(kb.name))
        else unknown.push(`"${kbSanitizeName(kb.name)}" 未挂载到当前会话`)
      }
      if (removed.length === 0 && composerKept.length === 0) {
        return { ok: false, message: unknown.join('；') || '没有可取消挂载的知识库' }
      }
      if (removed.length > 0) {
        const gone = new Set(removed.map((x) => x.id))
        setChatKnowledgeScope(sessionId, chat.filter((id) => !gone.has(id)))
      }
      const notes = []
      if (composerKept.length > 0) {
        notes.push(`${composerKept.join('、')} 来自输入框的 @ 选择，需要用户去掉 @ 才会取消`)
      }
      if (unknown.length > 0) notes.push(unknown.join('；'))
      return {
        ok: true,
        removed,
        attached: kbMountView(sessionId),
        ...(notes.length > 0 ? { note: notes.join('；') } : {}),
      }
    }

    return {
      ok: false,
      message: action
        ? `未知 action "${kbSanitizeName(action)}"，可用：attach | detach | list`
        : '缺少 action，可用：attach | detach | list',
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Host-facing read of the mounted set (invokePluginService('getKnowledgeScope')).
 * Contract: EXACTLY an array of { id, name } — [] when there is no session, the
 * session has nothing mounted, or anything goes wrong. Names are sanitized
 * (kbSanitizeName) because the host renders them into the model-facing prompt,
 * and ids that no longer resolve in the KB index are dropped (a deleted KB must
 * never keep appearing in the prompt) — the stale ids are pruned from the
 * session scope at the same moment. Never throws.
 */
function getKnowledgeScopeSnapshot(sessionId) {
  try {
    if (!sessionId || typeof sessionId !== 'string') return []
    const ids = effectiveKnowledgeScope(sessionId)
    if (ids.length === 0) return []
    const kbs = kbTryList()
    // Store unreadable → do NOT prune on a transient read failure.
    if (!kbs) return []
    const byId = new Map(kbs.map((kb) => [kb.id, kb]))
    const out = []
    for (const id of ids) {
      const kb = byId.get(id)
      if (!kb) continue
      out.push({ id, name: kbSanitizeName(kb.name) || id })
    }
    if (out.length !== ids.length) pruneStaleKnowledgeScope(sessionId, byId)
    return out
  } catch {
    return []
  }
}
function pruneStaleKnowledgeScope(sessionId, byId) {
  const entry = kbScope.get(sessionId)
  if (!entry) return
  const composer = entry.composer.filter((id) => byId.has(id))
  const chat = entry.chat.filter((id) => byId.has(id))
  if (composer.length === 0 && chat.length === 0) kbScope.delete(sessionId)
  else kbScope.set(sessionId, { composer, chat })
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
function userFacingKbError(body, fallback) {
  const code = body && body.code
  const raw = (body && (body.error || body.message)) || ''
  if (code === 'E_KB_TESSERACT_FAILED' || /tesseract|OCR|E_KB_TESSERACT|github\.com\/UB-Mannheim/i.test(String(raw)))
    return '这张图片暂时无法识别'
  if (code === 'E_KB_AUDIO_UNAVAILABLE' || /faster[-_]?whisper|ctranslate2|E_KB_AUDIO/i.test(String(raw)))
    return '这段音频暂时无法识别'
  if (code === 'E_KB_EMBED_CLOUD' || /E_KB_EMBED_CLOUD|云端|embeddings/i.test(String(raw)))
    return '云端入库失败，请检查接口地址和密钥'
  return raw || code || fallback
}
async function kbEnsureAudioDeps(kbId, fileId, name) {
  if (audioDepsReady) return { ok: true }
  if (audioDepsInFlight) return audioDepsInFlight
  audioDepsInFlight = (async () => {
    const probe = await kbRunFile(kbVenvPythonPath(), ['-c', 'import faster_whisper'])
    if (probe.code === 0) {
      audioDepsReady = true
      return { ok: true }
    }
    kbUpdateFile(kbId, fileId, { status: 'pending', preparingAudio: true })
    push({ kbId, fileId, name, phase: 'preparing-audio' })
    let pipLogFd = null
    try {
      const logDir = join(sidecarDataRoot, 'logs')
      mkdirSync(logDir, { recursive: true })
      pipLogFd = openSync(join(logDir, 'kb-pip.log'), 'a')
      // Bundled-first: the same wheel set the core deps install from. The audio
      // stack used to be a mandatory PyPI install, so the first audio file needed
      // the network even on a fresh offline install (macOS fresh-install audit,
      // 2026-09-24: faster-whisper/ctranslate2/av were missing from the wheels).
      // Network remains the fallback for a platform whose wheel set is incomplete.
      const venvPython = kbVenvPythonPath()
      let wheelDir = join(sidecarDataRoot, 'knowledge', 'runtime', 'wheels')
      if (!existsSync(wheelDir)) {
        try {
          wheelDir = await kbVerifyPinnedWheels(venvPython)
        } catch {
          wheelDir = null
        }
      }
      kbLog('audio deps: ' + (wheelDir ? 'bundled wheels ' + wheelDir : 'network only'))
      const runPip = (extra) =>
        new Promise((resolve) => {
          const child = spawn(
            venvPython,
            ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '-r', join(kbServiceDir(), 'requirements-audio.txt'), ...extra],
            { stdio: ['ignore', pipLogFd, pipLogFd], windowsHide: true },
          )
          child.once('exit', (c) => resolve(c ?? 0))
          child.once('error', () => resolve(1))
        })
      let pipCode = wheelDir ? await runPip(['--no-index', '--find-links', wheelDir]) : 1
      if (pipCode !== 0) {
        pipCode = await runPip([
          '--extra-index-url',
          EXTRA_INDEX_URL,
          ...(wheelDir ? ['--find-links', wheelDir] : []),
        ])
      }
      if (pipCode !== 0) return { ok: false, error: '这段音频暂时无法识别' }
      kbSidecarStop()
      const ensure = await kbSidecarEnsureReady()
      if (!ensure.ok) return { ok: false, error: '这段音频暂时无法识别', fatiaoCode: ensure.fatiaoCode }
      audioDepsReady = true
      return { ok: true }
    } catch (e) {
      return { ok: false, error: '这段音频暂时无法识别' }
    } finally {
      if (pipLogFd !== null) { try { closeSync(pipLogFd) } catch {} }
      kbUpdateFile(kbId, fileId, { preparingAudio: false })
    }
  })().finally(() => { audioDepsInFlight = null })
  return audioDepsInFlight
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
              errorCode: data.code || 'E_KB_INGEST_FAILED',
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
          } else if (res.ok && (data.status === 'running' || data.status === 'queued')) {
            if (typeof data.done_chunks === 'number' && typeof data.chunks === 'number' && data.chunks > 0) {
              kbUpdateFile(t.kbId, t.fileId, { embeddingDone: data.done_chunks, embeddingTotal: data.chunks })
              push({ kbId: t.kbId, fileId: t.fileId, name: t.name, phase: 'embedding', current: data.done_chunks, total: data.chunks })
            }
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
    const msg = userFacingKbError({ code: ensure.fatiaoCode, error: ensure.message }, '知识库服务启动失败')
    kbUpdateFile(kbId, fileId, { status: 'error', error: msg, errorCode: ensure.fatiaoCode || 'E_KB_BOOTSTRAP_FAILED' })
    push({ kbId, fileId, name, phase: 'error', error: msg, code: ensure.fatiaoCode })
    return { fileId, error: msg }
  }
  if (AUDIO_EXT.has(ext)) {
    const audio = await kbEnsureAudioDeps(kbId, fileId, name)
    if (!audio.ok) {
      const msg = audio.error || '这段音频暂时无法识别'
      kbUpdateFile(kbId, fileId, { status: 'error', error: msg, preparingAudio: false, errorCode: 'E_KB_AUDIO_UNAVAILABLE' })
      push({ kbId, fileId, name, phase: 'error', error: msg, code: 'E_KB_AUDIO_UNAVAILABLE' })
      return { fileId, error: msg }
    }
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
  kbUpdateFile(kbId, fileId, { status: 'error', error, errorCode: body.code || 'E_KB_INGEST_FAILED' })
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
  const P = 'knowledge' // channel namespace (slug prefix enforced by hostBridge)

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
  // RUN END (host agentIpc finally) clears the composer part only: the @ pick is
  // per-send, but chat mounts must survive the run that created them.
  bridge.registerService('clearComposerScope', (args) => {
    clearComposerKnowledgeScope(args.sessionId)
  })
  // The host reads this before every run to render {{kbs}} (composer @ picks AND
  // chat mounts). Contract: [{id,name}] / [] — never throws.
  bridge.registerService('getKnowledgeScope', (args) => getKnowledgeScopeSnapshot(args && args.sessionId))
  bridge.registerRetrieval((sessionId, args) => runPluginRetrieval(sessionId, args))

  // ── Chat-driven tools (host seat: this instance owns index + sidecar + kbScope) ──
  bridge.registerTool('kb', (args, ctx) => executeKbTool(args, ctx))
  bridge.registerTool('mount', (args, ctx) => executeMountTool(bridge, args, ctx))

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
