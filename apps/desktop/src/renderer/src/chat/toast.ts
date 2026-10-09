import { t } from '../i18n/i18n'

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
  if (code === 'E_UPLOAD_OVERSIZE' || code === 'E_UPLOAD_RESERVED_NAME' || code === 'E_UPLOAD_FAILED') {
    return t(locale, `chat.err.${code}`, r.vars as Record<string, string | number> | undefined)
  }
  if (typeof r.message === 'string' && r.message) return r.message
  return t(locale, 'chat.failed')
}

/** Bounded error-toast duration (seconds) so a parked cursor cannot freeze it. */
export const UPLOAD_TOAST_DURATION_S = 5
