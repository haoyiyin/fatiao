/**
 * webTools.ts — #165 主动消息裁判的**搜索执行端口**（生产实现）。
 *
 * 分工：
 *   · `judge.ts` 只认端口形状（`JudgeWebTools`），不 import 插件宿主 —— 这样
 *     `judge.selfcheck.mjs` 能用假执行函数把「搜索成功 / 失败 / 未知工具」每条分支都打；
 *   · 本文件把「用 ddgs 包去搜」翻成端口。它**不 import electron**，也不静态 import
 *     `pluginRuntime.ts`（那是父侧独占文件，且会造成循环依赖）—— 真正的
 *     `invokePluginTool` 由父侧在接线时以 `invoke` 注入。
 *
 * 为什么需要它（用户定稿）：裁判判「值不值得打扰」时可能缺**外部**事实（用户等的事
 * 有没有外部 deadline、某条新闻是否变了、某条消息是否属实）。只盯本地 digest 就只能
 * 瞎猜。这里给裁判一条真的去查的路：`plugin.ddgs.search` / `plugin.ddgs.extract`。
 *
 * 硬约束：**永不抛**。包没装、worker 没装好、网络挂了、返回怪形状 —— 全部折成
 * `{ ok:false, text }`，由 judge 作为 `isError` 的 toolResult 回给模型，模型自己决定
 * 要不要换个查法。一次搜索失败绝不能打挂一次 tick。
 */
import type { JudgeWebTools, WebToolOutcome } from './judge'
import { WEB_SEARCH_MAX_RESULTS_DEFAULT, WEB_SEARCH_MAX_RESULTS_LIMIT } from './judgePrompt'

/** ddgs 包的 slug 与工具名（`apps/desktop/resources/plugins/ddgs/tools.json`）。 */
export const DDGS_SEARCH_TOOL = 'plugin.ddgs.search'
export const DDGS_EXTRACT_TOOL = 'plugin.ddgs.extract'

/** 回到模型里的搜索行数上限（再多也只是重复标题，白烧 token）。 */
export const WEB_TOOL_MAX_RESULT_ROWS = 10

/** 每条 snippet 的字符上限（ddgs 的 snippet 通常 <300，裁一下防异常长行）。 */
export const WEB_TOOL_SNIPPET_MAX_CHARS = 300

/** `invokePluginTool` 在宿主里的形状（父侧注入；本文件不 import pluginRuntime）。 */
export type InvokePluginToolLike = (
  name: string,
  args: unknown,
) => Promise<{ ok: true; value: unknown } | { ok: false; message: string; fatiaoCode?: string }>

export interface ProactiveWebToolsDeps {
  /** 插件运行时的 dataRoot（父侧传 `getAutomationsDataRoot()`）。 */
  dataRoot: string
  /** 宿主真实的 `invokePluginTool`（绑定好 dataRoot 之后）。 */
  invoke: InvokePluginToolLike
}

type Row = { title?: unknown; url?: unknown; snippet?: unknown }

/** 把 ddgs 的 `{results:[{title,url,snippet}]}` 压成模型好读的几行。 */
function formatSearchRows(value: unknown, query: string): WebToolOutcome {
  if (value === null || typeof value !== 'object') {
    return { ok: false, text: 'search returned nothing usable' }
  }
  const v = value as { status?: unknown; message?: unknown; results?: unknown; note?: unknown }
  // ddgs 的 gate（首次使用要装私有 Python 运行时）会回 `{status:'installing'|'error'}`；
  // 那不是一个「搜索结果」，必须当失败回给模型，否则模型会拿 install 状态当事实。
  if (typeof v.status === 'string' && (v.status === 'installing' || v.status === 'error')) {
    const message = typeof v.message === 'string' ? v.message : v.status
    return { ok: false, text: `search backend unavailable (${v.status}): ${message}` }
  }
  const results = Array.isArray(v.results) ? (v.results as Row[]) : null
  // 缺 `results` 数组 = 包回的形状不对（不是「没搜到」）。两者必须分开：前者是
  // 可能的集成 bug，后者是一个真正值得回给模型的事实。
  if (results === null) {
    return { ok: false, text: 'search returned no "results" array — the search backend did not answer' }
  }
  if (results.length === 0) {
    const note = typeof v.note === 'string' && v.note !== '' ? ` (${v.note})` : ''
    return { ok: true, text: `No results for "${query}".${note}` }
  }
  const lines = results.slice(0, WEB_TOOL_MAX_RESULT_ROWS).map((row, i) => {
    const title = typeof row?.title === 'string' ? row.title.replace(/\s+/g, ' ').trim() : '(untitled)'
    const url = typeof row?.url === 'string' ? row.url.trim() : ''
    const snippet = typeof row?.snippet === 'string' ? row.snippet.replace(/\s+/g, ' ').trim() : ''
    const clipped = snippet.length > WEB_TOOL_SNIPPET_MAX_CHARS ? `${snippet.slice(0, WEB_TOOL_SNIPPET_MAX_CHARS)}…` : snippet
    return [`${i + 1}. ${title}`, url ? `   ${url}` : '', clipped ? `   ${clipped}` : ''].filter(Boolean).join('\n')
  })
  return { ok: true, text: [`Search results for "${query}" (${results.length}):`, ...lines].join('\n') }
}

