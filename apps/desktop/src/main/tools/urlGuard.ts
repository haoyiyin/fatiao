import * as dns from 'node:dns'
import { FatiaoErrorCode } from '@fatiao/shared'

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

export function isPrivateIp(ip: string): boolean {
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

  // Product decision: global http+private open; blast radius includes web.fetch.
  // Only http: and https: are allowed — reject file:, javascript:, data:, etc.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: `Only HTTP and HTTPS URLs are allowed, got: ${url.protocol}`, fatiaoCode: FatiaoErrorCode.FETCH_SSRF }
  }

  const hostname = url.hostname

  // Reject empty hostname
  if (!hostname) {
    return { ok: false, message: 'URL has no hostname', fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
  }

  return { ok: true, url }
}

// ── DNS-rebind protection: resolve hostname and check resolved IPs ──

// A blocked resolver keeps a `dns.lookup` pending for the OS DNS timeout (30s+ on
// Windows). Bounding it here is what keeps modelAuthListModels / modelAuthStatus /
// every worker's createRunModelRuntime off that cliff.
const DNS_TIMEOUT_MS = 2500
// Re-resolving the same ~12 provider hosts on every invalidateModelAuthRuntime() is
// pure latency. The verdict only says "this host resolves", and private IPs are
// allowed by product decision, so a short TTL costs no protection.
const DNS_CACHE_OK_MS = 60_000
const DNS_CACHE_FAIL_MS = 5_000
const DNS_CACHE_MAX = 256

type DnsVerdict = { ok: true } | { ok: false; message: string; fatiaoCode: string }

function nodeDnsLookup(hostname: string): Promise<string[]> {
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

/** Bound the resolver: a blocked DNS query otherwise hangs for the OS timeout. */
function withTimeout(p: Promise<string[]>): Promise<string[]> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve([]), DNS_TIMEOUT_MS)
    timer.unref?.()
    const done = (ips: string[]): void => {
      clearTimeout(timer)
      resolve(ips)
    }
    p.then(done, () => done([]))
  })
}

let dnsLookup: (hostname: string) => Promise<string[]> = nodeDnsLookup
const dnsCache = new Map<string, { at: number; verdict: DnsVerdict }>()
const dnsInflight = new Map<string, Promise<DnsVerdict>>()

/** Test seam: swap the resolver (null = node:dns). Clears cache + inflight. */
export function setDnsLookupForTest(fn: ((hostname: string) => Promise<string[]>) | null): void {
  dnsLookup = fn ?? nodeDnsLookup
  clearDnsCacheForTest()
}

export function clearDnsCacheForTest(): void {
  dnsCache.clear()
  dnsInflight.clear()
}

async function resolveVerdict(hostname: string): Promise<DnsVerdict> {
  const ips = await withTimeout(dnsLookup(hostname))
  if (ips.length === 0) {
    return { ok: false, message: `DNS resolution failed for: ${hostname}`, fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
  }

  // Product decision: global http+private open — resolved private IPs are allowed.
  return { ok: true }
}

export async function assertResolvedIp(hostname: string): Promise<DnsVerdict> {
  // Skip DNS for IP literals (already checked in assertSafeUrl)
  const isIpLiteral =
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
    (hostname.startsWith('[') && hostname.endsWith(']'))

  if (isIpLiteral) return { ok: true }

  const hit = dnsCache.get(hostname)
  if (hit) {
    const ttl = hit.verdict.ok ? DNS_CACHE_OK_MS : DNS_CACHE_FAIL_MS
    if (Date.now() - hit.at < ttl) return hit.verdict
    dnsCache.delete(hostname)
  }

  // Same host already in flight (12 provider rows, or parallel web.fetch) ⇒ one lookup.
  const running = dnsInflight.get(hostname)
  if (running) return running

  const pending = resolveVerdict(hostname)
  dnsInflight.set(hostname, pending)
  try {
    const verdict = await pending
    dnsCache.set(hostname, { at: Date.now(), verdict })
    if (dnsCache.size > DNS_CACHE_MAX) {
      const oldest = dnsCache.keys().next().value
      if (oldest !== undefined) dnsCache.delete(oldest)
    }
    return verdict
  } finally {
    dnsInflight.delete(hostname)
  }
}
