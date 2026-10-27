// knowledge/backend.js — KB execution layer, pure Node.
//
// The retired sidecar (an out-of-process FastAPI app) is replaced by the pack-local
// `kb-node` runtime (see docs/plans/kb-node-embedding.md), which now runs in an
// off-thread child process.
// This file keeps the SAME external surface the host and the model depend on:
//   - 9 `knowledge:*` IPC channels (registered via bridge.registerIpcChannel);
//   - the retrieval seat (`bridge.registerRetrieval`) for plugin.knowledge.ask;
//   - the host-seat native tool `kb` (bridge.registerTool('kb', …));
//   - the store / runtime service names;
//   - the `knowledge:progress` payload shape;
//   - the `register(bridge)` / `dispose()` exports.
//
// The knowledge store + embedder + parser live under kb-node/. Since 2026-10-04
// the runtime runs in a dedicated child process (kb-node/worker/**): ONNX Run,
// parseFile and splitText are CPU-bound and must never block the host's main
// thread. This module talks to that child through the same-shaped client returned
// by kb-node/worker/client.mjs; a factory seam lets the tests inject an in-memory
// runtime (no child, no model).
//
// Hard boundary: no host imports; only `node:*` + pack-relative paths + the
// kb-node worker entry. The child is spawned by kb-node/worker/client.mjs (never
// here); native code (onnxruntime-node / tokenizers) is only reachable through
// kb-node/vendor.cjs inside that child.

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, dirname, resolve, basename, extname, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

// Pack root — backend.js always lives at <pack>/backend.js.
const here = dirname(fileURLToPath(import.meta.url))

// ── config parser (kept from the sidecar era; drives the in-process embedder) ─

/** Never throws: invalid values fall back to defaults; concurrency null = automatic. */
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
  const concurrency =
    Number.isFinite(r.embedConcurrency) && Number.isInteger(r.embedConcurrency) && r.embedConcurrency >= 1 && r.embedConcurrency <= 16
      ? r.embedConcurrency
      : null
  return { mode, baseUrl, apiKey, model, concurrency }
}

function kbReadEmbedConfig() {
  const fp = join(here, 'config.json')
  if (!existsSync(fp)) return parseEmbedConfig({})
  try {
    return parseEmbedConfig(JSON.parse(readFileSync(fp, 'utf-8')))
  } catch {
    return parseEmbedConfig({})
  }
}

function kbLog(msg) {
  try {
    console.log('[knowledge] ' + msg)
  } catch {
    /* logging must never break the pack */
  }
}

// ── inlined error codes (subset of @fatiao/shared FatiaoErrorCode) ───────────
const E = {
  KB_SIDECAR_UNREACHABLE: 'E_KB_SIDECAR_UNREACHABLE',
  KB_BOOTSTRAP_FAILED: 'E_KB_BOOTSTRAP_FAILED',
  KB_PARSE_FAILED: 'E_KB_PARSE_FAILED',
  KB_UNSUPPORTED_FORMAT: 'E_KB_UNSUPPORTED_FORMAT',
  KB_NOT_FOUND: 'E_KB_NOT_FOUND',
  KB_DUPLICATE_NAME: 'E_KB_DUPLICATE_NAME',
  KB_NEEDS_REIMPORT: 'E_KB_NEEDS_REIMPORT',
  PLUGIN_DISABLED: 'E_PLUGIN_DISABLED',
  KB_WORKER_CRASHED: 'E_KB_WORKER_CRASHED',
  KB_EMBED_SELFTEST: 'E_KB_EMBED_SELFTEST',
  KB_INGEST_FAILED: 'E_KB_INGEST_FAILED',
  KB_AUDIO_UNSUPPORTED: 'E_KB_AUDIO_UNSUPPORTED',
}
const PLUGIN_DISABLED_ZH = '该能力所属出厂插件已关闭。'

// ── Pack copy: user-visible errors follow the UI locale ─────────────────────
//
// The pack UI prints `res.message` verbatim (ui/client.js handles create/rename
// failures), so a Chinese-only literal answers an English UI in Chinese. The
// backend half runs in Electron main, where no locale is injected into service
// args, so the pack resolves the UI locale the way the host (and the file/web
// packs) do: `<dataRoot>/ui-locale` first, then FATIAO_UI_LOCALE, then zh.
// locales.json ships 9 tables, so unlike file/web this lookup keeps every one.

const PACK_LOCALES = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
let _copyTable = null
function packCopyTable() {
  if (_copyTable) return _copyTable
  try {
    _copyTable = JSON.parse(readFileSync(new URL('./locales.json', import.meta.url), 'utf-8'))
  } catch {
    // An unreadable catalogue must not take the pack down: every lookup then
    // falls through to the key, and zh is tried first.
    _copyTable = {}
  }
  return _copyTable
}

/** Map any locale tag onto one of the 9 shipped tables (null when unknown). */
export function normalizePackLocale(locale) {
  const s = String(locale ?? "").trim().toLowerCase().replace(/_/g, '-')
  if (!s) return null
  if (s === 'zh-hant' || s === 'zh-tw' || s === 'zh-hk' || s === 'zh-mo') return 'zh-hant'
  if (s.startsWith('zh')) return 'zh'
  const base = s.split('-')[0]
  return PACK_LOCALES.includes(base) ? base : null
}

/** The UI locale in force, resolved the way the host resolves it. */
export function resolvePackLocale() {
  const root = String(_dataRoot || process.env.FATIAO_DATA_ROOT || "").trim()
  if (root) {
    try {
      const fromFile = readFileSync(join(root, 'ui-locale'), 'utf-8').trim()
      if (fromFile) return normalizePackLocale(fromFile) ?? 'zh'
    } catch {
      /* file missing / unreadable → env → default */
    }
  }
  return normalizePackLocale(process.env.FATIAO_UI_LOCALE) ?? 'zh'
}

