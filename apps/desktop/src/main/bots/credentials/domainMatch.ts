// bots/credentials/domainMatch.ts — strict domain allowlist rules for bot credentials.
//
// Rules are either an exact hostname (`api.example.com`, `localhost`,
// `127.0.0.1`, `[::1]`) or a subdomain wildcard (`*.example.com`). Matching is
// suffix-safe: `evil-example.com` never matches `example.com` or `*.example.com`,
// and userinfo spoofing (`https://example.com@evil.com`) is rejected before the
// hostname is ever compared. HTTP is allowed ONLY for an explicit localhost rule;
// every other scheme/URL must be HTTPS.

/** True for loopback hostnames in both URL and bare forms. */
export function isLocalhostHostname(host: string): boolean {
  if (typeof host !== 'string') return false
  const value = host.trim().toLowerCase()
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value === '[::1]'
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

function isValidHostname(host: string): boolean {
  if (!host || host.length > 253) return false
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']')) return false
    const inner = host.slice(1, -1)
    return inner.includes(':') && /^[0-9a-f:.]+$/.test(inner)
  }
  const labels = host.split('.')
  if (labels.length === 0) return false
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false
    if (!LABEL_RE.test(label)) return false
  }
  return true
}

/**
 * Normalize one allowlist rule, or return null when it is not a valid rule.
 * Rejects schemes, ports, paths, whitespace, bare `*` and nested wildcards.
 */
export function normalizeDomainRule(raw: string): string | null {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (!value) return null
  if (/\s/.test(value)) return null
  if (value === '::1') return '[::1]'
  if (value.startsWith('[')) {
    value = value.toLowerCase()
    if (!/^\[[0-9a-f:.]+\]$/.test(value) || !value.includes(':')) return null
    return isValidHostname(value) ? value : null
  }
  value = value.toLowerCase()
  if (value.endsWith('.')) value = value.slice(0, -1)
  if (!value || value.endsWith('.')) return null
  if (value.includes('://')) return null
  if (/[/?#@\\:]/.test(value)) return null
  if (value === '*' || value === '*.*.foo') return null
  if (value.startsWith('*.')) {
    const rest = value.slice(2)
    if (!rest || rest.includes('*') || rest.startsWith('.')) return null
    if (rest.startsWith('[')) return null
    return isValidHostname(rest) ? `*.${rest}` : null
  }
  if (value.includes('*')) return null
  return isValidHostname(value) ? value : null
}

/** Validate + dedupe a domain rule list; throws on any invalid rule. */
export function normalizeDomainList(raw: readonly string[]): string[] {
  if (!Array.isArray(raw)) throw new Error('domains must be an array of strings')
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('domains must contain only strings')
    const normalized = normalizeDomainRule(item)
    if (!normalized) throw new Error(`Invalid domain rule: ${JSON.stringify(item)}`)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

export type DomainMatchResult =
  | { ok: true; hostname: string; url: URL }
  | { ok: false; reason: string }

function ruleMatchesHost(rule: string, host: string): boolean {
  if (rule.startsWith('*.')) {
    const suffix = rule.slice(1) // ".example.com"
    return host.length > suffix.length && host.endsWith(suffix)
  }
  return host === rule
}

/**
 * Check `rawUrl` against the normalized-ish rule list. Fails closed on an empty
 * list, malformed URL, userinfo, non-HTTPS (except explicit localhost HTTP),
 * and hostname suffix spoofing.
 */
export function matchDomainUrl(rawUrl: string, rules: readonly string[]): DomainMatchResult {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'URL is empty' }
  }
  if (!Array.isArray(rules) || rules.length === 0) {
    return { ok: false, reason: 'No allowed domains configured' }
  }
  const normalizedRules: string[] = []
  for (const rule of rules) {
    const normalized = normalizeDomainRule(rule)
    if (normalized) normalizedRules.push(normalized)
  }
  if (normalizedRules.length === 0) {
    return { ok: false, reason: 'No valid allowed domains configured' }
  }

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'Invalid URL' }
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'URL must not contain userinfo' }
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) return { ok: false, reason: 'URL has no hostname' }

  const matched = normalizedRules.some((rule) => ruleMatchesHost(rule, host))
  if (!matched) {
    return { ok: false, reason: `Hostname ${host} is not in the allowed domains` }
  }

  if (url.protocol === 'https:') {
    return { ok: true, hostname: host, url }
  }
  if (url.protocol === 'http:') {
    const explicitLocalhostRule = isLocalhostHostname(host) && normalizedRules.includes(host)
    if (!explicitLocalhostRule) {
      return { ok: false, reason: 'HTTP is only allowed for an explicit localhost rule' }
    }
    return { ok: true, hostname: host, url }
  }
  return { ok: false, reason: `Unsupported URL scheme: ${url.protocol}` }
}
