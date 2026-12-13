/**
 * Failure copy + retry affordance for a terminal run error.
 *
 * Why this module exists: a run that died on a network failure ended as a bare
 * italic `role:'system'` row whose text was the raw upstream string (measured:
 * `net::ERR_INTERNET_DISCONNECTED`, `TypeError: fetch failed` followed by a
 * stack). Two things were wrong and both are pure decisions, so they live here
 * instead of inside the 130 KB bridge hook:
 *   1. the PRIMARY line of that row must be the localized `chat.err.*` copy
 *      whenever the failure is transient — a raw English transport string or a
 *      stack trace tells the user nothing and cannot be translated;
 *   2. that same row is where a retry belongs, because it is the row the user
 *      is looking at when the run dies.
 *
 * Text comes only from the existing i18n table (`t(locale, key)`); this file
 * adds no user-facing string of its own.
 */

/**
 * A failure the user can usefully retry — a transient model/transport failure,
 * not a config error.
 *
 * Deliberately excludes the codes that need the user to CHANGE something before
 * a second attempt can succeed: E_MODEL_AUTH (bad key), E_MODEL_BALANCE (no
 * credits), E_CONTEXT_OVERFLOW (transcript too long), the sandbox denials, and
 * E_QUEUE_FULL (a local capacity notice with its own UI). A retry button on any
 * of those would just fail again and cost the user a click.
 */
export const RETRYABLE_CODES: readonly string[] = [
  'E_MODEL_NETWORK',
  'E_MODEL_ERROR',
  'E_MODEL_RATE',
  'E_NO_RESPONSE',
]

const RETRYABLE = new Set(RETRYABLE_CODES)

export type AgentErrorLike = { message?: string; fatiaoCode?: string }

export type TranslateFn = (locale: string, key: string) => string
type Translate = TranslateFn

/**
 * Runtime transport noise that reached the UI as if it were a sentence.
 *
 * Each alternative is a shape the renderer actually received on a dropped
 * connection: undici's `TypeError: fetch failed (cause: …)`, Electron/Chromium's
 * `net::ERR_*`, node's `ECONNRESET`/`ETIMEDOUT`/`ENOTFOUND`, a bare
 * `terminated`, and an indented `at …` stack frame. A message that matches none
 * of them is treated as already friendly and stays verbatim (that is how the
 * main process hands over its own localized copy).
 */
const TRANSPORT_NOISE =
  /(?:^|\n)\s*at\s+\S+|TypeError|FetchError|net::ERR_|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|socket hang up|HeadersTimeoutError|BodyTimeoutError|ConnectTimeoutError|fetch failed|^terminated$|^aborted$|undici/i

export function isTransportNoise(message: string): boolean {
  const s = String(message ?? '').trim()
  if (!s) return false
  return TRANSPORT_NOISE.test(s)
}

/** True when `code` names a failure worth retrying (and whose copy exists). */
export function isRetryableCode(code: string | null | undefined): boolean {
  return !!code && RETRYABLE.has(code.trim())
}

/**
 * Localized copy for a TRANSIENT failure, or null when this event is not one.
 *
 * Called before the bridge falls back to `event.message`, because that fallback
 * is exactly how the raw upstream string became the primary line. A retryable
 * code resolves to its own `chat.err.<code>`; a code-less (or unknown-code)
 * transport string resolves to `chat.err.E_MODEL_NETWORK`, the copy that tells
 * the user to check the network and retry.
 */
export function transientErrorText(
  locale: string,
  event: AgentErrorLike,
  translate: Translate,
): string | null {
  const code = event.fatiaoCode?.trim()
  if (isRetryableCode(code)) return translate(locale, `chat.err.${code}`)
  // No usable code: the message itself may still be pure transport noise.
  if (isTransportNoise(event.message ?? '')) return translate(locale, 'chat.err.E_MODEL_NETWORK')
  return null
}

/**
 * The text to retry, i.e. the last user message of this session, or null when
 * there is nothing to resend or a run is in flight (a retry while running would
 * submit a second goal into the same session).
 */
export function retryTargetText(
  messages: ReadonlyArray<{ role: string; content?: string }> | null | undefined,
  opts: { running?: boolean } = {},
): string | null {
  if (opts.running) return null
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const text = typeof m.content === 'string' ? m.content.trim() : ''
    return text.length > 0 ? text : null
  }
  return null
}

/**
 * Is this rendered system row one of the transient-failure rows?
 *
 * The row keeps no code (it is persisted as localized text), so the test is the
 * copy itself: the row matches one of the retryable `chat.err.*` strings in the
 * locale in force. Consequences: cancellation notices and sandbox denials never
 * grow a retry button, and a row persisted in another language simply offers no
 * retry rather than guessing.
 */
export function isRetryableErrorRow(
  content: string,
  locale: string,
  translate: Translate,
): boolean {
  const s = String(content ?? '').trim()
  if (!s) return false
  return RETRYABLE_CODES.some((code) => {
    const copy = translate(locale, `chat.err.${code}`)
    // `t()` returns the key itself when nothing ships it — never match that.
    return copy !== `chat.err.${code}` && copy === s
  })
}

/**
 * Is this rendered system row the FatiaoAI out-of-credits row?
 *
 * Same persistence constraint as `isRetryableErrorRow`: the row keeps localized
 * text, not a code, so the only honest test is the copy itself. A row written in
 * another language, or a raw key that never resolved, is deliberately NOT a
 * match — the top-up affordance belongs to a row the user can actually read.
 */
export function isBalanceErrorRow(
  content: string,
  locale: string,
  translate: TranslateFn,
): boolean {
  const s = String(content ?? '').trim()
  if (!s) return false
  const copy = translate(locale, 'chat.err.E_MODEL_BALANCE')
  return copy !== 'chat.err.E_MODEL_BALANCE' && copy === s
}

/**
 * Is this provider id a FatiaoAI account?
 *
 * Deliberately exact — no prefix match, no `custom_fatiaoai` allowance. The
 * Steam top-up door spends real money and must never appear for an unrelated
 * provider that merely happens to contain the brand name.
 */
export function isFatiaoProviderId(providerId: string | null | undefined): boolean {
  return providerId === 'fatiaoai-oauth' || providerId === 'fatiaoai'
}