/** One catalogue entry with `{name}` placeholders; zh is the fallback table. */
export function packCopyText(key, params, locale) {
  const lang = normalizePackLocale(locale) ?? resolvePackLocale()
  const table = packCopyTable()
  let s = table[lang]?.[key] ?? table.zh?.[key] ?? key
  if (params) {
    for (const name of Object.keys(params)) s = s.split('{' + name + '}').join(String(params[name]))
  }
  return s
}

// ── worker-crash error code (L3 observability) ─────────────────────────────
// The kb-node worker runs in a child process; when it dies from a signal
// (e.g. macOS Electron ONNX BFCArena SIGTRAP) the client rejects with
// code WORKER_EXIT and a message shaped「知识库子进程已退出 (code=…, signal=SIG…)」
// (see kb-node/worker/client.mjs _onExit). Before this helper that failure was
// surfaced as a generic E_KB_INGEST_FAILED /「嵌入模型未就绪」, so the user could
// not tell a crash apart from a not-yet-loaded model.
//
// Rule (pure):
//   - s.errorCode === 'E_KB_WORKER_EXIT', OR the string `s.error` matches
//     /子进程已退出/ or /signal=SIG[A-Z]+/  => 'E_KB_WORKER_CRASHED' (new code).
//   - otherwise => s.errorCode ?? null (transparent passthrough, e.g.
//     E_KB_EMBED_SELFTEST / E_KB_EMBED_CLOUD keep their own code).
// The worker crash stays RETRYABLE: E_KB_WORKER_CRASHED is deliberately NOT in
// KB_PERMANENT_FAILURE_CODES, so the D6 poll still self-heals.
function kbErrorCodeFor(s) {
  const code = s && s.errorCode
  const raw = s && typeof s.error === 'string' ? s.error : ''
  if (code === 'E_KB_WORKER_EXIT' || /子进程已退出/.test(raw) || /signal=SIG[A-Z]+/.test(raw)) {
    return E.KB_WORKER_CRASHED
  }
  return code ?? null
}

function kbErr(message, code) {
  const e = new Error(message)
  e.fatiaoCode = code
  e.code = code
  return e
}
function asKbErrorish(err) {
  if (err && typeof err === 'object' && typeof err.code === 'string') return err
  const message = err instanceof Error ? err.message : String(err)
  return { message: message || '入库失败', code: E.KB_PARSE_FAILED }
}

