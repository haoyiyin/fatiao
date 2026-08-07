import { z } from 'zod'
import * as dns from 'node:dns'
import { FatiaoErrorCode } from '@fatiao/shared'
import { WEB_SEARCH_TOOL } from './webSearch'
import type { Observation, ToolDef } from './types'

// ── Constants ──

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 // 2 MB
const DEFAULT_TIMEOUT_MS = 30_000 // 30 s
const MAX_REDIRECTS = 10
const MAX_CHUNK_WAIT_MS = 60_000 // 60 s total body read

// ── SSRF guard: IPv4 ──

const IPV4_PRIVATE_CIDRS = [
  { prefix: 0x0a000000, mask: 0xff000000 },   // 10.0.0.0/8
  { prefix: 0xac100000, mask: 0xfff00000 },   // 172.16.0.0/12
  { prefix: 0xc0a80000, mask: 0xffff0000 },   // 192.168.0.0/16
  { prefix: 0x7f000000, mask: 0xff000000 },   // 127.0.0.0/8
  { prefix: 0xa9fe0000, mask: 0xffff0000 },   // 169.254.0.0/16
]

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    const v = parseInt(p, 10)
    if (isNaN(v) || v < 0 || v > 255) return null
    n = (n << 8) | v
  }
  return n >>> 0
}

function isPrivateIPv4(ip: string): boolean {
  const n = ipv4ToNumber(ip)
  if (n === null) return false
  // 0.0.0.0/8 (including 0.0.0.0) — unsigned compare (JS bitwise ops are signed 32-bit)
  if (((n & 0xff000000) >>> 0) === 0) return true
  for (const cidr of IPV4_PRIVATE_CIDRS) {
    // >>> 0: CIDRs with bit 31 set (172.16/12, 192.168/16, 169.254/16) are negative as signed ints
    if (((n & cidr.mask) >>> 0) === cidr.prefix) return true
  }
  return false
}

// ── SSRF guard: IPv6 ──

/**
 * Extract the embedded IPv4 from IPv4-mapped/translated IPv6 (WHATWG URL
 * canonicalizes ALL mapped forms to hex, e.g. `[::ffff:127.0.0.1]` →
 * `[::ffff:7f00:1]`). Returns dotted-decimal or null if not a mapped form.
 */
