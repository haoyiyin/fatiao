import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import { WEB_SEARCH_TOOL, pickRandomUA } from './webSearch'
import { assertSafeUrl, assertResolvedIp } from './urlGuard'
import { fetchWithBrowser } from './browserFetch'
import { buildFetchReceipt, contentIsEmpty, EMPTY_CONTENT_MESSAGE } from './fetchReceipt'
import { buildHeaders, webCookieJar } from './webSession'
import type { Observation, ToolDef } from './types'

// ── Constants ──

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 // 2 MB
const DEFAULT_TIMEOUT_MS = 30_000 // 30 s
const MAX_REDIRECTS = 10
const MAX_CHUNK_WAIT_MS = 60_000 // 60 s total body read

/**
 * F15: a successful fetch with no readable text is a FAILURE, not an empty success.
 * Returning `ok:true` with an empty body is what let the model fill the gap from
 * memory — the deck looked sourced while being invented. The message carries the
 * instruction (and the URL) so the model can retry or report honestly.
 */
function emptyBody(url: string): Observation {
  return {
    ok: false,
    message: `${EMPTY_CONTENT_MESSAGE}（url=${url}）`,
    fatiaoCode: FatiaoErrorCode.FETCH_EMPTY,
  }
}

// ── HTML → Markdown via readability + turndown + linkedom ──

async function htmlToMarkdown(html: string, baseUrl: string): Promise<{ markdown: string; title: string }> {
  // Dynamic imports to avoid loading until actually needed
  let parseHTML: (h: string) => { document: Document }
  try {
    ;({ parseHTML } = await import('linkedom'))
  } catch (err) {
    throw {
      message: `HTML parser unavailable: ${err instanceof Error ? err.message : String(err)}`,
      fatiaoCode: FatiaoErrorCode.FETCH_NETWORK,
    } satisfies FetchError
  }
  const { isProbablyReaderable, Readability } = await import('@mozilla/readability')
  const TurndownService = (await import('turndown')).default

  const { document } = parseHTML(html)
  if (!document?.documentElement || !document.body) return { markdown: '', title: '' }

  const title = document.title || ''

  let content = ''
  if (isProbablyReaderable(document)) {
    const reader = new Readability(document)
    const parsed = reader.parse()
    content = parsed?.content ?? ''
  }

  if (!content) {
    // Fallback: use body
    content = document.body?.innerHTML ?? html
  }

  // Re-parse extracted content into a fresh document for turndown
  const { document: doc2 } = parseHTML(`<html><body>${content}</body></html>`)
  if (!doc2?.body && !doc2?.documentElement) return { markdown: '', title }

  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
  })

  let markdown = td.turndown(doc2.body ?? doc2.documentElement)

  // Strip excessive blank lines
  markdown = markdown.replace(/\n{4,}/g, '\n\n\n').trim()

  return { markdown, title }
}

// ── Manual redirect-following fetch ──

interface FetchResult {
  ok: boolean
  status: number
  body: Buffer
  finalUrl: string
  contentType: string
  statusText: string
}

type FetchError = { message: string; fatiaoCode: string }