// ── KB names render verbatim into the model-facing prompt: collapse whitespace
//    and cap the length so a name cannot smuggle prompt instructions. ────────
export function kbSanitizeName(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

// ── data root + runtime factory ─────────────────────────────────────────────
let _dataRoot = ''
/** @type {Map<string, {runtime: any, promise?: Promise<any>}>} */
const _runtimes = new Map()

/** Default production runtime: the kb-node runtime, in a child process. */
function defaultRuntimeFactory(root) {
  const embedCfg = kbReadEmbedConfig()
  // The retired sidecar received the concurrency through this env var; the
  // child reads it from the env client.mjs builds (createEmbedder also reads the
  // same env name as a fallback). pluginPacks.selfcheck.mjs locks this mapping.
  const runtimeEnv = { FATIAO_KB_EMBED_CONCURRENCY: String(embedCfg.concurrency) }
  kbLog('runtime init root=' + root + ' concurrency=' + runtimeEnv.FATIAO_KB_EMBED_CONCURRENCY)
  return import('./kb-node/worker/client.mjs').then((mod) =>
    mod.openRemoteKnowledge({ packDir: here, dataRoot: root, config: embedCfg, onProgress: push, onLog: kbLog }),
  )
}

let _factory = defaultRuntimeFactory

/** Test seam: swap the runtime factory (pass null to restore). */
export function __setKnowledgeFactoryForTest(fn) {
  _factory = fn || defaultRuntimeFactory
  _runtimes.clear()
}

function activateRuntime(root) {
  const key = root || _dataRoot
  if (!key) return null
  let entry = _runtimes.get(key)
  if (!entry) {
    let out
    try {
      out = _factory(key)
    } catch (err) {
      out = Promise.reject(err)
    }
    entry = { runtime: null }
    if (out && typeof out.then === 'function') {
      entry.promise = out
      out
        .then((rt) => {
          entry.runtime = rt
        })
        .catch((err) => {
          kbLog('runtime init failed: ' + (err && err.message ? err.message : err))
          _runtimes.delete(key)
        })
    } else {
      entry.runtime = out
    }
    _runtimes.set(key, entry)
  }
  return entry.runtime || entry.promise
}

/** The already-created runtime for the active data root, or null. */
function runtime() {
  const entry = _dataRoot ? _runtimes.get(_dataRoot) : null
  return entry ? entry.runtime : null
}

async function ensureRuntime() {
  if (!_dataRoot) return null
  let entry = _runtimes.get(_dataRoot)
  if (!entry) {
    activateRuntime(_dataRoot)
    entry = _runtimes.get(_dataRoot)
  }
  if (!entry) return null
  if (entry.runtime) return entry.runtime
  if (entry.promise) {
    try {
      return await entry.promise
    } catch {
      return null
    }
  }
  return null
}

async function kbEnsureRuntime() {
  const rt = await ensureRuntime()
  if (!rt) throw new Error('Knowledge base dataRoot not initialized')
  return rt
}

function disposeRuntimes() {
  for (const entry of _runtimes.values()) {
    const finish = (rt) => {
      try {
        rt && rt.dispose && rt.dispose()
      } catch {
        /* best effort */
      }
    }
    if (entry.runtime) finish(entry.runtime)
    else if (entry.promise) entry.promise.then(finish).catch(() => {})
  }
  _runtimes.clear()
}

// ── store operations (delegate to the kb-node runtime) ─────────────────────
// Every helper is async: the runtime lives in a child process, so its methods
// return Promises. Awaiting a plain value (the in-memory test factory) is a no-op,
// so both the child client and the test double go through the same code path.
async function kbList() {
  return (await kbEnsureRuntime()).list()
}
async function kbCreate(name) {
  const trimmed = kbSanitizeName(name)
  if (!trimmed) throw new Error('知识库名称不能为空')
  const rt = await kbEnsureRuntime()
  if ((await rt.list()).some((kb) => kb.name === trimmed))
    throw kbErr(packCopyText('kb.duplicateName'), E.KB_DUPLICATE_NAME)
  return rt.create(trimmed)
}
async function kbRename(id, name) {
  const trimmed = kbSanitizeName(name)
  if (!trimmed) throw new Error('知识库名称不能为空')
  const rt = await kbEnsureRuntime()
  const kb = await rt.get(id)
  if (!kb) throw kbErr('知识库不存在', E.KB_NOT_FOUND)
  if ((await rt.list()).some((k) => k.id !== id && k.name === trimmed))
    throw kbErr(packCopyText('kb.duplicateName'), E.KB_DUPLICATE_NAME)
  return rt.rename(id, trimmed)
}
async function kbRemove(id) {
  const rt = await kbEnsureRuntime()
  await rt.cancelKb(id)
  return rt.remove(id)
}
async function kbRemoveFile(kbId, fileId) {
  const rt = await kbEnsureRuntime()
  return !!await rt.removeFile(kbId, fileId)
}
async function kbIsIngested(kbId) {
  return (await kbEnsureRuntime()).isIngested(kbId)
}
async function kbAddFile(kbId, meta) {
  return (await kbEnsureRuntime()).addFile(kbId, meta)
}
async function kbUpdateFile(kbId, fileId, patch) {
  return (await kbEnsureRuntime()).updateFile(kbId, fileId, patch)
}
async function kbGetNames(ids) {
  return (await kbEnsureRuntime()).nameMap(ids)
}
function kbClearKnowledgeData(dataRoot) {
  rmSync(join(dataRoot, 'knowledge'), { recursive: true, force: true })
  rmSync(join(dataRoot, 'chroma'), { recursive: true, force: true })
}
function kbSetDataRoot(root) {
  if (root) _dataRoot = root
}
function kbActivate(root) {
  if (root) _dataRoot = root
  activateRuntime(_dataRoot)
}

// ── readiness gate (test-overridable) ──────────────────────────────────────
let _ensureOverride = null
/** Test seam: force the readiness gate to a stub (pass null to restore). */
export function __setSidecarEnsureForTest(fn) {
  _ensureOverride = fn
}
async function kbEnsureReady() {
  if (_ensureOverride) {
    try {
      return await _ensureOverride()
    } catch (err) {
      return { ok: false, message: (err && err.message) || '知识库服务不可用', fatiaoCode: E.KB_BOOTSTRAP_FAILED }
    }
  }
  const rt = await ensureRuntime()
  if (!rt) return { ok: false, message: '知识库服务不可用', fatiaoCode: E.KB_SIDECAR_UNREACHABLE }
  const res = await rt.ensureReady()
  if (res && res.ok) return { ok: true }
  return { ok: false, message: (res && res.message) || '嵌入模型未就绪', fatiaoCode: (res && res.fatiaoCode) || 'E_KB_EMBED_NOT_READY' }
}

// ── D6 status self-heal ────────────────────────────────────────────────────
// The panel polls knowledge:status every 2s while non-ready (there is no separate
// retry channel), so the poll itself must be the retry: a failed runtime is torn
// down and rebuilt once per cooldown. Fire-and-forget — the poll below answers with
// the state it already has and never waits for the rebuild.
const KB_STATUS_RETRY_COOLDOWN_MS = 30_000
/** Upper bound on how long `knowledge:status` waits for the child's answer.
 *  The panel polls every 2s; a longer wait would stack IPC handlers behind a
 *  single-threaded child that is busy loading the model or ingesting. */
const KB_STATUS_ANSWER_BUDGET_MS = 800
// A deterministic config failure cannot succeed until the user edits the config, so
// retrying it just burns a child process per poll. Retry everything else (native
// runtime missing, a transient model-load failure, a dead child).
const KB_PERMANENT_FAILURE_CODES = new Set(['E_KB_EMBED_CLOUD', 'E_KB_AUDIO_UNSUPPORTED'])
let _kbRetryLastAt = 0
let _kbRetryInFlight = false

/** Test seam: clear the D6 cooldown + in-flight guards. */
export function __resetKbStatusRetryForTest() {
  _kbRetryLastAt = 0
  _kbRetryInFlight = false
}

/** Test seam: snapshot the D6 retry guards. */
export function __kbStatusRetrySnapshot() {
  return { inFlight: _kbRetryInFlight, lastAt: _kbRetryLastAt }
}

/**
 * Dispose + recreate the runtime for the active data root, then retry readiness.
 * Never blocks a caller: the whole body runs as a detached promise. Guarded by a
 * 30s cooldown and a single in-flight flag so overlapping polls cause one rebuild.
 */
function kickReadinessRetry(root, errorCode) {
  if (!root) return
  if (_kbRetryInFlight) return
  if (errorCode && KB_PERMANENT_FAILURE_CODES.has(errorCode)) return
  const now = Date.now()
  if (now - _kbRetryLastAt < KB_STATUS_RETRY_COOLDOWN_MS) return
  _kbRetryLastAt = now
  _kbRetryInFlight = true
  void (async () => {
    try {
      const entry = _runtimes.get(root)
      if (entry) {
        _runtimes.delete(root)
        if (entry.runtime) {
          try { await entry.runtime.dispose?.() } catch { /* best effort */ }
        } else if (entry.promise) {
          entry.promise
            .then((rt) => { try { rt.dispose?.() } catch { /* best effort */ } })
            .catch(() => { /* init already failed; nothing to dispose */ })
        }
      }
      const rt = await ensureRuntime()
      if (rt && typeof rt.ensureReady === 'function') await rt.ensureReady()
    } catch (err) {
      kbLog('kb status retry failed: ' + (err && err.message ? err.message : err))
    } finally {
      _kbRetryInFlight = false
    }
  })()
}

// ── capability gate (port of capabilityRegistry.knowledgeWanted) ────────────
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

// ── retrieval (plugin.knowledge.ask) — stateless: the only gate is existence ─

function parseSearchArgs(args) {
  if (!args || typeof args !== 'object') return null
  const query = args.query
  const limit = args.limit
  if (typeof query !== 'string' || query.length < 1) return null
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

function kbNameList(kbs) {
  return kbs.map((kb) => kbSanitizeName(kb.name) || kb.id).join('、')
}

/** Each requested KB must EXIST; omitted/empty ⇒ every KB. id or exact name. */
function resolveAskKbIds(requested, kbs) {
  const asked = Array.isArray(requested) ? requested : []
  if (asked.length === 0) return { ok: true, kbIds: kbs.map((kb) => kb.id) }
  const ids = []
  for (const ref of asked) {
    const kb = kbs.find((k) => k.id === ref) || kbs.find((k) => k.name === ref)
    if (!kb) {
      return {
        ok: false,
        message: `知识库不存在：${kbSanitizeName(ref)}（可用的有：${kbNameList(kbs)}）`,
        fatiaoCode: E.KB_NOT_FOUND,
      }
    }
    if (!ids.includes(kb.id)) ids.push(kb.id)
  }
  return { ok: true, kbIds: ids }
}

/** Test seam for askScope.selfcheck.mjs (pure functions, no runtime boot). */
export const __askScope = { parseSearchArgs, resolveAskKbIds }

async function searchKnowledge(_sessionId, args) {
  if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) {
    return { ok: false, message: PLUGIN_DISABLED_ZH, fatiaoCode: E.PLUGIN_DISABLED }
  }
  const kbs = await kbTryList()
  if (!kbs) {
    return { ok: false, message: '知识库索引不可用（数据目录未初始化）', fatiaoCode: E.KB_NOT_FOUND }
  }
  if (kbs.length === 0) {
    // Agent-facing (the model echoes it back), and packs get no locale plumbing, so
    // both languages ship in one string (MAC-B-knowledge-02).
    return { ok: false, message: 'No knowledge bases yet. 还没有任何知识库', fatiaoCode: E.KB_NOT_FOUND }
  }
  const resolved = resolveAskKbIds(args.kbIds, kbs)
  if (!resolved.ok) return resolved
  const ensure = await kbEnsureReady()
  if (!ensure.ok) {
    return { ok: false, message: ensure.message ?? '知识库服务不可用', fatiaoCode: ensure.fatiaoCode }
  }
  const rt = runtime()
  if (!rt) return { ok: false, message: '知识库服务不可用', fatiaoCode: E.KB_SIDECAR_UNREACHABLE }
  const res = await rt.ask({ query: args.query, kbIds: resolved.kbIds, limit: args.limit ?? 5 })
  if (!res || !res.ok) {
    return { ok: false, message: (res && res.message) || '知识库检索失败', fatiaoCode: (res && res.code) || E.KB_NOT_FOUND }
  }
  return { ok: true, value: { items: res.items } }
}

async function runPluginRetrieval(sessionId, args) {
  const parsed = parseSearchArgs(args)
  if (!parsed) {
    return {
      ok: false,
      message: 'retrieval 参数无效：需要 query，kbIds 必须是字符串数组（可省略，省略即搜索全部知识库）',
    }
  }
  return searchKnowledge(sessionId, parsed)
}

// ── chat-driven KB management — plugin.knowledge.kb (host seat) ─────────────
const KB_MAX_BATCH = 200
const KB_IMPORT_BUDGET_MS = 3000
const ALLOW_EXT = [
  'txt', 'md', 'pdf', 'docx', 'pptx', 'xlsx', 'xlsm', 'csv', 'html', 'htm',
  'json', 'yaml', 'yml', 'epub', 'rtf', 'msg', 'ipynb', 'png', 'jpg', 'jpeg',
  'bmp', 'tiff', 'webp', 'mp3', 'wav', 'm4a', 'flac', 'ogg',
]
const MAX_FILE_BYTES = 5 * 1024 * 1024

async function kbTryList() {
  try {
    return await kbList()
  } catch {
    return null
  }
}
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
function kbSplitRefs(raw) {
  const text = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '')
  return [...new Set(text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean))]
}
async function kbNameHint() {
  const kbs = (await kbTryList()) ?? []
  // Bilingual in one string for the same reason as the duplicate-name message below.
  if (kbs.length === 0)
    return 'No knowledge bases yet (create one with plugin.knowledge.kb action=create name=…). 还没有任何知识库（用 plugin.knowledge.kb action=create name=… 创建）'
  return '可用：' + kbNameList(kbs)
}
async function kbResolveRef(ref) {
  const raw = String(ref ?? '').trim()
  if (!raw) return { ok: false, message: '缺少知识库名称或 id。' + (await kbNameHint()) }
  const kbs = await kbTryList()
  if (!kbs) return { ok: false, message: '知识库索引不可用（数据目录未初始化）' }
  if (kbs.length === 0) return { ok: false, message: await kbNameHint() }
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
      message: `"${quoted}" 匹配到多个知识库（${hits.map((kb) => kb.name).join('、')}），请用完整的名称或 id。${await kbNameHint()}`,
    }
  }
  return { ok: false, message: `未找到知识库 "${quoted}"。${await kbNameHint()}` }
}
async function kbRequireTarget(args) {
  const ref = kbFirstString(args, ['kb', 'kb-id', 'kbId'])
  if (!ref) return { ok: false, message: '需要 kb（知识库名称或 id；先用 action=list 查看）' }
  return kbResolveRef(ref)
}
function kbFileView(f) {
  const out = { id: f.id, name: f.name, status: f.status }
  if (typeof f.ext === 'string') out.ext = f.ext
  if (typeof f.size === 'number') out.size = f.size
  if (typeof f.chunks === 'number') out.chunks = f.chunks
  if (f.error) out.error = f.error
  if (f.errorCode) out.errorCode = f.errorCode
  return out
}
async function kbView(kb, includeFiles) {
  const files = Array.isArray(kb.files) ? kb.files : []
  const view = {
    id: kb.id,
    name: kb.name,
    files: files.length,
    doneFiles: files.filter((f) => f.status === 'done').length,
    ingested: await kbIsIngested(kb.id),
  }
  if (kb.needsReimport) {
    view.needsReimport = true
    if (kb.needsReimportReason) view.needsReimportReason = kb.needsReimportReason
  }
  if (includeFiles) view.fileList = files.map(kbFileView)
  return view
}
async function kbFileIds(kbId) {
  const kb = ((await kbTryList()) ?? []).find((k) => k.id === kbId)
  return kb ? (kb.files || []).map((f) => f.id) : []
}
async function kbNewFileId(kbId, before) {
  const kb = ((await kbTryList()) ?? []).find((k) => k.id === kbId)
  if (!kb) return null
  const added = (kb.files || []).filter((f) => !before.has(f.id))
  return added.length > 0 ? added[added.length - 1].id : null
}

