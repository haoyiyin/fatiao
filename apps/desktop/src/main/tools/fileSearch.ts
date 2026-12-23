import { z } from 'zod'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { ToolDef, Observation } from './types'
import { capabilityEnabled } from '../pluginHost/capabilityRegistry'
import { register, isRegistered } from './registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { getSessionEntry, sessionBotIdOf } from '../session/store'
import { botIdFromMainChatId } from '../session/paths'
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

// ── Per-bot path scoping (issue #117) ──
// The file.search / file.grep index covers the whole dataRoot; results and an
// explicit `path` filter must stay inside the active bot's slice of it.

export const BOT_SCOPE_ERROR =
  '路径超出当前 Bot 访问范围 / Path is outside the current bot scope'

function normalizeRelPath(relPath: string): string {
  let p = String(relPath ?? '').replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  p = p.replace(/^\/+/, '')
  return p
}

function buildSessionBotLookup(root: string): (sessionDirName: string) => string | null {
  const owners = new Map<string, string>()
  if (root) {
    try {
      const indexPath = join(root, 'sessions', 'index.json')
      if (existsSync(indexPath)) {
        const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as {
          items?: Array<Record<string, unknown>>
        }
        const items = Array.isArray(parsed?.items) ? parsed.items : []
        for (const item of items) {
          if (!item || typeof item !== 'object') continue
          const rel = typeof item.relativeDir === 'string' ? normalizeRelPath(item.relativeDir) : ''
          if (!rel) continue
          const owner = sessionBotIdOf(item as never)
          owners.set(rel, owner)
          if (typeof item.sessionId === 'string' && item.sessionId) {
            const sid = normalizeRelPath(item.sessionId)
            if (!owners.has(sid)) owners.set(sid, owner)
          }
        }
      }
    } catch {
      // corrupt/unreadable index -> no known owners; legacy paths stay allowed
    }
  }
  return (sessionDirName: string): string | null => {
    const key = normalizeRelPath(sessionDirName)
    return owners.get(key) ?? null
  }
}

function sessionOwnerForPath(
  rest: string,
  lookup?: (sessionDirName: string) => string | null,
): string | null {
  if (!lookup) return null
  const segs = rest.split('/').filter(Boolean)
  for (let i = segs.length; i >= 1; i--) {
    const candidate = segs.slice(0, i).join('/')
    const owner = lookup(candidate)
    if (typeof owner === 'string' && owner) return owner
  }
  return null
}

/**
 * True when a dataRoot-relative path belongs to `botId`'s slice. Rules:
 *  - `bots/<segment>/...` only for that same bot;
 *  - `agent/plugins/memory/data/...` only for the default bot;
 *  - `sessions/main/...` only for default, `sessions/main_<bot>/...` only for
 *    that bot, other session dirs follow `sessionBotLookup` when an owner is
 *    known;
 *  - traversal (`..`) is rejected.
 */
export function isPathAllowedForBot(
  relPath: string,
  botId: string,
  sessionBotLookup?: (sessionDirName: string) => string | null,
): boolean {
  const p = normalizeRelPath(relPath)
  if (!p) return true
  const segs = p.split('/')
  if (segs.includes('..')) return false
  if (p === 'bots' || p.startsWith('bots/')) {
    const rest = p.slice('bots/'.length)
    const segment = rest.split('/')[0] ?? ''
    return segment.length > 0 && segment === botId
  }
  if (p === 'agent/plugins/memory/data' || p.startsWith('agent/plugins/memory/data/')) {
    return botId === 'default'
  }
  if (p === 'sessions' || p.startsWith('sessions/')) {
    const rest = p.slice('sessions/'.length)
    if (!rest) return true
    const first = rest.split('/')[0]
    if (first === 'main') return botId === 'default'
    if (first.startsWith('main_')) {
      const owner = first.slice('main_'.length)
      return owner.length > 0 && owner === botId
    }
    const owner = sessionOwnerForPath(rest, sessionBotLookup)
    if (owner && owner !== botId) return false
    return true
  }
  return true
}

/**
 * Fail-closed scope guard for an explicit `path` argument. Returns '' when the
 * path is allowed (or blank), else the bilingual out-of-scope error.
 */
export function resolveBotScopeError(
  rawPath: string,
  botId: string,
  dataRoot: string,
): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return ''
  const raw = rawPath.trim()
  const root = typeof dataRoot === 'string' ? dataRoot : ''
  let rel: string
  if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/')) {
    if (!root) return BOT_SCOPE_ERROR
    const relFromRoot = relative(resolve(root), resolve(raw))
    if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
      return BOT_SCOPE_ERROR
    }
    rel = relFromRoot.replace(/\\/g, '/')
  } else {
    rel = normalizeRelPath(raw)
  }
  if (rel.split('/').includes('..')) return BOT_SCOPE_ERROR
  const lookup = buildSessionBotLookup(root)
  return isPathAllowedForBot(rel, botId, lookup) ? '' : BOT_SCOPE_ERROR
}

function getCurrentBotId(): string {
  try {
    const sid = getCurrentAgentSessionId()
    if (sid) {
      const mainBotId = botIdFromMainChatId(sid)
      if (mainBotId) return mainBotId
      const entry = getSessionEntry(sid)
      const botId = sessionBotIdOf(entry)
      if (botId && botId !== 'default') return botId
    }
  } catch {
    // outside a session / selfcheck -> default
  }
  return 'default'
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
  const botId = getCurrentBotId()
  const scopeError = resolveBotScopeError(args.path ?? '', botId, dataRoot())
  if (scopeError) return { ok: false, message: scopeError }
  const pathError = pathMissingMessage(args.path ?? '')
  if (pathError) return { ok: false, message: pathError }
  const finder = await getFinder()
  await ensureIndexReady(finder)
  const r = await finder.fileSearch(args.query, { pageSize: args.limit ?? 20 })
  if (!r.ok) return { ok: false, message: searchFailureMessage(r.error) }
  const pathFilter = args.path ? (p: string) => p.startsWith(args.path!) : () => true
  const memFilter = memoryHiddenFilter()
  const botLookup = buildSessionBotLookup(dataRoot())
  const items = r.value.items
    .filter(
      (it) =>
        pathFilter(it.relativePath) &&
        memFilter(it.relativePath) &&
        isPathAllowedForBot(it.relativePath, botId, botLookup),
    )
    .slice(0, args.limit ?? 20)
    .map((it) => ({ path: it.relativePath, size: it.size, modified: it.modified }))
  return {
    ok: true,
    value: { query: args.query, total: items.length, indexedFiles: r.value.totalFiles, items },
  }
}

async function fileGrep(args: z.infer<typeof grepSchema>): Promise<Observation> {
  const botId = getCurrentBotId()
  const scopeError = resolveBotScopeError(args.path ?? '', botId, dataRoot())
  if (scopeError) return { ok: false, message: scopeError }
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
  const botLookup = buildSessionBotLookup(dataRoot())
  const items = r.value.items
    .filter(
      (m) =>
        pathFilter(m.relativePath) &&
        memFilter(m.relativePath) &&
        isPathAllowedForBot(m.relativePath, botId, botLookup),
    )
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

export const FILE_SEARCH_TOOL_NAMES = FILE_SEARCH_TOOLS.map((t) => t.name)

export function registerFileSearchTools(): void {
  for (const def of FILE_SEARCH_TOOLS) {
    if (!isRegistered(def.name)) register(def)
  }
}
