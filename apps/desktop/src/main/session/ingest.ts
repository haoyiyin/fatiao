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

export type UploadValue = { name: string; relPath: string; size: number; artifactId?: string }

type Ok = { ok: true; value: unknown[] }
type Err = { ok: false; message: string; fatiaoCode?: UploadErrCode; vars?: UploadErrVars }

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
    for (const f of files) {
      const name = f.name.replace(/[\u0000-\u001f\u007f]/g, '')
      if (!name || name === '.' || name === '..') continue

      const dot = name.lastIndexOf('.')
      const stem = dot > 0 ? name.slice(0, dot) : name
      if (process.platform === 'win32' && WINDOWS_RESERVED_NAME.test(stem)) {
        return { ok: false, ...uploadFailure(UPLOAD_ERR_RESERVED_NAME, { name }) }
      }
      const size = f.bytes.length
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
        const meta = await importSessionCwdFile({ absPath: dest, sessionCwd: abs, sessionId })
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
    return { ok: true, value: out }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, ...uploadFailure(UPLOAD_ERR_FAILED, { reason }) }
  }
}