async function kbActionList(args) {
  const includeFiles = kbFlag(args, ['include-files', 'includeFiles'])
  const refs = kbSplitRefs(kbFirstString(args, ['kb', 'kb-id', 'kbId']))
  let kbs = await kbTryList()
  if (!kbs) return { ok: false, message: '知识库索引不可用（数据目录未初始化）' }
  if (refs.length > 0) {
    const picked = []
    for (const ref of refs) {
      const r = await kbResolveRef(ref)
      if (!r.ok) return r
      picked.push(r.kb)
    }
    kbs = picked
  }
  if (kbs.length === 0) return { ok: true, kbs: [], note: await kbNameHint() }
  const views = []
  for (const kb of kbs) views.push(await kbView(kb, includeFiles))
  return { ok: true, kbs: views }
}

async function kbActionCreate(args) {
  const name = kbSanitizeName(kbFirstString(args, ['name', 'kb']))
  if (!name) return { ok: false, message: '需要 name（新知识库的名称）' }
  const existing = ((await kbTryList()) ?? []).find((kb) => kb.name === name)
  if (existing)
    return {
      ok: false,
      // Agent-facing, model-echoed, and the pack has no locale plumbing — both
      // languages in one string (MAC-B-knowledge-02: an en-US UI got 「知识库
      // "QA KB" 已存在（id …）」).
      message: `A knowledge base named "${name}" already exists (id ${existing.id}). 知识库 "${name}" 已存在（id ${existing.id}）`,
    }
  const kb = await kbCreate(name)
  return {
    ok: true,
    kb: { id: kb.id, name: kb.name },
    note: '已创建（空的）。用 action=add-files paths=<每行一个文件路径> 导入文件；入库完成后即可用 plugin.knowledge.ask 检索（kbIds 传它，不传则搜索全部知识库）。',
  }
}

