import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import { buildHeaders, webCookieJar } from './webSession'
import type { Observation, ToolDef } from './types'

// ── Browser-like UA pool (rotated on 403/429/block; engines reject bare Node fetch) ──
export const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
]

export function pickRandomUA(): string {
  return UA_POOL[Math.floor(Math.random() * UA_POOL.length)]
}

// ── Constants ──

const DEFAULT_NUM_RESULTS = 5
const MAX_NUM_RESULTS = 10
const SEARCH_TIMEOUT_MS = 15_000 // 15 s
const MAX_SEARCH_BODY = 2 * 1024 * 1024 // 2 MB cap

// RRF fusion constant (wigolo-style reciprocal rank fusion)
const RRF_K = 60

// ── Bounded body read ──

async function readCapped(resp: Response): Promise<string> {
  if (!resp.body) {
    const text = await resp.text()
    if (text.length > MAX_SEARCH_BODY) {
      throw { message: 'Search response too large', fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
    }
    return text
  }
  const reader = resp.body.getReader()
  const chunks: string[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_SEARCH_BODY) {
      reader.cancel()
      throw { message: 'Search response too large', fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
    }
    chunks.push(Buffer.from(value).toString('utf-8'))
  }
  return chunks.join('')
}

// ── Block / error classification ──

type FetchError = { message: string; fatiaoCode: string; blocked?: boolean }

function isBlocked(html: string, status: number): boolean {
  if (status === 429 || status === 403) return true
  const lower = html.toLowerCase()
  return (
    lower.includes('unusual traffic') ||
    lower.includes('anomaly') ||
    lower.includes('captcha') ||
    lower.includes('are you a robot') ||
    lower.includes('access denied')
  )
}

async function fetchHtml(url: string, ua: string): Promise<{ html: string; status: number }> {
  const u = new URL(url)
  const headers = buildHeaders(ua)
  const cookie = webCookieJar.cookieHeader(u)
  if (cookie) headers.Cookie = cookie

  let resp: Response
  try {
    resp = await fetch(url, {
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      headers,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    const code = (err instanceof DOMException && err.name === 'TimeoutError')
      ? FatiaoErrorCode.FETCH_TIMEOUT
      : FatiaoErrorCode.FETCH_NETWORK
    throw { message: msg, fatiaoCode: code } satisfies FetchError
  }
  webCookieJar.store(resp.headers, u)
  const html = await readCapped(resp)
  return { html, status: resp.status }
}

/** Parse engine HTML and run the extractor; parser failures are NOT blocks/rate-limits. */
async function parseEngineHtml<T>(engine: string, html: string, extract: (doc: Document) => T): Promise<T> {
  try {
    const { parseHTML } = await import('linkedom')
    const { document } = parseHTML(html)
    return extract(document)
  } catch (err) {
    throw {
      message: `${engine}: failed to parse results HTML (${err instanceof Error ? err.message : String(err)})`,
      fatiaoCode: FatiaoErrorCode.SEARCH_PROVIDER,
    } satisfies FetchError
  }
}

// ── Engines ──

export interface RawResult { title: string; url: string; snippet: string }

/** Decode DDG redirect hrefs (`//duckduckgo.com/l/?uddg=<encoded>`). */
function decodeUddg(raw: string): string {
  const m = raw.match(/[?&]uddg=([^&]+)/)
  if (m) {
    try {
      return decodeURIComponent(m[1])
    } catch {
      // malformed encoding — fall through to raw
    }
  }
  return raw
}

/** Strip tracking noise so RRF can dedup across engines. */
function normalizeUrl(u: string): string {
  try {
    const x = new URL(u)
    x.hash = ''
    x.search = ''
    return x.href.replace(/\/$/, '').toLowerCase()
  } catch {
    return u
  }
}

// DDG Lite — https://lite.duckduckgo.com/lite/?q=&kl= ; result links carry uddg=
async function searchDdgLite(query: string, num: number, ua: string): Promise<RawResult[]> {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}&kl=us-en`
  const { html, status } = await fetchHtml(url, ua)
  if (isBlocked(html, status)) throw { message: 'DuckDuckGo rate limit or block detected', fatiaoCode: FatiaoErrorCode.SEARCH_RATE_LIMIT, blocked: true } satisfies FetchError
  return parseEngineHtml('ddg', html, (document) => {
    const linkEls = document.querySelectorAll('a.result-link')
    const results: RawResult[] = []
    for (let i = 0; i < linkEls.length && results.length < num; i++) {
      const link = linkEls[i]
      const href = link.getAttribute('href')
      if (!href) continue
      const title = (link.textContent ?? '').trim()
      if (!title) continue
      const snippet = (link.parentElement?.querySelector('.result-snippet')?.textContent ?? '').trim()
      results.push({ title, url: decodeUddg(href), snippet })
    }
    return results
  })
}

// Bing — market pinned (mkt=en-US) so IP geolocation can't shift results/blocking
async function searchBing(query: string, num: number, ua: string): Promise<RawResult[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&mkt=en-US`
  const { html, status } = await fetchHtml(url, ua)
  if (isBlocked(html, status)) throw { message: 'Bing rate limit or block detected', fatiaoCode: FatiaoErrorCode.SEARCH_RATE_LIMIT, blocked: true } satisfies FetchError
  return parseEngineHtml('bing', html, (document) => {
    const blocks = document.querySelectorAll('li.b_algo')
    const results: RawResult[] = []
    for (let i = 0; i < blocks.length && results.length < num; i++) {
      const a = blocks[i].querySelector('h2 a')
      if (!a) continue
      const title = (a.textContent ?? '').trim()
      const href = a.getAttribute('href')
      if (!title || !href) continue
      const snippet = (blocks[i].querySelector('.b_caption p')?.textContent ?? '').trim()
      results.push({ title, url: href, snippet })
    }
    return results
  })
}

// Mojeek — privacy engine, tolerant of scraping; safe=0 keeps web results
async function searchMojeek(query: string, num: number, ua: string): Promise<RawResult[]> {
  const url = `https://www.mojeek.com/search?q=${encodeURIComponent(query)}&safe=0`
  const { html, status } = await fetchHtml(url, ua)
  if (isBlocked(html, status)) throw { message: 'Mojeek rate limit or block detected', fatiaoCode: FatiaoErrorCode.SEARCH_RATE_LIMIT, blocked: true } satisfies FetchError
  return parseEngineHtml('mojeek', html, (document) => {
    const items = document.querySelectorAll('ul.results-standard li, .results .result')
    const results: RawResult[] = []
    for (let i = 0; i < items.length && results.length < num; i++) {
      const a = items[i].querySelector('a.title, h2 a.title, h2 a') ?? items[i].querySelector('a')
      if (!a) continue
      const title = (a.textContent ?? '').trim()
      const href = a.getAttribute('href')
      if (!title || !href) continue
      const snippet = (items[i].querySelector('p.s, .description')?.textContent ?? '').trim()
      results.push({ title, url: href, snippet })
    }
    return results
  })
}

// ── Orchestration ──

type EngineFn = (query: string, num: number, ua: string) => Promise<RawResult[]>

/** Run one engine with UA rotation on block (one retry with a fresh UA). */
async function runEngine(
  name: string,
  fn: EngineFn,
  query: string,
  num: number,
): Promise<{ ok: true; results: RawResult[] } | { ok: false; error: FetchError }> {
  let ua = pickRandomUA()
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const results = await fn(query, num, ua)
      return { ok: true, results }
    } catch (err: unknown) {
      const e = err as FetchError
      if (e?.blocked && attempt === 0) {
        ua = pickRandomUA()
        continue
      }
      return { ok: false, error: e }
    }
  }
  return { ok: false, error: { message: `${name} failed`, fatiaoCode: FatiaoErrorCode.SEARCH_PROVIDER } }
}

