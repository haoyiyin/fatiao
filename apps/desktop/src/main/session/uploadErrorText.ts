// Upload failure envelope — node-pure (no electron import) so it can be
// unit-selfchecked. The main process returns a stable `fatiaoCode` plus the raw
// vars; the renderer localizes via `chat.err.<code>` keys (`toast.ts`). `message`
// stays a Chinese fallback (existing main→renderer convention: main returns zh,
// renderer localizes by code).
export const UPLOAD_ERR_OVERSIZE = 'E_UPLOAD_OVERSIZE'
export const UPLOAD_ERR_RESERVED_NAME = 'E_UPLOAD_RESERVED_NAME'
// #161: the name itself cannot be written (too long for the path budget, nothing
// left after the Windows-illegal pass, or the write failed for a name/path reason).
// Separate from OVERSIZE (bytes) and from the generic FAILED (unexpected throw).
export const UPLOAD_ERR_NAME_UNUSABLE = 'E_UPLOAD_NAME_UNUSABLE'
export const UPLOAD_ERR_FAILED = 'E_UPLOAD_FAILED'

export type UploadErrCode =
  | typeof UPLOAD_ERR_OVERSIZE
  | typeof UPLOAD_ERR_RESERVED_NAME
  | typeof UPLOAD_ERR_NAME_UNUSABLE
  | typeof UPLOAD_ERR_FAILED

export const UPLOAD_ERR_CODES: ReadonlySet<string> = new Set([
  UPLOAD_ERR_OVERSIZE,
  UPLOAD_ERR_RESERVED_NAME,
  UPLOAD_ERR_NAME_UNUSABLE,
  UPLOAD_ERR_FAILED,
])

export interface UploadErrVars {
  name?: string
  limit?: string
  reason?: string
}

export interface UploadFailureEnvelope {
  message: string
  fatiaoCode: UploadErrCode
  vars: UploadErrVars
}

/**
 * `reason` answers "why is this name unusable?". It is a SHORT, locale-neutral
 * token on purpose. Note the shipped `chat.err.E_UPLOAD_NAME_UNUSABLE` copy
 * interpolates `{reason}` into the sentence in every locale, so the token is
 * visible; the plan asked for "a token the renderer doesn't show raw", but the
 * parent owns those keys and this lane must not edit them, so the tokens below
 * are kept short and readable in both zh and en rather than being machine jargon.
 * It NEVER contains a path, an errno string, or any part of the rejected name.
 */
export const UPLOAD_NAME_REASON_TOO_LONG = 'too long'
export const UPLOAD_NAME_REASON_EMPTY = 'empty name'
export const UPLOAD_NAME_REASON_WRITE_FAILED = 'cannot be written'

/**
 * Longest rejected-name echo we put in a user-facing string. A 500-char name is
 * the exact defect (#161) — the toast printed it plus the absolute path.
 */
export const UPLOAD_NAME_ECHO_MAX = 48

/** Clip a rejected name for display: never the whole wall, never mid-surrogate. */
export function clipUploadName(name: string, max = UPLOAD_NAME_ECHO_MAX): string {
  const s = String(name ?? '')
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1))}…`
}

export function formatUploadLimit(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024)
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)}MB`
}

export function uploadFailure(code: UploadErrCode, vars: UploadErrVars = {}): UploadFailureEnvelope {
  const name = vars.name ?? ''
  switch (code) {
    case UPLOAD_ERR_OVERSIZE: {
      const limit = vars.limit ?? ''
      return {
        message: `文件上传失败：「${name}」超过 ${limit} 大小限制`,
        fatiaoCode: code,
        vars: { ...vars, limit },
      }
    }
    case UPLOAD_ERR_RESERVED_NAME:
      return {
        message: `文件上传失败：「${name}」是 Windows 保留名称`,
        fatiaoCode: code,
        vars: { ...vars },
      }
    case UPLOAD_ERR_NAME_UNUSABLE: {
      // #161: the copy must NEVER carry the absolute data-root path, the raw errno
      // text or a 500-char wall of the rejected name. `reason` is one of the three
      // short phrases above; the name is clipped. The renderer shows
      // `chat.err.E_UPLOAD_NAME_UNUSABLE` with these same vars.
      const shown = clipUploadName(name)
      const reason = vars.reason ?? ''
      return {
        message: `文件上传失败：「${shown}」的文件名不可用：${reason}。请改名后重试。`,
        fatiaoCode: code,
        vars: { ...vars, name: shown, reason },
      }
    }
    case UPLOAD_ERR_FAILED:
    default: {
      const reason = vars.reason ?? ''
      return { message: `文件上传失败：${reason}`, fatiaoCode: UPLOAD_ERR_FAILED, vars: { ...vars } }
    }
  }
}

