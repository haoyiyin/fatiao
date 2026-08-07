import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import type { Observation, ToolDef } from './types'

// ── Selectors (centralized — DDG HTML layout is fragile; update if DDG changes markup) ──
// Current DDG HTML variant: https://html.duckduckgo.com/html/
const SEL_RESULT_LINK = 'a.result__a'
const SEL_RESULT_SNIPPET = '.result__snippet'
const SEL_NO_RESULTS = '.no-results'

const DDG_BASE = 'https://html.duckduckgo.com/html/'
const DEFAULT_NUM_RESULTS = 5
const MAX_NUM_RESULTS = 10
const SEARCH_TIMEOUT_MS = 15_000 // 15 s
const MAX_SEARCH_BODY = 2 * 1024 * 1024 // 2 MB cap — fixed trusted host, but defend vs proxied/compromised response

/** Bounded body read (mirror webTools.ts chunked cap). */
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

// ── Browser-ish UA: DDG rejects bare Node fetch without a UA ──
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

// ── Helpers ──

/** Extract the real URL from a DDG `uddg=` redirect param. */
function decodeUddg(raw: string): string {
  // DDG result hrefs are protocol-relative: //duckduckgo.com/l/?uddg=<encoded>
  // new URL() without a base throws, so extract the param manually.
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

/** Detect a DDG block / captcha / rate-limit page from the returned HTML. */
function isDdgBlocked(html: string, status: number): boolean {
  if (status === 429 || status === 403) return true
  const lower = html.toLowerCase()
  return lower.includes('unusual traffic') || lower.includes('anomaly') || lower.includes('captcha')
}

// ── Schema ──

const SearchSchema = z.object({
  query: z.string().min(1).max(500).describe('Search query string'),
  numResults: z.number().int().min(1).max(MAX_NUM_RESULTS).optional().default(DEFAULT_NUM_RESULTS).describe('Number of results (1-10, default 5)'),
})

type SearchArgs = z.infer<typeof SearchSchema>

// ── Tool def ──

export const WEB_SEARCH_TOOL: ToolDef = {
  name: 'web.search',
  description: 'Search the web using DuckDuckGo (free, no API key). Returns an array of results with title, URL, and snippet.',
  schema: SearchSchema,
  fn: async (args) => {
    const a = args as SearchArgs

    const url = `${DDG_BASE}?q=${encodeURIComponent(a.query)}`

    let resp: Response
    try {
      resp = await fetch(url, {
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
        headers: {
          'User-Agent': UA,
          'Accept': 'text/html,application/xhtml+xml',
        },
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      // AbortSignal.timeout rejects with DOMException "TimeoutError"
      const code = (err instanceof DOMException && err.name === 'TimeoutError')
        ? FatiaoErrorCode.FETCH_TIMEOUT
        : FatiaoErrorCode.FETCH_NETWORK
      return { ok: false, message: msg, fatiaoCode: code }
    }

    let html: string
    try {
      html = await readCapped(resp)
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'fatiaoCode' in err) {
        const e = err as { message: string; fatiaoCode: string }
        return { ok: false, message: e.message, fatiaoCode: e.fatiaoCode }
      }
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        fatiaoCode: FatiaoErrorCode.FETCH_NETWORK,
      }
    }

    // Rate-limit / block detection
    if (isDdgBlocked(html, resp.status)) {
      return {
        ok: false,
        message: 'DuckDuckGo rate limit or block detected',
        fatiaoCode: FatiaoErrorCode.SEARCH_RATE_LIMIT,
      }
    }

    // Parse HTML with linkedom (already a dependency via webTools.ts)
    const { parseHTML } = await import('linkedom')
    const { document } = parseHTML(html)

    // Check for explicit "no results" marker
    const noResultsEl = document.querySelector(SEL_NO_RESULTS)
    if (noResultsEl) {
      return {
        ok: true,
        value: { query: a.query, results: [] },
      }
    }

    const linkEls = document.querySelectorAll(SEL_RESULT_LINK)

    const results: { title: string; url: string; snippet: string }[] = []

    for (let i = 0; i < linkEls.length && results.length < a.numResults; i++) {
      const link = linkEls[i]
      const href = link.getAttribute('href')
      if (!href) continue

      const title = (link.textContent ?? '').trim()
      if (!title) continue

      const url = decodeUddg(href)

      // Find sibling snippet: walk up to parent result container, then find snippet
      const container = link.closest('.result') ?? link.parentElement?.parentElement
      let snippet = ''
      if (container) {
        const snippetEl = container.querySelector(SEL_RESULT_SNIPPET)
        if (snippetEl) {
          snippet = (snippetEl.textContent ?? '').trim()
        }
      } else {
        // Fallback: try next sibling element that is a snippet
        const next = link.parentElement?.querySelector(SEL_RESULT_SNIPPET)
        if (next) {
          snippet = (next.textContent ?? '').trim()
        }
      }

      results.push({ title, url, snippet })
    }

    if (results.length === 0) {
      return {
        ok: false,
        message: 'Failed to parse search results from DuckDuckGo response',
        fatiaoCode: FatiaoErrorCode.SEARCH_PROVIDER,
      }
    }

    return {
      ok: true,
      value: { query: a.query, results },
    }
  },
}
