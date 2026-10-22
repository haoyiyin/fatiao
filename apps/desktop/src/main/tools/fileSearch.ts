import { z } from 'zod'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ToolDef, Observation } from './types'
import { capabilityEnabled } from '../pluginHost/capabilityRegistry'
import type { FileFinder } from '@ff-labs/fff-node'

/**
 * Fast local file search for the agent via fff (@ff-labs/fff-node): persistent
 * background watcher + in-memory index over the Fatiao data root. Searches the
 * app's own data domain (sessions/agent/skills/workspace);
 * anything outside goes through the agent's bash (now timeout-guarded).
 *
 * Native load: fff_c.dll via ffi-rs (N-API) — keep both external in the bundle
 * and asarUnpack'd. Lazy singleton: first call creates the finder; the watcher
 * stays resident afterwards (index warm-up benefits repeat searches).
 */

let finderPromise: Promise<FileFinder> | null = null
let initError: string | null = null
// One-shot warmup gate. The native indexer scans `basePath` asynchronously after
// create(); before the first scan finishes every search returns zero hits with
// ok:true — indistinguishable from "no such file" (macOS fresh-install audit,
// 2026-09-24: first `file.search` after app start always empty, retry fine).
const INDEX_READY_BUDGET_MS = 20_000
let indexReady: Promise<void> | null = null