// ── Upload WARNINGS — the same envelope shape as the failures above ──
// Why this exists: `warnings` reaches the composer as a toast, but unlike
// `message`/`fatiaoCode` on the failure path it was a bare `string[]` holding
// Chinese literals, so an English UI could not localize it (WIN-A6-01 /
// MAC-A6-01: re-attaching the same file on an en UI printed
// 「“notes.md” 已添加，已跳过重复文件」). Carrying a code + vars makes the
// warning localizable through `chat.warn.<code>` exactly like `chat.err.<code>`.
export const UPLOAD_WARN_DUPLICATE = 'E_UPLOAD_WARN_DUPLICATE'
export const UPLOAD_WARN_EMPTY = 'E_UPLOAD_WARN_EMPTY'
export const UPLOAD_WARN_RENAMED = 'E_UPLOAD_WARN_RENAMED'
export const UPLOAD_WARN_SKIPPED_NAMES = 'E_UPLOAD_WARN_SKIPPED_NAMES'
// #158: a .csv over the `spreadsheet` row cap keeps the original file as a `file` card.
// The reason has to name ROWS (2000, header included) — the generic char-cap string
// (`… 超过上限 524288 字符`) described a 54 KB CSV as a 512K-character document.
// Renderer key: `chat.warn.E_UPLOAD_WARN_CSV_ROWS`.
export const UPLOAD_WARN_CSV_ROWS = 'E_UPLOAD_WARN_CSV_ROWS'

export type UploadWarnCode =
  | typeof UPLOAD_WARN_DUPLICATE
  | typeof UPLOAD_WARN_EMPTY
  | typeof UPLOAD_WARN_RENAMED
  | typeof UPLOAD_WARN_SKIPPED_NAMES
  | typeof UPLOAD_WARN_CSV_ROWS

export const UPLOAD_WARN_CODES: ReadonlySet<string> = new Set([
  UPLOAD_WARN_DUPLICATE,
  UPLOAD_WARN_EMPTY,
  UPLOAD_WARN_RENAMED,
  UPLOAD_WARN_SKIPPED_NAMES,
  UPLOAD_WARN_CSV_ROWS,
])

export interface UploadWarnVars {
  name?: string
  from?: string
  to?: string
  count?: number | string
  /** #158: rows found in the CSV (header included) / the row cap it broke. */
  rows?: number | string
  limit?: number | string
}

export interface UploadWarningEnvelope {
  message: string
  fatiaoCode: UploadWarnCode
  vars: UploadWarnVars
}

/**
 * One entry on the upload result's `warnings` channel. The four coded warnings
 * above are envelopes; the artifact importer's degradation reasons (over-limit
 * fallback, unreadable Office file) travel as plain prefixed text because their
 * codes live in `artifact/*` and several non-owned gates call `.includes()` on
 * the raw string — `localizeUploadWarnings()` passes those through unchanged.
 */
export type UploadWarning = UploadWarningEnvelope | string

/** zh `message` stays byte-identical to the literals this replaced (i18n parity). */
export function uploadWarning(code: UploadWarnCode, vars: UploadWarnVars = {}): UploadWarningEnvelope {
  switch (code) {
    case UPLOAD_WARN_DUPLICATE: {
      const name = vars.name ?? ''
      return { message: `“${name}” 已添加，已跳过重复文件`, fatiaoCode: code, vars: { ...vars, name } }
    }
    case UPLOAD_WARN_EMPTY: {
      const name = vars.name ?? ''
      return {
        message: `“${name}” 是空文件（0 字节），无法生成预览卡片`,
        fatiaoCode: code,
        vars: { ...vars, name },
      }
    }
    case UPLOAD_WARN_RENAMED: {
      const from = vars.from ?? ''
      const to = vars.to ?? ''
      return {
        message: `“${from}” 的文件名清洗后为空，已改名为“${to}”上传`,
        fatiaoCode: code,
        vars: { ...vars, from, to },
      }
    }
    case UPLOAD_WARN_CSV_ROWS: {
      // Byte-identical to the shipped `chat.warn.E_UPLOAD_WARN_CSV_ROWS` zh copy. The
      // sentence names ROWS (header included) and the row cap; it must never mention
      // characters, because the file here is a normal-sized CSV that is merely tall.
      const name = vars.name ?? ''
      const rows = vars.rows ?? ''
      const limit = vars.limit ?? ''
      return {
        message: `“${name}” 有 ${rows} 行（含表头），超过上限 ${limit} 行，已按原文件保留`,
        fatiaoCode: code,
        vars: { ...vars, name, rows, limit },
      }
    }
    case UPLOAD_WARN_SKIPPED_NAMES:
    default: {
      const count = vars.count ?? ''
      return {
        message: `${count} 个文件名不可用，已跳过`,
        fatiaoCode: UPLOAD_WARN_SKIPPED_NAMES,
        vars: { ...vars, count },
      }
    }
  }
}

/** Main has no locale plumbing; derive from the OS locale the way tray.ts does. */
export function resolveUploadLocale(appLocale: string | undefined | null): 'zh' | 'en' {
  return (appLocale ?? 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** Picker filter row name in the active UI language. */
export function uploadDialogFilter(locale: 'zh' | 'en'): { name: string; extensions: string[] } {
  return { name: locale === 'zh' ? '所有文件' : 'All files', extensions: ['*'] }
}
