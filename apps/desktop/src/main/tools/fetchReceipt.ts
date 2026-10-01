/**
 * Fetch receipts (issue #7 F15) — the pure half.
 *
 * The report shipped this defect: "抓取参数缺少生效/未生效的回执；数据获取失败没有
 * 升级为硬错误" — the model passed knobs, could not tell whether they were honoured,
 * got an empty body back *as a success*, and then wrote numbers from memory while the
 * deck looked sourced. Two rules, both enforced here so they are unit-testable
 * without a network or a browser:
 *
 *  1. every successful fetch echoes the parameters that actually took effect
 *     (the caller's `timeoutMs` after the schema default, the fixed `maxBytes`
 *     ceiling, the redirect budget, and whether the body came from a plain HTTP
 *     fetch or the hidden-browser fallback);
 *  2. a fetched-but-empty body is a FAILURE carrying an instruction not to invent
 *     data — never a happy empty payload.
 */

/** A fetch that returned no usable text. `E_FETCH_EMPTY` (packages/shared/errors.ts). */
export const EMPTY_CONTENT_MESSAGE =
  '抓取成功但正文为空：可能是反爬拦截、登录墙或纯 JS 页面。不要凭记忆补数字——换 URL、改用 web.search，或明确告诉用户数据未取到。'

/** How the body was obtained: plain HTTP (with retries) or the hidden browser. */
export type FetchVia = 'http' | 'browser'

export type FetchReceipt = {
  url: string
  timeoutMs: number
  maxBytes: number
  redirects: number
  via: FetchVia
}

/** True when markdown has no visible content (whitespace and NBSP do not count). */
export function contentIsEmpty(markdown: string | null | undefined): boolean {
  if (typeof markdown !== 'string') return true
  return markdown.replace(/[\s\u00a0\u200b]+/g, '') === ''
}

export function buildFetchReceipt(
  url: string,
  timeoutMs: number,
  maxBytes: number,
  redirects: number,
  via: FetchVia,
): FetchReceipt {
  return { url, timeoutMs, maxBytes, redirects, via }
}
