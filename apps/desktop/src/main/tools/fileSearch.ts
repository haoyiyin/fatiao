import { z } from 'zod'
import type { ToolDef, Observation } from './types'
import { register } from './registry'
import { capabilityEnabled } from '../pluginHost/capabilityRegistry'
import type { FileFinder } from '@ff-labs/fff-node'

/**
 * Fast local file search for the agent via fff (@ff-labs/fff-node): persistent
 * background watcher + in-memory index over the Fatiao data root. Searches the
 * app's own data domain (sessions/actions/agent/skills/workspace);
 * anything outside goes through the agent's bash (now timeout-guarded).
 *
 * Native load: fff_c.dll via ffi-rs (N-API) — keep both external in the bundle
 * and asarUnpack'd. Lazy singleton: first call creates the finder; the watcher
 * stays resident afterwards (index warm-up benefits repeat searches).
 */

let finderPromise: Promise<FileFinder> | null = null
let initError: string | null = null

function dataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

// Memory package disabled => hide agent/memory/ results from file.search/file.grep.
// Results are relative to dataRoot, so compare against the relative marker.
function memoryHiddenFilter(): (p: string) => boolean {
  if (!dataRoot() || capabilityEnabled(dataRoot(), 'memory')) return () => true
  const marker = 'agent/memory/'
  return (p: string) => !p.toLowerCase().replace(/\\/g, '/').startsWith(marker)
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
      throw e
    })
  }
  return finderPromise
}

const searchSchema = z.object({
  query: z.string().min(1).describe('文件名/路径搜索词，支持模糊与空格分隔'),
  path: z.string().optional().describe('仅返回相对路径以此开头的文件（如 src/main）'),
  limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 20'),
})

const grepSchema = z.object({
  query: z.string().min(1).describe('内容搜索词（纯文本或正则）'),
  path: z.string().optional().describe('仅搜索相对路径以此开头的文件'),
  regex: z.boolean().optional().describe('query 按正则匹配，默认 false'),
  context: z.number().int().min(0).max(10).optional().describe('匹配行前后上下文行数，默认 0'),
  limit: z.number().int().min(1).max(100).optional().describe('返回匹配条数，默认 20'),
})

async function fileSearch(args: z.infer<typeof searchSchema>): Promise<Observation> {
  const finder = await getFinder()
  const r = await finder.fileSearch(args.query, { pageSize: args.limit ?? 20 })
  if (!r.ok) return { ok: false, message: `搜索失败: ${String(r.error).slice(0, 200)}` }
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
  const finder = await getFinder()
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
      '在本地数据目录中按文件名/路径模糊搜索文件（sessions/actions/agent/skills/workspace 等）。查文件在不在、路径是什么时用这个，比 find / 快。',
    schema: searchSchema,
    fn: (args) => fileSearch(args as z.infer<typeof searchSchema>),
  },
  {
    name: 'file.grep',
    description:
      '在本地数据目录中搜索文件内容（纯文本或正则）。想确认某段内容出现在哪个文件时用这个，比 bash grep 快。',
    schema: grepSchema,
    fn: (args) => fileGrep(args as z.infer<typeof grepSchema>),
  },
]

/** Register file search tools into the registry (separate from CORE_TOOLS). */
export function registerFileSearchTools(): void {
  for (const def of FILE_SEARCH_TOOLS) register(def)
}
