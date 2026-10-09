// Upload failure envelope — node-pure (no electron import) so it can be
// unit-selfchecked. The main process returns a stable `fatiaoCode` plus the raw
// vars; the renderer localizes via `chat.err.<code>` keys (`toast.ts`). `message`
// stays a Chinese fallback (existing main→renderer convention: main returns zh,
// renderer localizes by code).
export const UPLOAD_ERR_OVERSIZE = 'E_UPLOAD_OVERSIZE'
export const UPLOAD_ERR_RESERVED_NAME = 'E_UPLOAD_RESERVED_NAME'
export const UPLOAD_ERR_FAILED = 'E_UPLOAD_FAILED'

export type UploadErrCode =
  | typeof UPLOAD_ERR_OVERSIZE
  | typeof UPLOAD_ERR_RESERVED_NAME
  | typeof UPLOAD_ERR_FAILED

export const UPLOAD_ERR_CODES: ReadonlySet<string> = new Set([
  UPLOAD_ERR_OVERSIZE,
  UPLOAD_ERR_RESERVED_NAME,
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
    case UPLOAD_ERR_FAILED:
    default: {
      const reason = vars.reason ?? ''
      return { message: `文件上传失败：${reason}`, fatiaoCode: UPLOAD_ERR_FAILED, vars: { ...vars } }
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