/** 把 ddgs 的 `{content, truncated, chars}` 压成模型好读的正文。 */
function formatExtract(value: unknown, url: string): WebToolOutcome {
  if (value === null || typeof value !== 'object') {
    return { ok: false, text: 'extract returned nothing usable' }
  }
  const v = value as { status?: unknown; message?: unknown; content?: unknown; truncated?: unknown }
  if (typeof v.status === 'string' && (v.status === 'installing' || v.status === 'error')) {
    const message = typeof v.message === 'string' ? v.message : v.status
    return { ok: false, text: `extract backend unavailable (${v.status}): ${message}` }
  }
  const content = typeof v.content === 'string' ? v.content.trim() : ''
  if (content === '') return { ok: false, text: `extract returned no readable text for ${url}` }
  const truncated = v.truncated === true ? '\n…[page was longer; the pack truncated it]' : ''
  return { ok: true, text: `Content of ${url}:\n\n${content}${truncated}` }
}

/**
 * 生产实现：把搜索端口接到 ddgs 包的两个原生工具上。
 *
 * 参数形状对齐 ddgs（`search({query, 'max-results'})` / `extract({url})`），
 * 但模型侧看到的是更自然的 `maxResults`（judge.ts 归一后仍是数字，这里翻成
 * ddgs 认识的 kebab-case）。
 */
export function makeProactiveWebTools(deps: ProactiveWebToolsDeps): JudgeWebTools {
  const invoke = typeof deps?.invoke === 'function' ? deps.invoke : null
  const unavailable = (tool: string): WebToolOutcome => ({
    ok: false,
    text: `${tool} is not available (the ddgs plugin is not wired in this build).`,
  })
  return {
    async search({ query, maxResults }) {
      if (!invoke) return unavailable(DDGS_SEARCH_TOOL)
      const q = typeof query === 'string' ? query.trim() : ''
      if (q === '') return { ok: false, text: 'search needs a non-empty query' }
      const n =
        typeof maxResults === 'number' && Number.isFinite(maxResults)
          ? Math.min(WEB_SEARCH_MAX_RESULTS_LIMIT, Math.max(1, Math.round(maxResults)))
          : WEB_SEARCH_MAX_RESULTS_DEFAULT
      try {
        const res = await invoke(DDGS_SEARCH_TOOL, { query: q, 'max-results': n })
        if (!res || res.ok !== true) {
          return { ok: false, text: `search failed: ${res && 'message' in res ? res.message : 'unknown error'}` }
        }
        return formatSearchRows(res.value, q)
      } catch (err) {
        return { ok: false, text: `search failed: ${err instanceof Error ? err.message : String(err)}` }
      }
    },
    async extract({ url }) {
      if (!invoke) return unavailable(DDGS_EXTRACT_TOOL)
      const u = typeof url === 'string' ? url.trim() : ''
      if (!/^https?:\/\//i.test(u)) return { ok: false, text: 'extract needs an absolute http(s) url' }
      try {
        const res = await invoke(DDGS_EXTRACT_TOOL, { url: u })
        if (!res || res.ok !== true) {
          return { ok: false, text: `extract failed: ${res && 'message' in res ? res.message : 'unknown error'}` }
        }
        return formatExtract(res.value, u)
      } catch (err) {
        return { ok: false, text: `extract failed: ${err instanceof Error ? err.message : String(err)}` }
      }
    },
  }
}