/** Reciprocal rank fusion + URL dedup across engines. */
function mergeRrf(groups: Array<{ results: RawResult[] }>): RawResult[] {
  const scores = new Map<string, { score: number; r: RawResult }>()
  for (const { results } of groups) {
    for (const [i, r] of results.entries()) {
      const key = normalizeUrl(r.url)
      const entry = scores.get(key) ?? { score: 0, r }
      entry.score += 1 / (RRF_K + i + 1)
      scores.set(key, entry)
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).map((s) => s.r)
}

// ── Schema ──

// Accept both camelCase (numResults) and snake_case (num_results) — small models
// often emit snake_case per LLM JSON convention. Both appear in the JSON schema so
// the model can pick either; fn normalizes (no transform — z.toJSONSchema rejects it).
const SearchSchema = z.object({
  query: z.string().min(1).max(500).describe('Search query string'),
  numResults: z.number().int().min(1).max(MAX_NUM_RESULTS).optional().describe('Number of results (1-10, default 5)'),
  num_results: z.number().int().min(1).max(MAX_NUM_RESULTS).optional().describe('Number of results (alias of numResults)'),
})

type SearchArgs = z.infer<typeof SearchSchema>

// ── Tool def ──

export const WEB_SEARCH_TOOL: ToolDef = {
  name: 'web.search',
  description: 'Search the web (free multi-engine: DuckDuckGo Lite, Bing, Mojeek, no API key). Returns an array of results with title, URL, and snippet. Engines run in parallel; failures degrade to the survivors. 当需要检索最新信息/事实时使用 / Use when you need to search the web for up-to-date information or facts.',
  schema: SearchSchema,
  fn: async (args): Promise<Observation> => {
    const a = args as SearchArgs
    const numResults = a.numResults ?? a.num_results ?? DEFAULT_NUM_RESULTS

    const engines: Array<{ name: string; fn: EngineFn }> = [
      { name: 'ddg', fn: searchDdgLite },
      { name: 'bing', fn: searchBing },
      { name: 'mojeek', fn: searchMojeek },
    ]

    const settled = await Promise.allSettled(
      engines.map(async (e, i) => {
        // Stagger engine starts (150–300ms jittered per index) to avoid same-IP bursts
        const delay = i * (150 + Math.random() * 150)
        if (delay > 0) await new Promise((r) => setTimeout(r, delay))
        return runEngine(e.name, e.fn, a.query, numResults)
      }),
    )
    const good: Array<{ results: RawResult[] }> = []
    const errors: FetchError[] = []
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value.ok && s.value.results.length > 0) good.push(s.value)
      else if (s.status === 'fulfilled' && !s.value.ok) errors.push(s.value.error)
    }

    if (good.length === 0) {
      const rateLimited =
        errors.length > 0 && errors.every((e) => e.fatiaoCode === FatiaoErrorCode.SEARCH_RATE_LIMIT)
      const first = errors[0]?.message ?? 'no search engine responded'
      return {
        ok: false,
        message: rateLimited ? `All search engines rate-limited or blocked (${first})` : `Search failed: ${first}`,
        fatiaoCode: rateLimited ? FatiaoErrorCode.SEARCH_RATE_LIMIT : FatiaoErrorCode.SEARCH_PROVIDER,
      }
    }

    const results = mergeRrf(good).slice(0, numResults)
    if (results.length === 0) {
      return {
        ok: false,
        message: 'Failed to parse search results from all engines',
        fatiaoCode: FatiaoErrorCode.SEARCH_PROVIDER,
      }
    }
    return { ok: true, value: { query: a.query, results } }
  },
}
