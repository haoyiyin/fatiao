import { isAbsolute } from 'path'

export type CompleteNavigateUrlResult =
  | { ok: true; url: string }
  | { ok: false; message: string }

const NOT_ALLOWED = 'Only http://, https://, file:// or absolute paths are allowed'

/**
 * Pure URL completion for address-bar input.
 * - http(s):// or file:// → unchanged
 * - absolute path (Windows drive path or path.isAbsolute) → unchanged (caller converts to file://)
 * - host-like without scheme → https:// (adds www. for bare domain.tld, not for subdomains or localhost)
 * - anything else → error
 * No public-suffix list: label count decides www (google.co.uk keeps 3 labels, no www).
 */
export function completeNavigateUrl(raw: string): CompleteNavigateUrlResult {
  const url = raw.trim()
  if (!url) return { ok: false, message: 'Empty URL' }
  if (/^https?:\/\//i.test(url) || /^file:\/\//i.test(url)) {
    return { ok: true, url }
  }
  if (/^[a-zA-Z]:[\\/]/.test(url) || isAbsolute(url)) {
    return { ok: true, url }
  }
  if (/\s/.test(url)) return { ok: false, message: NOT_ALLOWED }

  // hostname[:port][/path?query#hash]
  const m = url.match(/^([^/:?#]+)(:\d+)?([/?#].*)?$/)
  if (!m) return { ok: false, message: NOT_ALLOWED }
  const hostname = m[1]
  const rest = (m[2] ?? '') + (m[3] ?? '')
  const isLocal = hostname.toLowerCase() === 'localhost'
  if (!isLocal && !hostname.includes('.')) return { ok: false, message: NOT_ALLOWED }

  if (isLocal) return { ok: true, url: 'https://localhost' + rest }
  if (hostname.split('.').length === 2) return { ok: true, url: 'https://www.' + hostname + rest }
  return { ok: true, url: 'https://' + hostname + rest }
}