async function kbActionRename(args) {
  const target = await kbRequireTarget(args)
  if (!target.ok) return target
  const name = kbSanitizeName(kbFirstString(args, ['name']))
  if (!name) return { ok: false, message: '需要 name（新名称）' }
  const clash = ((await kbTryList()) ?? []).find((kb) => kb.id !== target.kb.id && kb.name === name)
  if (clash)
    return {
      ok: false,
      message: `A knowledge base named "${name}" already exists (id ${clash.id}). 已存在同名知识库 "${name}"（id ${clash.id}）`,
    }
  const renamed = await kbRename(target.kb.id, name)
  return { ok: true, kb: { id: renamed.id, name: renamed.name }, renamedFrom: target.kb.name }
}

async function kbActionDelete(args) {
  const target = await kbRequireTarget(args)
  if (!target.ok) return target
  const kbId = target.kb.id
  const name = target.kb.name
  dropPicks((p) => p.kbId === kbId)
  const removed = await kbRemove(kbId)
  if (!removed) return { ok: false, message: `知识库 "${name}" 已不存在` }
  return { ok: true, removed: true, kb: { id: kbId, name } }
}

async function kbActionRemoveFile(args) {
  const target = await kbRequireTarget(args)
  if (!target.ok) return target
  const kb = target.kb
  const fileId = kbFirstString(args, ['file-id', 'fileId'])
  if (!fileId) return { ok: false, message: '需要 file-id（用 action=files 查看每个文件的 id）' }
  const file = (kb.files || []).find((f) => f.id === fileId)
  if (!file) return { ok: false, message: `知识库 "${kb.name}" 中没有文件 ${fileId}（用 action=files 查看）` }
  const removed = await kbRemoveFile(kb.id, fileId)
  return { ok: true, removed, kb: { id: kb.id, name: kb.name }, file: { id: fileId, name: file.name } }
}

async function kbActionFiles(args) {
  const target = await kbRequireTarget(args)
  if (!target.ok) return target
  const kb = target.kb
  const files = Array.isArray(kb.files) ? kb.files : []
  const out = { ok: true, kb: { id: kb.id, name: kb.name }, ingested: await kbIsIngested(kb.id), files: files.map(kbFileView) }
  if (kb.needsReimport) {
    out.needsReimport = true
    if (kb.needsReimportReason) out.needsReimportReason = kb.needsReimportReason
  }
  return out
}

