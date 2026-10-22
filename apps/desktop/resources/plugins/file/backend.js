// file/backend.js — pack backend for the file family (S3).
//
// Plain ESM. Reimplements the host fileSearch executors (file.search /
// file.grep) so the family layer can overlay pack handlers over host
// executors. Loaded by pluginRuntime.loadPackBackend via pathToFileURL import;
// the host bridge forwards registerTool('file.search'|'file.grep', fn) handlers.
//
// The native indexer @ff-labs/fff-node is pulled via the host require port
// (S2b): captured at register() time from bridge.require so the module resolves
// from the HOST app root (packaged packs have no node_modules of their own).
// Bare dynamic imports are replaced. The fff native DLL is loaded lazily on the
// first tool call (getFinder), never at register() time.
//
// Packs cannot import @fatiao/shared or host TS modules, so the host
// capabilityEnabled(dataRoot,'memory') gate is reimplemented below over node:fs.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// Host require port (S2b). Captured at register() time from bridge.require so
// lib imports resolve from the HOST app root (packaged packs have no node_modules
// of their own). Bare dynamic imports are replaced everywhere below.
let hostRequire = null

// ── Host-port equivalents (no host module import) ──

function dataRoot() {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

// Mirror of host capabilityEnabled(dataRoot, 'memory'): the memory capability is
// open iff some ENABLED plugin manifest declares a truthy `capabilities.memory`
// (object-typed caps are open merely by being present). Reimplemented over
// node:fs because packs cannot import host TS modules; reads the same SoR the
// host reads — agent/plugins/<slug>/plugin.json plus disabled.json.
function memoryCapabilityEnabled(root) {
  if (!root) return false
  try {
    const pluginsDir = join(root, 'agent', 'plugins')
    if (!existsSync(pluginsDir)) return false
    let disabled = new Set()
    const disabledPath = join(pluginsDir, 'disabled.json')
    if (existsSync(disabledPath)) {
      try {
        const raw = JSON.parse(readFileSync(disabledPath, 'utf-8'))
        if (Array.isArray(raw)) disabled = new Set(raw.filter((x) => typeof x === 'string'))
      } catch {
        // corrupt disabled.json ⇒ treat as empty (fail toward closed)
      }
    }
    for (const name of readdirSync(pluginsDir)) {
      if (disabled.has(name)) continue
      const manifestPath = join(pluginsDir, name, 'plugin.json')
      if (!existsSync(manifestPath)) continue
      let manifest
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
      } catch {
        continue
      }
      const mem = manifest && manifest.capabilities && manifest.capabilities.memory
      if (mem === undefined || mem === null) continue
      if (typeof mem === 'object') return true
      if (Boolean(mem)) return true
    }
  } catch {
    // any fs error ⇒ capability closed (fail-closed, matches host)
  }
  return false
}

// Memory package disabled => hide its pack data dir from file.search/file.grep.
// Results are relative to dataRoot, so compare against the relative marker
// (agent/plugins/memory/data since the pack took ownership of its store).
function memoryHiddenFilter() {
  if (!dataRoot() || memoryCapabilityEnabled(dataRoot())) return () => true
  const marker = 'agent/plugins/memory/data/'
  return (p) => !p.toLowerCase().replace(/\\/g, '/').startsWith(marker)
}

// ── Lazy native finder singleton ──

let finderPromise = null
let initError = null
// One-shot warmup gate. The native indexer scans `basePath` asynchronously after
// create(); before the first scan finishes every search returns zero hits with
// ok:true — indistinguishable from "no such file" (macOS fresh-install audit,
// 2026-09-24). Mirror of the host fix in src/main/tools/fileSearch.ts.
const INDEX_READY_BUDGET_MS = 20_000
let indexReady = null

export function mapNativeLoadError(message) {
  const text = String(message)
  if (/os error 126|ERR_DLOPEN_FAILED/i.test(text)) {
    // The VC++ payload stage-kb-node.mjs ships is per-arch (`win32-x64` /
    // `win32-arm64`); hardcoding x64 sent Windows-on-ARM users to a directory that
    // never exists on their device (ARM-B-file-01).
    const platform = process.platform === 'win32' ? `win32-${process.arch}` : `${process.platform}-${process.arch}`
    return `本地搜索的原生组件加载失败（缺 vcruntime140.dll / VC++ 运行库）。请确认 resources/plugins/knowledge/vendor/msvc/${platform}/ 已正确部署。原始错误：${text}`
  }
  return text
}

