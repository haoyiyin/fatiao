// Node-pure file ingest — no electron import so it can be unit-selfchecked (S5).
// Lifted from sessionIpc's session:uploadFiles loop, minus the open-dialog part.
import { basename, join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { importSessionCwdFile } from '../artifact/tools'
import { ensureSessionDir } from './store'
import {
  uploadFailure,
  formatUploadLimit,
  UPLOAD_ERR_OVERSIZE,
  UPLOAD_ERR_RESERVED_NAME,
  UPLOAD_ERR_FAILED,
  type UploadErrCode,
  type UploadErrVars,
} from './uploadErrorText'

// Windows reserved device names — cannot be written to disk even with an extension.
export const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

/**
 * Make an upload name writable AND visible.
 *
 * Stripping control characters can leave nothing in front of the extension
 * (`"\u0001\u0002.docx"` → `".docx"`): that writes a hidden dotfile, so the picker
 * shows no card and the user has no idea the file landed. Such a name gets the
 * `file` stem instead and the caller reports it (`renamedNameWarning`). A name that
 * was ALREADY a dotfile (`.gitignore`, no control chars) is left alone — only the
 * degenerate-after-stripping case is rewritten.
 */
export function sanitizeUploadName(raw: string): { name: string; renamed: boolean } {
  const name = raw.replace(CONTROL_CHARS, '')
  if (name === raw) return { name, renamed: false }
  const dot = name.lastIndexOf('.')
  const stem = dot >= 0 ? name.slice(0, dot) : name
  if (/[^.\s]/.test(stem)) return { name, renamed: false }
  const ext = dot >= 0 && name.length - dot > 1 ? name.slice(dot) : ''
  if (!ext) return { name: '', renamed: false }
  return { name: `file${ext}`, renamed: true }
}

export type UploadValue = { name: string; relPath: string; size: number; artifactId?: string }

type Ok = { ok: true; value: unknown[]; warnings?: string[] }
type Err = { ok: false; message: string; fatiaoCode?: UploadErrCode; vars?: UploadErrVars }

/** User-facing upload warnings (zh fallback, same renderer convention as uploadFailure). */
export function emptyFileWarning(name: string): string {
  return `“${name}” 是空文件（0 字节），无法生成预览卡片`
}
export function skippedNamesWarning(count: number): string {
  return `${count} 个文件名不可用，已跳过`
}
/** A name that only had control characters left was written under a fallback stem. */
export function renamedNameWarning(from: string, to: string): string {
  return `“${from}” 的文件名清洗后为空，已改名为“${to}”上传`
}

/**
 * Attach artifact cards to files a PLUGIN already wrote into the session (channel
 * packs, automation): the file is on disk under the session dir, so this only runs
 * the same best-effort preview import the renderer upload path uses. That import
 * is the reason a chat row can render a real file CARD instead of a text note.
 */
export async function ingestExistingSessionFiles(
  sessionId: string,
  files: { name: string; relPath: string; size?: number }[],
): Promise<UploadValue[]> {
  const { absolutePath: abs } = ensureSessionDir(sessionId)
  const out: UploadValue[] = []
  for (const f of files) {
    const rel = String(f.relPath || '')
      .replace(/\\/g, '/')
      .replace(/^[\\/]+/, '')
    if (!rel || rel.split('/').includes('..')) continue
    const absPath = join(abs, rel)
    if (!existsSync(absPath)) continue
    let artifactId: string | undefined
    try {
      const meta = await importSessionCwdFile({ absPath, sessionCwd: abs, sessionId })
      if (meta?.id) artifactId = meta.id
    } catch {
      // preview artifact is best-effort; the message text still carries the path
    }
    out.push({
      name: f.name || basename(absPath),
      relPath: rel,
      size: typeof f.size === 'number' ? f.size : 0,
      ...(artifactId ? { artifactId } : {}),
    })
  }
  return out
}

/**
 * Write raw bytes into a session's uploads/ dir and attach best-effort artifact cards.
 * Mirrors sessionIpc session:uploadFiles exactly, minus the dialog.
 */
export async function ingestSessionFiles(
  sessionId: string,
  files: { name: string; bytes: Uint8Array }[],
): Promise<Ok | Err> {
  try {
    const { absolutePath: abs } = ensureSessionDir(sessionId)
    const uploadsDir = join(abs, 'uploads')
    mkdirSync(uploadsDir, { recursive: true })

    const out: UploadValue[] = []
    const warnings: string[] = []
    let skipped = 0
    for (const f of files) {
      const cleaned = sanitizeUploadName(f.name)
      const name = cleaned.name
      if (!name || name === '.' || name === '..') {
        skipped++
        continue
      }
      if (cleaned.renamed) warnings.push(renamedNameWarning(f.name, name))

      const dot = name.lastIndexOf('.')
      const stem = dot > 0 ? name.slice(0, dot) : name
      if (process.platform === 'win32' && WINDOWS_RESERVED_NAME.test(stem)) {
        return { ok: false, ...uploadFailure(UPLOAD_ERR_RESERVED_NAME, { name }) }
      }
      const size = f.bytes.length
      if (size === 0) warnings.push(emptyFileWarning(name))
      if (size > MAX_UPLOAD_BYTES) {
        return {
          ok: false,
          ...uploadFailure(UPLOAD_ERR_OVERSIZE, { name, limit: formatUploadLimit(MAX_UPLOAD_BYTES) }),
        }
      }
      const ext = dot > 0 ? name.slice(dot) : ''
      let finalName = name
      let n = 1
      while (existsSync(join(uploadsDir, finalName))) {
        finalName = `${stem}_${n}${ext}`
        n++
      }

      const dest = join(uploadsDir, finalName)
      writeFileSync(dest, f.bytes)
      let artifactId: string | undefined
      try {
        const meta = await importSessionCwdFile({
          absPath: dest,
          sessionCwd: abs,
          sessionId,
          // QA13: same channel as zero-byte/skipped-name — degradation reasons surface in the UI,
          // prefixed with the file name so multi-file uploads say WHICH file degraded.
          onWarnings: (w) => warnings.push(...w.map((x) => `“${finalName}”：${x}`)),
        })
        if (meta?.id) artifactId = meta.id
      } catch {
        // preview artifact is best-effort; upload still succeeds
      }
      out.push({
        name: finalName,
        relPath: `uploads/${finalName}`,
        size,
        ...(artifactId ? { artifactId } : {}),
      })
    }
    if (skipped > 0) warnings.push(skippedNamesWarning(skipped))
    return { ok: true, value: out, ...(warnings.length ? { warnings } : {}) }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, ...uploadFailure(UPLOAD_ERR_FAILED, { reason }) }
  }
}
