import { t } from '../i18n/i18n'

/** One entry on the upload result's `warnings` channel (see main/session/uploadErrorText.ts). */
type UploadWarningWire =
  | { message?: string; fatiaoCode?: string; vars?: Record<string, string | number> }
  | string

/**
 * Upload-error toast text: prefer the code-based localized key when the main
 * side sent a stable `fatiaoCode`, else fall back to the raw message (main
 * returns zh) or the generic failure line. Keeps the plain-message fallback so
 * old envelopes and unknown codes never render blank.
 */
export function uploadErrorText(
  locale: string,
  r: { message?: string; fatiaoCode?: string; vars?: Record<string, string | number> },
): string {
  const code = typeof r.fatiaoCode === 'string' ? r.fatiaoCode : ''
  // #161: every UPLOAD_ERR_* code has a `chat.err.<code>` key. The initial three-code
  // allowlist silently dropped a NEW code back to the zh main-process message, which is
  // exactly the "English UI shows Chinese" defect class — so the lookup is keyed on the
  // code prefix and guarded by whether the key actually resolves.
  if (code.startsWith('E_UPLOAD_')) {
    const key = `chat.err.${code}`
    const text = t(locale, key, r.vars as Record<string, string | number> | undefined)
    if (text && text !== key) return text
  }
  if (typeof r.message === 'string' && r.message) return r.message
  return t(locale, 'chat.failed')
}

/**
 * Upload-warning toast text. Main sends coded envelopes on `warnings` precisely so
 * this lookup can exist: `chat.warn.<code>` when the code is a real key, otherwise
 * the raw `message` (older main builds, or the artifact importer's plain-text
 * degradation reasons, which carry no code). Without it an English UI printed the
 * Chinese literal even though the same file already localized `chat.err.*`.
 */
export function localizeUploadWarnings(
  list: readonly UploadWarningWire[] | undefined | null,
  locale: string,
): string[] {
  const out: string[] = []
  for (const w of list ?? []) {
    if (typeof w === 'string') {
      if (w) out.push(w)
      continue
    }
    const code = typeof w.fatiaoCode === 'string' ? w.fatiaoCode : ''
    if (code) {
      const key = `chat.warn.${code}`
      const text = t(locale, key, w.vars)
      // t() returns the key itself for an unknown code — keep the zh fallback then.
      if (text && text !== key) {
        out.push(text)
        continue
      }
    }
    if (typeof w.message === 'string' && w.message) out.push(w.message)
  }
  return out
}

/**
 * Joiner for the warning channel. Coded warnings can arrive several at a time
 * (a batch with an empty file, a renamed one and a skipped one), and stacking N
 * toasts hides the earlier ones — but '；' is CJK punctuation, so an English
 * toast of English sentences must not be glued with it.
 */
export function uploadWarningSeparator(locale: string): string {
  return String(locale || '').toLowerCase().startsWith('zh') ? '；' : ', '
}

/** Bounded error-toast duration (seconds) so a parked cursor cannot freeze it. */
export const UPLOAD_TOAST_DURATION_S = 5
