// bots/credentials/redact.ts — scrub secret material (raw / URL-encoded / Base64
// / Base64url) out of response text and headers before anything reaches a model
// or renderer.

export const REDACTION_MARKER = '[REDACTED]'

/** Every common textual encoding a remote endpoint might echo a secret in. */
export function buildSecretVariants(secrets: readonly string[]): string[] {
  const variants = new Set<string>()
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 3) continue
    variants.add(secret)
    try {
      variants.add(encodeURIComponent(secret))
    } catch {
      /* lone surrogate — raw variant still covers the usable bytes */
    }
    const base64 = Buffer.from(secret, 'utf8').toString('base64')
    const unpadded = base64.replace(/=+$/, '')
    const base64url = base64.replace(/\+/g, '-').replace(/\//g, '_')
    const base64urlUnpadded = base64url.replace(/=+$/, '')
    variants.add(base64)
    variants.add(unpadded)
    variants.add(base64url)
    variants.add(base64urlUnpadded)
  }
  return [...variants].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (typeof text !== 'string' || text.length === 0) return text
  const variants = buildSecretVariants(secrets)
  let out = text
  for (const variant of variants) {
    if (!variant || !out.includes(variant)) continue
    out = out.split(variant).join(REDACTION_MARKER)
  }
  return out
}

export function redactHeaders(
  headers: Record<string, string>,
  secrets: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    out[redactSecrets(key, secrets)] = redactSecrets(String(value), secrets)
  }
  return out
}