function ensureIndexReady(finder: FileFinder): Promise<void> {
  if (!indexReady) {
    indexReady = (async () => {
      try {
        const r = await finder.waitForIndexReady(INDEX_READY_BUDGET_MS)
        if (!r.ok || r.value !== true) {
          console.warn(
            `[fileSearch] index warmup incomplete: ${r.ok ? 'timeout in ' + INDEX_READY_BUDGET_MS + 'ms' : String(r.error).slice(0, 200)}`,
          )
        }
      } catch (e) {
        console.warn(`[fileSearch] waitForIndexReady failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    })()
  }
  return indexReady
}

function dataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

// Memory package disabled => hide its store from file.search/file.grep. Results are
// relative to dataRoot, so compare against the relative marker (the store lives in
// the pack dir now: agent/plugins/memory/data).
function memoryHiddenFilter(): (p: string) => boolean {
  if (!dataRoot() || capabilityEnabled(dataRoot(), 'memory')) return () => true
  return (p: string) => !p.toLowerCase().replace(/\\/g, '/').startsWith('agent/plugins/memory/data/')
}

async function getFinder(): Promise<FileFinder> {
  if (initError) throw new Error(initError)
  if (!finderPromise) {
    finderPromise = (async () => {
      const root = dataRoot()
      if (!root) throw new Error('FATIAO_DATA_ROOT 未设置，无法初始化本地搜索')
      const mod = await import('@ff-labs/fff-node')
      const r = await mod.FileFinder.create({ basePath: root, aiMode: true })
      if (!r.ok) {
        initError = `本地搜索索引初始化失败: ${String(r.error).slice(0, 200)}`
        throw new Error(initError)
      }
      return r.value
    })().catch((e: unknown) => {
      finderPromise = null
      indexReady = null
      throw e
    })
  }
  return finderPromise
}

// Bilingual tool copy (#153). The model reads these strings at REGISTRATION, not
// from the renderer: familyTools.ts keeps the host ToolDef's description and only
// overlays the pack's fn, and piTools.ts registers def.description from the host
// registry. So a Chinese-only host string stayed Chinese on an English UI even
// after the pack's own tools.json went bilingual. #151 settled the shape for the
// host registry: ONE string, Chinese first, ` / `, then English — no locale
// branch and no resolver, because nothing renders this in a chrome element and
// the model reads both halves fine. The Chinese half is frozen byte-for-byte
// (fileSearchLocale.selfcheck.mjs pins it).
//
// Exported for that selfcheck: the .describe() text is what becomes the JSON
// schema's property descriptions the model sees.
export const searchSchema = z.object({
  query: z.string().min(1).describe('文件名/路径搜索词，支持模糊与空格分隔 / File name/path search terms; fuzzy matching, space-separated terms allowed'),
  path: z.string().optional().describe('仅返回相对路径以此开头的文件（如 src/main） / Only return files whose relative path starts with this prefix (e.g. src/main)'),
  limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 20 / Number of results to return, default 20'),
})

export const grepSchema = z.object({
  query: z.string().min(1).describe('内容搜索词（纯文本或正则） / Content search term (plain text or regex)'),
  path: z.string().optional().describe('仅搜索相对路径以此开头的文件 / Only search files whose relative path starts with this prefix'),
  regex: z.boolean().optional().describe('query 按正则匹配，默认 false / Treat query as a regex, default false'),
  context: z.number().int().min(0).max(10).optional().describe('匹配行前后上下文行数，默认 0 / Lines of context before and after each match, default 0'),
  limit: z.number().int().min(1).max(100).optional().describe('返回匹配条数，默认 20 / Number of matches to return, default 20'),
})

/**
 * Bilingual failure observation for file.search / file.grep. The host executor
 * keeps running when the file pack backend is NOT loaded (pack disabled, backend
 * import failed), so this path cannot borrow the pack's locale resolver — and the
 * model echoes the message to the user verbatim. One bilingual line, the same
 * shape as the descriptions above, with the original 200-char error slice (native
 * errors can carry a whole stack). Both call sites go through here so the message
 * cannot drift from what the selfcheck pins.
 */
export function searchFailureMessage(err: unknown): string {
  const detail = String(err).slice(0, 200)
  return `搜索失败: ${detail} / Search failed: ${detail}`
}

/**
 * Same guard the pack backend runs (`searchPathError` in
 * resources/plugins/file/backend.js): a `path` that does not exist must be a
 * refusal, not an empty result set. The host executor is the fallback when the
 * pack backend is not loaded, so it needs the check itself — without it a missing
 * path silently answered `{ok:true, items:[]}`, which reads as "no such file
 * anywhere" to the model (issue #153: the message was the only half that was
 * localized; the detection half was missing on this path).
 */
export function pathMissingMessage(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return ''
  const root = dataRoot()
  const abs = isAbsolute(rawPath) ? rawPath : join(root, rawPath)
  return existsSync(abs) ? '' : `路径不存在: ${rawPath} / Path not found: ${rawPath}`
}

async function fileSearch(args: z.infer<typeof searchSchema>): Promise<Observation> {
  const pathError = pathMissingMessage(args.path ?? '')
  if (pathError) return { ok: false, message: pathError }
  const finder = await getFinder()
  await ensureIndexReady(finder)
  const r = await finder.fileSearch(args.query, { pageSize: args.limit ?? 20 })
  if (!r.ok) return { ok: false, message: searchFailureMessage(r.error) }
  const pathFilter = args.path ? (p: string) => p.startsWith(args.path!) : () => true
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

async function fileGrep(args: z.infer<typeof grepSchema>): Promise<Observation> {
  const pathError = pathMissingMessage(args.path ?? '')
  if (pathError) return { ok: false, message: pathError }
  const finder = await getFinder()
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
  if (!r.ok) return { ok: false, message: searchFailureMessage(r.error) }
  const pathFilter = args.path ? (p: string) => p.startsWith(args.path!) : () => true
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

export const FILE_SEARCH_TOOLS: ToolDef[] = [
  {
    name: 'file.search',
    description:
      '在本地数据目录中按文件名/路径模糊搜索文件（sessions/agent/skills/workspace 等）。查文件在不在、路径是什么时用这个，比 find / 快。 / Fuzzy-search file names and paths inside the local data directory (sessions/agent/skills/workspace …). Use this to check whether a file exists or what its path is — faster than find.',
    schema: searchSchema,
    fn: (args) => fileSearch(args as z.infer<typeof searchSchema>),
  },
  {
    name: 'file.grep',
    description:
      '在本地数据目录中搜索文件内容（纯文本或正则）。想确认某段内容出现在哪个文件时用这个，比 bash grep 快。 / Search file contents inside the local data directory (plain text or regex). Use this to find which file a piece of text appears in — faster than bash grep.',
    schema: grepSchema,
    fn: (args) => fileGrep(args as z.infer<typeof grepSchema>),
  },
]

