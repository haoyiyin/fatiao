/**
 * Shared browser-like header builder + in-memory CookieJar for web fetching.
 * Memory only — no disk persistence. Cookie values are never logged.
 */

// ── Header builder ──

/**
 * Build a fixed-set browser-like header record in insertion order.
 * Undici preserves plain-object insertion order on HTTP/1.1 (confirmed Node 22).
 * Does NOT include sec-ch-ua (mismatched version vs UA is worse than none — planner decision).
 */
export function buildHeaders(ua: string): Record<string, string> {
  return {
    'User-Agent': ua,
    'Accept': 'text/html,application/xhtml+xml,text/plain',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  }
}

// ── Cookie entry ──

interface CookieEntry {
  name: string
  value: string
  domain: string // lowercased, no leading dot
  path: string
}

// ── In-memory CookieJar ──

const MAX_COOKIES = 100

export class CookieJar {
  private cookies = new Map<string, CookieEntry>()

  /**
   * Read Set-Cookie headers from a response and store parsed cookies.
   * Caps the jar at MAX_COOKIES (drops oldest via insertion order → LRU-ish).
   * Does NOT log cookie values.
   */
  store(respHeaders: Headers, url: URL): void {
    const setCookies: string[] =
      typeof respHeaders.getSetCookie === 'function'
        ? respHeaders.getSetCookie()
        : this._fallbackGetSetCookie(respHeaders)

    for (const sc of setCookies) {
      const entry = this._parse(sc, url)
      if (!entry) continue

      // Key by domain + name + path for dedup
      const key = `${entry.domain}|${entry.name}|${entry.path}`
      // Remove old entry if it exists (so re-insert moves to end → LRU-ish)
      this.cookies.delete(key)

      if (this.cookies.size >= MAX_COOKIES) {
        // Drop oldest (first inserted key in Map iteration order)
        const oldest = this.cookies.keys().next().value
        if (oldest !== undefined) this.cookies.delete(oldest)
      }
      this.cookies.set(key, entry)
    }
  }

  /**
   * Build Cookie header value for a URL.
   * Returns empty string if no stored cookies match the hostname.
   */
  cookieHeader(url: URL): string {
    const host = url.hostname.toLowerCase()
    const pairs: string[] = []
    for (const entry of this.cookies.values()) {
      if (this._domainMatch(entry.domain, host)) {
        pairs.push(`${entry.name}=${entry.value}`)
      }
    }
    return pairs.join('; ')
  }

  /** For testing: number of stored cookies. */
  get size(): number {
    return this.cookies.size
  }

  // ── Private helpers ──

  private _fallbackGetSetCookie(headers: Headers): string[] {
    const raw = headers.get('set-cookie')
    return raw ? [raw] : []
  }

  private _parse(setCookie: string, url: URL): CookieEntry | null {
    const parts = setCookie.split(';')
    const first = parts[0]?.trim()
    if (!first) return null

    const eqIdx = first.indexOf('=')
    if (eqIdx <= 0) return null // no name or empty value

    const name = first.slice(0, eqIdx).trim()
    const value = first.slice(eqIdx + 1).trim()

    // Parse attributes
    let domain = ''
    let path = '/'

    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim()
      const attrEq = attr.indexOf('=')
      if (attrEq === -1) {
        // flag-only attribute: Secure, HttpOnly — ignore for storage decisions
        continue
      }
      const attrName = attr.slice(0, attrEq).trim().toLowerCase()
      const attrVal = attr.slice(attrEq + 1).trim()

      if (attrName === 'domain') {
        domain = attrVal.replace(/^\./, '').toLowerCase()
      } else if (attrName === 'path') {
        path = attrVal || '/'
      }
    }

    if (!domain) {
      domain = url.hostname.toLowerCase()
    }

    // RFC 6265 host-domain-match guard: a page may only set cookies for its own
    // host or a parent suffix. Reject single-label domains (com/net/org would
    // otherwise match every .com host). ponytail: a 2-label public suffix such as
    // co.uk would need a PSL list (tldts dep) — accepted residual for Stage-1.
    if (domain.split('.').length < 2) return null
    const host = url.hostname.toLowerCase()
    if (host !== domain && !host.endsWith('.' + domain)) {
      return null
    }

    return { name, value, domain, path }
  }

  private _domainMatch(cookieDomain: string, host: string): boolean {
    if (host === cookieDomain) return true
    if (host.endsWith('.' + cookieDomain)) return true
    return false
  }
}

/** Shared singleton CookieJar for the process lifetime. */
export const webCookieJar = new CookieJar()