function ensureIndexReady(finder) {
  if (!indexReady) {
    indexReady = (async () => {
      try {
        const r = await finder.waitForIndexReady(INDEX_READY_BUDGET_MS)
        if (!r.ok || r.value !== true) {
          console.warn(
            `[file] index warmup incomplete: ${r.ok ? 'timeout in ' + INDEX_READY_BUDGET_MS + 'ms' : String(r.error).slice(0, 200)}`,
          )
        }
      } catch (e) {
        console.warn(`[file] waitForIndexReady failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    })()
  }
  return indexReady
}

async function getFinder() {
  if (initError) throw new Error(initError)
  if (!finderPromise) {
    finderPromise = (async () => {
      const root = dataRoot()
      if (!root) throw new Error('FATIAO_DATA_ROOT 未设置，无法初始化本地搜索')
      // Resolves from the HOST app root (S2b bridge.require). fff-node's loader
      // locates its native DLL relative to its own node_modules entry, so the
      // host-path resolution is what makes the native load work in both dev and
      // packaged builds.
      const mod = await hostRequire('@ff-labs/fff-node')
      const r = await mod.FileFinder.create({ basePath: root, aiMode: true })
      if (!r.ok) {
        initError = `本地搜索索引初始化失败: ${String(r.error).slice(0, 200)}`
        throw new Error(initError)
      }
      return r.value
    })().catch((e) => {
      finderPromise = null
      indexReady = null
      throw e
    })
  }
  return finderPromise
}

// ── file.search ──

/**
 * A caller-supplied `path` filter is resolved against the indexed data root.
 * A missing path used to fall through to an empty result set (`total:0`), which
 * is indistinguishable from a valid path with no matches. Return an actionable
 * error naming the path; a valid path keeps the normal empty-result behaviour.
 */
export function searchPathError(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return ''
  const root = dataRoot()
  const abs = isAbsolute(rawPath) ? rawPath : join(root, rawPath)
  return existsSync(abs) ? '' : `路径不存在: ${rawPath}`
}

async function fileSearch(args) {
  const pathError = searchPathError(args.path)
  if (pathError) return { ok: false, message: pathError }
  let finder
  try {
    finder = await getFinder()
  } catch (e) {
    return { ok: false, message: mapNativeLoadError(e instanceof Error ? e.message : e) }
  }
  await ensureIndexReady(finder)
  const r = await finder.fileSearch(args.query, { pageSize: args.limit ?? 20 })
  if (!r.ok) return { ok: false, message: `搜索失败: ${String(r.error).slice(0, 200)}` }
  const pathFilter = args.path ? (p) => p.startsWith(args.path) : () => true
  const memFilter = memoryHiddenFilter()
  const items = r.value.items
    .filter((it) => pathFilter(it.relativePath) && memFilter(it.relativePath))
    .slice(0, args.limit ?? 20)
    .map((it) => ({ path: it.relativePath, size: it.size, modified: it.modified }))
  return {
    ok: true,
    value: { query: args.query, total: items.length, indexedFiles: r.value.totalFiles, items },
  }
}

// ── file.grep ──

async function fileGrep(args) {
  const pathError = searchPathError(args.path)
  if (pathError) return { ok: false, message: pathError }
  let finder
  try {
    finder = await getFinder()
  } catch (e) {
    return { ok: false, message: mapNativeLoadError(e instanceof Error ? e.message : e) }
  }
  await ensureIndexReady(finder)
  const r = await finder.grep(args.query, {
    mode: args.regex ? 'regex' : 'plain',
    smartCase: true,
    pageSize: args.limit ?? 20,
    beforeContext: args.context ?? 0,
    afterContext: args.context ?? 0,
    maxMatchesPerFile: 20,
    timeBudgetMs: 8000,
  })
  if (!r.ok) return { ok: false, message: `搜索失败: ${String(r.error).slice(0, 200)}` }
  const pathFilter = args.path ? (p) => p.startsWith(args.path) : () => true
  const memFilter = memoryHiddenFilter()
  const items = r.value.items
    .filter((m) => pathFilter(m.relativePath) && memFilter(m.relativePath))
    .slice(0, args.limit ?? 20)
    .map((m) => ({ path: m.relativePath, line: m.lineNumber, content: m.lineContent }))
  return {
    ok: true,
    value: { query: args.query, total: items.length, items },
  }
}

// ── Registration ──

export function register(bridge) {
  hostRequire = bridge.require
  bridge.registerTool('file.search', fileSearch)
  bridge.registerTool('file.grep', fileGrep)
}