async function kbActionAddFiles(args, ctx) {
  const target = await kbRequireTarget(args)
  if (!target.ok) return target
  const kb = target.kb
  const refs = kbSplitRefs(kbFirstString(args, ['paths', 'path', 'files']))
  if (refs.length === 0) return { ok: false, message: '需要 paths（每行或逗号分隔一个文件路径）' }
  if (refs.length > KB_MAX_BATCH) {
    return { ok: false, message: `一次最多导入 ${KB_MAX_BATCH} 个文件（收到 ${refs.length} 个），请分批导入` }
  }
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
      warnings.push({ path: ref, reason: `文件不存在或无法读取（按 ${absPath} 找）` })
      continue
    }
    if (!info.isFile()) {
      warnings.push({ path: ref, reason: '不是一个文件' })
      continue
    }
    if (info.size > MAX_FILE_BYTES) {
      warnings.push({ path: ref, reason: `超过 5MB 上限（${(info.size / 1024 / 1024).toFixed(1)}MB）` })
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
    const before = new Set(await kbFileIds(kb.id))
    let promise
    try {
      promise = ingestPickedFile(kb.id, { absPath: item.absPath, name: item.name, ext: item.ext, size: item.size })
    } catch (err) {
      entries.push({ path: item.path, name: item.name, fileId: null, status: 'error', error: err instanceof Error ? err.message : String(err) })
      continue
    }
    const entry = { path: item.path, name: item.name, fileId: await kbNewFileId(kb.id, before), status: 'pending' }
    entries.push(entry)
    inflight.push(
      Promise.resolve(promise)
        .then((r) => {
          if (r && r.fileId) entry.fileId = r.fileId
          if (r && r.error) {
            entry.status = 'error'
            entry.error = r.error
          } else if (r && (r.status === 'pending' || r.jobId === null)) {
            // D4: ingest continues in the child; the row stays pending.
            entry.status = 'pending'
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

  await Promise.race([
    Promise.allSettled(inflight),
    new Promise((resolveDone) => {
      const t = setTimeout(resolveDone, KB_IMPORT_BUDGET_MS)
      if (typeof t.unref === 'function') t.unref()
    }),
  ])

  const pending = entries.filter((e) => e.status === 'pending')
  const failed = entries.filter((e) => e.status === 'error')
  const note = []
  if (failed.length > 0) note.push(failed.map((e) => `${e.name}（${e.error || '入库失败'}）`).join('；'))
  if (pending.length > 0) note.push(`${pending.length} 个文件仍在后台入库，用 action=files 查看进度`)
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
      case 'list': return await kbActionList(a)
      case 'create': return await kbActionCreate(a)
      case 'rename': return await kbActionRename(a)
      case 'delete': return await kbActionDelete(a)
      case 'add-files': return await kbActionAddFiles(a, ctx)
      case 'remove-file': return await kbActionRemoveFile(a)
      case 'files': return await kbActionFiles(a)
      default:
        return {
          ok: false,
          message: action ? `未知 action "${kbSanitizeName(action)}"，可用：${KB_ACTIONS}` : `缺少 action，可用：${KB_ACTIONS}`,
        }
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

// ── progress push (knowledge:progress to every renderer) ───────────────────
function push(payload) {
  void (async () => {
    try {
      const mod = await electronMod()
      const wins = mod.BrowserWindow.getAllWindows()
      for (const w of wins) {
        try {
          w.webContents.send('knowledge:progress', payload)
        } catch {
          /* window gone */
        }
      }
    } catch {
      /* not in Electron (tests) — no-op */
    }
  })()
}
let _electronMod = null
async function electronMod() {
  if (!_electronMod) {
    if (!hostRequire) throw new Error('host require not available')
    _electronMod = await hostRequire('electron')
  }
  return _electronMod
}

// ── ingest / delete ────────────────────────────────────────────────────────
function userFacingKbError(body, fallback) {
  const code = body && body.code
  const raw = (body && (body.error || body.message)) || ''
  if (code === E.KB_WORKER_CRASHED) return '知识库嵌入运行时在本机崩溃，请重试；仍失败请更新应用或在设置中反馈'
  if (code === E.KB_EMBED_SELFTEST) return '嵌入模型自检未通过，请重试；仍失败请更新应用或在设置中反馈'
  if (code === 'E_KB_TESSERACT_FAILED') return '这张图片暂时无法识别'
  if (code === 'E_KB_OCR_EMPTY') return '图片中没有识别到文字'
  if (code === 'E_KB_PDF_NO_TEXT') return '这份 PDF 是扫描件（没有文字层），当前版本还无法识别其中的文字；请上传可复制的 PDF 或图片'
  if (code === 'E_KB_AUDIO_UNAVAILABLE') return '这段音频暂时无法识别'
  if (code === E.KB_AUDIO_UNSUPPORTED) return '暂不支持该音频编码（AAC/M4A），请转成 WAV/MP3 后再导入。'
  if (code === 'E_KB_EMBED_CLOUD') return '云端入库失败，请检查接口地址和密钥'
  if (code === E.KB_NEEDS_REIMPORT) return '该知识库需要重新导入'
  // Regex fallback only when no stable code: classify by code first. The
  // tesseract pattern anchors to real tesseract wording — never the bare word
  // "OCR" (a PDF failure raw message mentions "OCR rasterisation" and must
  // not render as an image error).
  if (!code) {
    if (/E_KB_TESSERACT_FAILED|tesseract/i.test(String(raw))) return '这张图片暂时无法识别'
    if (/E_KB_AUDIO_UNSUPPORTED/i.test(String(raw))) return '暂不支持该音频编码（AAC/M4A），请转成 WAV/MP3 后再导入。'
    if (/whisper|transcrib|E_KB_AUDIO/i.test(String(raw))) return '这段音频暂时无法识别'
    if (/E_KB_EMBED_CLOUD|云端|embeddings/i.test(String(raw))) return '云端入库失败，请检查接口地址和密钥'
  }
  return raw || code || fallback
}

// Ingest is fire-and-forget (D4): the save/IPC call only registers the file and
// hands it to the child runtime, which parses + embeds on its own thread. The
// caller gets the fileId back immediately; the file row and progress events carry
// the outcome. kbEnsureReady() runs inside that background block — never on the
// save path — so a cold model load cannot hold up the UI.
async function ingestPickedFile(kbId, pick) {
  const { absPath, name, ext, size } = pick
  const rt = runtime()
  if (!rt) return { fileId: null, error: '知识库服务不可用' }
  const fileId = randomUUID()
  await rt.addFile(kbId, { id: fileId, name, ext, size })
  push({ kbId, fileId, name, phase: 'uploading' })
  // 后台块里每一次 updateFile 都 best-effort：旧的 catch 自己 await updateFile，
  // 那一次再失败（worker 刚重建/管道已关）就会抛出 void async，行永远停在 pending。
  const bestEffortUpdate = async (patch) => {
    try {
      await rt.updateFile(kbId, fileId, patch)
      return true
    } catch (err) {
      console.warn('[knowledge] updateFile failed: ' + (err && err.message ? err.message : err))
      return false
    }
  }
  // reported = 本块已把结局交给索引（error 已写，或 jobId 已登记、由队列驱动 done/error）。
  let reported = false
  void (async () => {
    try {
      const ensure = await kbEnsureReady()
      if (!ensure.ok) {
        const code = kbErrorCodeFor({ errorCode: ensure.fatiaoCode, error: ensure.message }) || E.KB_BOOTSTRAP_FAILED
        const msg = userFacingKbError({ code, error: ensure.message }, '知识库服务启动失败')
        reported = await bestEffortUpdate({ status: 'error', error: msg, errorCode: code })
        push({ kbId, fileId, name, phase: 'error', error: msg, code })
        return
      }
      const job = await rt.ingest({ kbId, fileId, name, absPath })
      reported = await bestEffortUpdate({ jobId: job.jobId, chunks: job.chunks })
    } catch (err) {
      const e = asKbErrorish(err)
      const code = kbErrorCodeFor({ errorCode: e.code, error: e.message }) || E.KB_INGEST_FAILED
      const msg = userFacingKbError({ code, error: e.message }, '解析失败')
      reported = await bestEffortUpdate({ status: 'error', error: msg, errorCode: code })
      push({ kbId, fileId, name, phase: 'error', error: msg, code })
    } finally {
      // 兜底：索引行绝不能停在 pending 且无错误（D2-1 的静默卡住）。
      if (!reported) {
        const msg = userFacingKbError({ code: E.KB_INGEST_FAILED }, '入库失败，请重试')
        await bestEffortUpdate({ status: 'error', error: msg, errorCode: E.KB_INGEST_FAILED })
        push({ kbId, fileId, name, phase: 'error', error: msg, code: E.KB_INGEST_FAILED })
      }
    }
  })()
  return { fileId, jobId: null, status: 'pending' }
}

async function deleteCommittedFile(kbId, fileId) {
  const rt = runtime()
  if (!rt) return failure('知识库服务不可用', E.KB_SIDECAR_UNREACHABLE)
  const kb = (await rt.list()).find((k) => k.id === kbId)
  if (!kb) return failure('知识库不存在', E.KB_NOT_FOUND)
  const file = (kb.files || []).find((f) => f.id === fileId)
  if (!file) return null
  const removed = await rt.removeFile(kbId, fileId)
  if (!removed) return failure('删除失败')
  return null
}

// ── host helpers ───────────────────────────────────────────────────────────
let hostRequire = null

// ── pick/commit state ──────────────────────────────────────────────────────
const pendingPicks = new Map()
const commitLocks = new Set()
function dropPicks(pred) {
  for (const [id, p] of pendingPicks) {
    if (pred(p)) pendingPicks.delete(id)
  }
}

// ── IPC result envelopes ───────────────────────────────────────────────────
function success(value) {
  return { ok: true, value }
}
function failure(message, fatiaoCode) {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}
function denyKb() {
  return failure(PLUGIN_DISABLED_ZH, E.PLUGIN_DISABLED)
}

// ── channel validators (port of kbIpc zod schemas) ─────────────────────────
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
  const P = 'knowledge'

  bridge.registerIpcChannel(`${P}:list`, async () => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      return success(await kbList())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:create`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vCreate(params)
      if (v) return failure(v)
      return success(await kbCreate(params.name))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:rename`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vRename(params)
      if (v) return failure(v)
      return success(await kbRename(params.kbId, params.name))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), err && err.fatiaoCode)
    }
  })

  bridge.registerIpcChannel(`${P}:remove`, async (_e, params) => {
    try {
      if (!knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) return denyKb()
      const v = vKbId(params)
      if (v) return failure(v)
      const removeKbId = params.kbId
      dropPicks((p) => p.kbId === removeKbId)
      const removed = await kbRemove(removeKbId)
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
      const kb = ((await kbTryList()) ?? []).find((k) => k.id === kbId)
      if (!kb) return failure('知识库不存在', E.KB_NOT_FOUND)
      const testPaths = params.__testPaths
      let filePaths
      if (Array.isArray(testPaths) && testPaths.length > 0) {
        filePaths = testPaths
      } else {
        const mod = await electronMod()
        const win = mod.BrowserWindow.getAllWindows()[0] || null
        const opts = { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Documents', extensions: ALLOW_EXT }] }
        const picked = win ? await mod.dialog.showOpenDialog(win, opts) : await mod.dialog.showOpenDialog(opts)
        if (picked.canceled) return success({ files: [] })
        filePaths = picked.filePaths
      }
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
      const kb = ((await kbTryList()) ?? []).find((k) => k.id === kbId)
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
        const replaceIds = kb.files.filter((f) => removeFileIds.includes(f.id) && pickNames.has(f.name)).map((f) => f.id)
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
        if (firstError && fileIds.length === 0 && removed.length === 0) return failure(firstError)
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
    // Never await ensureRuntime() here. The worker announces READY only after
    // the knowledge runtime has finished loading the embedding model (main.mjs
    // boot announces READY only after that), so on a
    // cold start the first poll would block for minutes — and the panel polls
    // this channel every 2s precisely while it is not ready (D6). Answer with
    // the state we already have and let the poll keep polling (QA15 w11 D3:
    // kbStatus() never returned within 180s on a fresh data root).
    const rt = runtime()
    if (!rt) {
      const entry = _dataRoot ? _runtimes.get(_dataRoot) : null
      // A factory promise exists → the runtime is being built; otherwise the
      // pack was never activated for this root.
      return success(
        entry
          ? { state: 'initializing', modelsReady: false, error: null, errorCode: null }
          : {
              state: 'failed',
              modelsReady: false,
              error: '知识库服务不可用',
              errorCode: E.KB_SIDECAR_UNREACHABLE,
            },
      )
    }
    // Even a live runtime can stall: the child is single-threaded, so status()
    // queues behind a model load or an ingest. Bound the wait — the panel polls
    // every 2s, so answering `initializing` is strictly better than blocking a
    // IPC handler (QA15 w11 D3 measured a 10.7s answer on a cold root).
    // counts() 走同一条 800ms 预算：队列数字是附加信息，拿不到就不给，绝不拖住状态轮询。
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), KB_STATUS_ANSWER_BUDGET_MS))
    const [s, q] = await Promise.all([
      Promise.race([rt.status(), timeout]),
      Promise.race([Promise.resolve().then(() => rt.counts()).catch(() => null), timeout]),
    ])
    // 冻结的四个键保持逐字不变；queue 是唯一的附加顶层键。
    const queue = q && typeof q.queued === 'number' && typeof q.running === 'number' ? { queue: { queued: q.queued, running: q.running } } : {}
    if (!s) return success({ state: 'initializing', modelsReady: false, error: null, errorCode: null, ...queue })
    const errorCode = kbErrorCodeFor(s)
    // D6: a failed poll also kicks a fresh readiness attempt (fire-and-forget).
    if (s.state === 'failed') kickReadinessRetry(_dataRoot, errorCode)
    return success({ state: s.state, modelsReady: s.modelsReady, error: s.error, errorCode, ...queue })
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Register
// ─────────────────────────────────────────────────────────────────────────────

export function register(bridge) {
  hostRequire = bridge.require

  // ── store services (names unchanged from the sidecar era) ──
  bridge.registerService('initStore', async (args) => {
    kbActivate(args.dataRoot)
    await ensureRuntime()
  })
  bridge.registerService('kbList', async () => kbList())
  bridge.registerService('kbCreate', async (args) => kbCreate(args.name))
  bridge.registerService('kbRename', async (args) => kbRename(args.id, args.name))
  bridge.registerService('kbRemove', async (args) => kbRemove(args.id))
  bridge.registerService('kbRemoveFile', async (args) => kbRemoveFile(args.kbId, args.fileId))
  bridge.registerService('kbAddFiles', async (args) => {
    const out = []
    for (const meta of args.files || []) {
      const f = await kbAddFile(args.kbId, meta)
      if (f) out.push(f)
    }
    return out
  })
  bridge.registerService('kbUpdateFile', async (args) => kbUpdateFile(args.kbId, args.fileId, args.patch))
  bridge.registerService('kbGetNames', async (args) => kbGetNames(args.ids || []))
  bridge.registerService('kbIsIngested', async (args) => kbIsIngested(args.kbId))
  bridge.registerService('kbClearData', (args) => {
    kbClearKnowledgeData(args.dataRoot)
  })

  // ── runtime services (sidecar names kept; now in-process) ──
  bridge.registerService('initSidecarManager', async (args) => {
    kbActivate(args.dataRoot)
    await ensureRuntime()
  })
  bridge.registerService('ensureReady', () => kbEnsureReady())
  bridge.registerService('sidecarFetch', () => ({ ok: false, fatiaoCode: E.KB_SIDECAR_UNREACHABLE, message: '知识库服务不可用' }))
  bridge.registerService('stopSidecar', () => {
    disposeRuntimes()
  })
  bridge.registerService('getSidecarState', async () => {
    const rt = runtime()
    if (!rt) return 'idle'
    return (await rt.status()).state
  })
  bridge.registerService('getPort', () => 0)
  bridge.registerService('getToken', () => '')
  bridge.registerService('getModelsReady', async () => {
    const rt = runtime()
    if (!rt) return false
    return (await rt.status()).modelsReady
  })
  bridge.registerService('getPythonError', async () => {
    const rt = runtime()
    if (!rt) return null
    return (await rt.status()).error
  })

  // ── retrieval ──
  bridge.registerRetrieval((sessionId, args) => runPluginRetrieval(sessionId, args))

  // ── chat-driven tool (host seat: owns the KB index + runtime) ──
  bridge.registerTool('kb', (args, ctx) => executeKbTool(args, ctx))

  // ── data root (host calls at boot) ──
  bridge.registerService('setDataRoot', async (args) => {
    kbSetDataRoot(args.root)
    activateRuntime(_dataRoot)
    await ensureRuntime()
  })

  // ── IPC channels (9) ──
  registerKnowledgeIpc(bridge)

  // ── lifecycle ──
  bridge.onLifecycle(async (event) => {
    if (event.type === 'app-ready') {
      if (knowledgeWanted(_dataRoot || process.env['FATIAO_DATA_ROOT'])) {
        kbActivate(_dataRoot)
        // Prewarm the model off the request path, then run the (idempotent)
        // migration pass so old Chroma-era KBs are rebuilt or flagged.
        setTimeout(() => {
          void (async () => {
            const ready = await kbEnsureReady()
            if (!ready.ok) return
            const rt = await ensureRuntime()
            if (rt && typeof rt.migrate === 'function') await rt.migrate()
          })().catch((err) => kbLog('prewarm/migrate failed: ' + (err && err.message ? err.message : err)))
        }, 3000)
      }
    } else if (event.type === 'before-quit') {
      disposeRuntimes()
    }
  })

  return () => {
    disposeRuntimes()
  }
}

export function dispose() {
  disposeRuntimes()
}