async function fetchWithRedirects(
  initialUrl: URL,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
  ua: string,
): Promise<FetchResult> {
  let currentUrl = initialUrl
  let redirects = 0

  // Base headers for the whole redirect chain
  const baseHeaders = buildHeaders(ua)

  while (true) {
    const controller = new AbortController()
    const linkedSignal = AbortSignal.any([signal, controller.signal])

    const timeout = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs)

    let resp: Response
    try {
      // Merge base headers + any stored cookies for this hop
      const headers: Record<string, string> = { ...baseHeaders }
      const cookieStr = webCookieJar.cookieHeader(currentUrl)
      if (cookieStr) headers['Cookie'] = cookieStr

      resp = await fetch(currentUrl.href, {
        signal: linkedSignal,
        redirect: 'manual', // we handle redirects ourselves
        headers,
      })
    } catch (err: unknown) {
      clearTimeout(timeout)
      const msg = err instanceof Error ? err.message : String(err)
      const code =
        linkedSignal.aborted && !signal.aborted
          ? FatiaoErrorCode.FETCH_TIMEOUT
          : FatiaoErrorCode.FETCH_NETWORK
      throw { message: msg, fatiaoCode: code } satisfies FetchError
    }
    clearTimeout(timeout)

    // Store cookies from this response (every hop, including redirects)
    webCookieJar.store(resp.headers, currentUrl)

    // Handle redirects
    const location = resp.headers.get('location')
    if (
      location &&
      (resp.status === 301 || resp.status === 302 || resp.status === 303 ||
       resp.status === 307 || resp.status === 308)
    ) {
      redirects++
      if (redirects > MAX_REDIRECTS) {
        throw { message: 'Too many redirects', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK } satisfies FetchError
      }

      // Resolve redirect URL
      let nextUrl: URL
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        throw { message: `Invalid redirect location: ${location}`, fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL } satisfies FetchError
      }

      // Re-validate SSRF for redirect target
      const safe = assertSafeUrl(nextUrl.href)
      if (!safe.ok) throw safe

      const dnsCheck = await assertResolvedIp(nextUrl.hostname)
      if (!dnsCheck.ok) throw dnsCheck

      currentUrl = nextUrl
      continue
    }

    // Not a redirect — read body
    const contentType = resp.headers.get('content-type') ?? 'unknown'

    // Read body up to maxBytes
    const reader = resp.body?.getReader()
    if (!reader) {
      return {
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        body: Buffer.alloc(0),
        finalUrl: currentUrl.href,
        contentType,
      }
    }

    const chunks: Buffer[] = []
    let total = 0
    const bodyTimeout = setTimeout(() => controller.abort(new Error('Body read timed out')), MAX_CHUNK_WAIT_MS)

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.length
        if (total > maxBytes) {
          reader.cancel()
          throw { message: `Response body exceeds ${maxBytes} bytes`, fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE } satisfies FetchError
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      clearTimeout(bodyTimeout)
    }

    return {
      ok: resp.ok,
      status: resp.status,
      statusText: resp.statusText,
      body: Buffer.concat(chunks),
      finalUrl: currentUrl.href,
      contentType,
    }
  }
}

// ── Tiered retry wrapper ──

const MAX_ATTEMPTS = 3

/**
 * Retry fetchWithRedirects up to MAX_ATTEMPTS times with exponential backoff.
 * Retries on: network/timeout errors AND 403/429/5xx results.
 * Each attempt uses a fresh random UA.
 */
async function fetchWithRetry(
  url: URL,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<FetchResult> {
  let lastErr: FetchError | null = null
  let lastResult: FetchResult | null = null

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal.aborted) {
      throw { message: 'Aborted', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK } satisfies FetchError
    }

    const ua = pickRandomUA()

    try {
      const result = await fetchWithRedirects(url, maxBytes, timeoutMs, signal, ua)

      // Success status — return immediately
      if (result.ok) return result

      // Non-success: retry on 403/429/5xx; pass through 4xx client errors (except 429)
      if (
        result.status === 403 ||
        result.status === 429 ||
        result.status >= 500
      ) {
        lastResult = result
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(backoffMs(attempt))
        }
        continue
      }

      // Other 4xx — do not retry, return as-is
      return result
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'fatiaoCode' in err) {
        const fe = err as FetchError
        // Only retry on network/timeout errors
        if (
          fe.fatiaoCode === FatiaoErrorCode.FETCH_NETWORK ||
          fe.fatiaoCode === FatiaoErrorCode.FETCH_TIMEOUT
        ) {
          lastErr = fe
          if (attempt < MAX_ATTEMPTS - 1) {
            await sleep(backoffMs(attempt))
          }
          continue
        }
        throw fe
      }
      throw err
    }
  }

  // All attempts exhausted — a final blocked/4xx result (403/429/5xx) is more useful
  // than an earlier network error: let fn decide browser-fallback vs error.
  if (lastResult) return lastResult
  if (lastErr) throw lastErr
  throw { message: 'Fetch failed', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK } satisfies FetchError
}

