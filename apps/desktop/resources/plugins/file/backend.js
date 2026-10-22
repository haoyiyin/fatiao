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

// ── Pack copy: the UI locale decides the language of user-visible strings ──
//
// Every string this backend returns is read by the model and then repeated to
// the user verbatim, so a Chinese-only literal answers an English UI in
// Chinese. The backend half of a pack runs in the Electron main process, where
// no locale is injected into service args (see pluginRuntime/hostBridge), so the
// pack resolves the UI locale the same way the host does: `<dataRoot>/ui-locale`
// first (the file the tray writes on a language switch), then FATIAO_UI_LOCALE,
// then zh. This mirrors web/backend.js; there is no second convention.

let packCopyTable = null
function packCopy() {
  if (packCopyTable) return packCopyTable
  try {
    packCopyTable = JSON.parse(readFileSync(new URL('./locales.json', import.meta.url), 'utf-8'))
  } catch {
    // An unreadable catalogue must not take the whole pack down: every lookup
    // then falls through to the key, which callers never see because the zh
    // table is tried first.
    packCopyTable = {}
  }
  return packCopyTable
}

/** Map any locale tag onto the two tables this pack ships (zh*, else en). */
export function normalizePackLocale(locale) {
  const s = String(locale ?? '').trim()
  if (!s) return null
  return /^zh/i.test(s) ? 'zh' : 'en'
}

/** The UI locale in force, resolved the way the host resolves it. */
export function resolvePackLocale() {
  const root = (process.env.FATIAO_DATA_ROOT || '').trim()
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

/**
 * One catalogue entry, with `{name}` placeholders substituted. Falls back to the
 * zh table (both ship the key), then to the key itself.
 */
export function packCopyText(key, params, locale) {
  const lang = normalizePackLocale(locale) ?? 'zh'
  const table = packCopy()
  let s = table[lang]?.[key] ?? table.zh?.[key] ?? table.en?.[key] ?? key
  if (params) {
    for (const name of Object.keys(params)) s = s.split('{' + name + '}').join(String(params[name]))
  }
  return s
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
    return packCopyText('nativeLoadFailed', { platform, error: text }, resolvePackLocale())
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
      if (!root) throw new Error(packCopyText('dataRootMissing', undefined, resolvePackLocale()))
      // Resolves from the HOST app root (S2b bridge.require). fff-node's loader
      // locates its native DLL relative to its own node_modules entry, so the
      // host-path resolution is what makes the native load work in both dev and
      // packaged builds.
      const mod = await hostRequire('@ff-labs/fff-node')
      const r = await mod.FileFinder.create({ basePath: root, aiMode: true })
      if (!r.ok) {
        initError = packCopyText('indexInitFailed', { error: String(r.error).slice(0, 200) }, resolvePackLocale())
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
  return existsSync(abs) ? '' : packCopyText('pathMissing', { path: rawPath }, resolvePackLocale())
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
  if (!r.ok) return { ok: false, message: packCopyText('searchFailed', { error: String(r.error).slice(0, 200) }, resolvePackLocale()) }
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
  if (!r.ok) return { ok: false, message: packCopyText('searchFailed', { error: String(r.error).slice(0, 200) }, resolvePackLocale()) }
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