function embeddedV4FromIpv6(ip: string): string | null {
  const lower = ip.toLowerCase()
  const idx = lower.lastIndexOf('ffff:')
  if (idx < 0) return null
  let tail = lower.slice(idx + 5)
  // IPv4-translated form: ::ffff:0:<v4> (also canonicalized to hex)
  if (tail.startsWith('0:')) tail = tail.slice(2)
  if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) return tail
  const parts = tail.split(':')
  if (
    parts.length === 2 &&
    /^[0-9a-f]{1,4}$/.test(parts[0]) &&
    /^[0-9a-f]{1,4}$/.test(parts[1])
  ) {
    const n = ((parseInt(parts[0], 16) << 16) | parseInt(parts[1], 16)) >>> 0
    return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`
  }
  return null
}

function isPrivateIPv6(ip: string): boolean {
  // Unspecified address
  if (ip === '::') return true
  // IPv4-mapped / IPv4-translated forms — embedded v4 must be re-checked
  const mapped = embeddedV4FromIpv6(ip)
  if (mapped) return isPrivateIPv4(mapped)
  // ::1
  if (ip === '::1') return true
  // fc00::/7 (ULA)
  if (/^fc/i.test(ip)) return true
  if (/^fd/i.test(ip)) return true
  // fe80::/10 (link-local)
  if (/^fe[89ab]/i.test(ip)) return true
  return false
}

function isPrivateIp(ip: string): boolean {
  // Normalize IPv6-mapped IPv4: ::ffff:1.2.3.4 → 1.2.3.4
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (mapped) return isPrivateIPv4(mapped[1])

  if (ip.includes('.')) return isPrivateIPv4(ip)
  return isPrivateIPv6(ip)
}

// ── SSRF guard: URL validation ──

export function assertSafeUrl(raw: string): { ok: true; url: URL } | { ok: false; message: string; fatiaoCode: string } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, message: `Invalid URL: ${raw}`, fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
  }

  // Only HTTPS
  if (url.protocol !== 'https:') {
    return { ok: false, message: `Only HTTPS URLs are allowed, got: ${url.protocol}`, fatiaoCode: FatiaoErrorCode.FETCH_SSRF }
  }

  const hostname = url.hostname

  // Reject empty hostname
  if (!hostname) {
    return { ok: false, message: 'URL has no hostname', fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
  }

  // Reject raw IPv4 or IPv6 literal that is private
  if (hostname.includes('.')) {
    // Could be IPv4 literal or hostname
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
      if (isPrivateIPv4(hostname)) {
        return { ok: false, message: `URL resolves to private address: ${hostname}`, fatiaoCode: FatiaoErrorCode.FETCH_SSRF }
      }
    }
  } else if (hostname.startsWith('[') && hostname.endsWith(']')) {
    // IPv6 literal
    const ip = hostname.slice(1, -1)
    if (isPrivateIPv6(ip)) {
      return { ok: false, message: `URL resolves to private address: ${hostname}`, fatiaoCode: FatiaoErrorCode.FETCH_SSRF }
    }
  }

  return { ok: true, url }
}

// ── DNS-rebind protection: resolve hostname and check resolved IPs ──

function dnsLookup(hostname: string): Promise<string[]> {
  return new Promise((resolve) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addresses) => {
      if (err || !addresses || addresses.length === 0) {
        resolve([])
        return
      }
      resolve(addresses.map((a) => a.address))
    })
  })
}

export async function assertResolvedIp(
  hostname: string,
): Promise<{ ok: true } | { ok: false; message: string; fatiaoCode: string }> {
  // Skip DNS for IP literals (already checked in assertSafeUrl)
  const isIpLiteral =
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
    (hostname.startsWith('[') && hostname.endsWith(']'))

  if (isIpLiteral) return { ok: true }

  const ips = await dnsLookup(hostname)
  if (ips.length === 0) {
    return { ok: false, message: `DNS resolution failed for: ${hostname}`, fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
  }

  for (const ip of ips) {
    if (isPrivateIp(ip)) {
      return {
        ok: false,
        message: `Hostname ${hostname} resolved to private IP: ${ip}`,
        fatiaoCode: FatiaoErrorCode.FETCH_SSRF,
      }
    }
  }

  return { ok: true }
}

// ── HTML → Markdown via readability + turndown + linkedom ──

async function htmlToMarkdown(html: string, baseUrl: string): Promise<{ markdown: string; title: string }> {
  // Dynamic imports to avoid loading until actually needed
  const { parseHTML } = await import('linkedom')
  const { isProbablyReaderable, Readability } = await import('@mozilla/readability')
  const TurndownService = (await import('turndown')).default

  const { document } = parseHTML(html)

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
}

async function fetchWithRedirects(
  initialUrl: URL,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<FetchResult> {
  let currentUrl = initialUrl
  let redirects = 0

  while (true) {
    const controller = new AbortController()
    const linkedSignal = AbortSignal.any([signal, controller.signal])

    const timeout = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs)

    let resp: Response
    try {
      resp = await fetch(currentUrl.href, {
        signal: linkedSignal,
        redirect: 'manual', // we handle redirects ourselves
        headers: {
          'User-Agent': 'Fatiao/1.0',
          'Accept': 'text/html,application/xhtml+xml,text/plain',
        },
      })
    } catch (err: unknown) {
      clearTimeout(timeout)
      const msg = err instanceof Error ? err.message : String(err)
      const code =
        linkedSignal.aborted && !signal.aborted
          ? FatiaoErrorCode.FETCH_TIMEOUT
          : FatiaoErrorCode.FETCH_NETWORK
      throw { message: msg, fatiaoCode: code }
    }
    clearTimeout(timeout)

    // Handle redirects
    const location = resp.headers.get('location')
    if (
      location &&
      (resp.status === 301 || resp.status === 302 || resp.status === 303 ||
       resp.status === 307 || resp.status === 308)
    ) {
      redirects++
      if (redirects > MAX_REDIRECTS) {
        throw { message: 'Too many redirects', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
      }

      // Resolve redirect URL
      let nextUrl: URL
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        throw { message: `Invalid redirect location: ${location}`, fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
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
          throw { message: `Response body exceeds ${maxBytes} bytes`, fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      clearTimeout(bodyTimeout)
    }

    return {
      ok: resp.ok,
      status: resp.status,
      body: Buffer.concat(chunks),
      finalUrl: currentUrl.href,
      contentType,
    }
  }
}

// ── Tool def ──

const FetchSchema = z.object({
  url: z.string().min(1).describe('HTTPS URL to fetch'),
  maxBytes: z.number().int().min(1).max(DEFAULT_MAX_BYTES).optional().default(DEFAULT_MAX_BYTES).describe('Max body size in bytes (default 2MB)'),
  timeoutMs: z.number().int().min(1000).max(30000).optional().default(DEFAULT_TIMEOUT_MS).describe('Request timeout in ms (1-30s, default 30s)'),
})

type FetchArgs = z.infer<typeof FetchSchema>

export const WEB_FETCH_TOOL: ToolDef = {
  name: 'web.fetch',
  description: 'Fetch an HTTPS URL and return its content as Markdown. Use this to read web pages.',
  schema: FetchSchema,
  fn: async (args): Promise<Observation> => {
    const a = args as FetchArgs

    // 1. SSRF guard: URL validation
    const safe = assertSafeUrl(a.url)
    if (!safe.ok) return safe

    // 2. DNS-rebind protection: resolve hostname
    const dnsOk = await assertResolvedIp(safe.url.hostname)
    if (!dnsOk.ok) return dnsOk

    // 3. Fetch with redirect following (re-validates SSRF per redirect)
    const controller = new AbortController()

    try {
      const result = await fetchWithRedirects(
        safe.url,
        a.maxBytes,
        a.timeoutMs,
        controller.signal,
      )

      // 4. Convert HTML to Markdown
      const html = result.body.toString('utf-8')
      const { markdown, title } = await htmlToMarkdown(html, result.finalUrl)

      return {
        ok: true,
        value: {
          markdown,
          title,
          url: result.finalUrl,
          contentType: result.contentType,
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