function backoffMs(attempt: number): number {
  return Math.min(300 * 2 ** attempt, 1500) + Math.random() * 200
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── Anti-bot detection (triggers the browser fallback) ──

export function classifyFetchBodyError(
  status: number,
  statusText: string,
  markdown: string,
  isChallenge = false,
): { message: string; fatiaoCode: string } | null {
  if (status >= 400 && !isChallenge) {
    return { message: `HTTP ${status} ${statusText}`.trim(), fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
  }
  if (contentIsEmpty(markdown)) {
    return { message: EMPTY_CONTENT_MESSAGE, fatiaoCode: FatiaoErrorCode.FETCH_EMPTY }
  }
  return null
}

export function looksBlocked(html: string, status: number): boolean {
  if (status === 403 || status === 429 || status >= 500) return true
  const lower = html.toLowerCase()
  return (
    lower.includes('challenge-platform') ||
    lower.includes('just a moment') ||
    lower.includes('cf-chl') ||
    lower.includes('captcha') ||
    lower.includes('access denied') ||
    lower.includes('unusual traffic') ||
    lower.includes('are you a robot')
  )
}

// ── Tool def ──

const FetchSchema = z.object({
  url: z.string().min(1).describe('HTTPS URL to fetch'),
  // maxBytes fixed at DEFAULT_MAX_BYTES (2MB) — not agent-tunable; models abused small caps → hard fail + circuit open
  timeoutMs: z.number().int().min(1000).max(30000).optional().default(DEFAULT_TIMEOUT_MS).describe('Request timeout in ms (1-30s, default 30s)'),
})

type FetchArgs = z.infer<typeof FetchSchema>

export const WEB_FETCH_TOOL: ToolDef = {
  name: 'web.fetch',
  description: 'Fetch an HTTPS URL and return its content as Markdown. Use this to read web pages. Falls back to a hidden browser render when the site blocks plain HTTP requests. 当需要抓取并阅读某个网页内容时使用 / Use when you need to fetch and read the content of a web page.',
  schema: FetchSchema,
  fn: async (args): Promise<Observation> => {
    const a = args as FetchArgs

    // 1. SSRF guard: URL validation
    const safe = assertSafeUrl(a.url)
    if (!safe.ok) return safe

    // 2. DNS-rebind protection: resolve hostname
    const dnsOk = await assertResolvedIp(safe.url.hostname)
    if (!dnsOk.ok) return dnsOk

    // 3. Fetch with redirect following + tiered retry (re-validates SSRF per redirect)
    const controller = new AbortController()

    try {
      const result = await fetchWithRetry(
        safe.url,
        DEFAULT_MAX_BYTES,
        a.timeoutMs,
        controller.signal,
      )

      // 4. Anti-bot: plain fetch blocked/rate-limited/challenged → hidden-browser fallback
      const rawHtml = result.body.toString('utf-8')
      if (looksBlocked(rawHtml, result.status)) {
        const b = await fetchWithBrowser(safe.url.href, a.timeoutMs)
        if (b.html.length > DEFAULT_MAX_BYTES) {
          return { ok: false, message: `Response body exceeds ${DEFAULT_MAX_BYTES} bytes`, fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
        }
        const { markdown, title } = await htmlToMarkdown(b.html, b.finalUrl)
        if (contentIsEmpty(markdown)) return emptyBody(b.finalUrl)
        return {
          ok: true,
          value: {
            markdown,
            title,
            url: b.finalUrl,
            contentType: 'text/html',
            effective: buildFetchReceipt(b.finalUrl, a.timeoutMs, DEFAULT_MAX_BYTES, MAX_REDIRECTS, 'browser'),
          },
        }
      }

      // 5. HTTP errors are not page content. Challenge fallback above stays first.
      if (result.status >= 400) {
        const error = classifyFetchBodyError(result.status, result.statusText, '', true)!
        return { ok: false, message: error.message, fatiaoCode: error.fatiaoCode }
      }

      // 6. Convert successful HTML to Markdown
      const html = rawHtml
      const { markdown, title } = await htmlToMarkdown(html, result.finalUrl)
      if (contentIsEmpty(markdown)) return emptyBody(result.finalUrl)

      return {
        ok: true,
        value: {
          markdown,
          title,
          url: result.finalUrl,
          contentType: result.contentType,
          // F15 receipt: the parameters that actually took effect (the schema
          // default for timeoutMs, the fixed maxBytes ceiling, the redirect budget,
          // and which path served the body) — so the model never has to guess.
          effective: buildFetchReceipt(result.finalUrl, a.timeoutMs, DEFAULT_MAX_BYTES, MAX_REDIRECTS, 'http'),
        },
      }
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'fatiaoCode' in err) {
        const e = err as { message: string; fatiaoCode: string }
        return { ok: false, message: e.message, fatiaoCode: e.fatiaoCode }
      }
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, message: msg, fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
    } finally {
      controller.abort()
    }
  },
}

export { WEB_SEARCH_TOOL } from './webSearch'

export const WEB_TOOL_NAMES = [WEB_FETCH_TOOL.name, WEB_SEARCH_TOOL.name]
