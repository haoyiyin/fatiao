// Node-pure file ingest — no electron import so it can be unit-selfchecked (S5).
// Lifted from sessionIpc's session:uploadFiles loop, minus the open-dialog part.
import { basename, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { importSessionCwdFile, forgetImportIndex } from '../artifact/tools'
import { deleteArtifact } from '../artifact/store'
import { ensureSessionDir } from './store'
import {
  uploadFailure,
  formatUploadLimit,
  uploadWarning,
  UPLOAD_ERR_OVERSIZE,
  UPLOAD_ERR_RESERVED_NAME,
  UPLOAD_ERR_FAILED,
  UPLOAD_WARN_DUPLICATE,
  UPLOAD_WARN_EMPTY,
  UPLOAD_WARN_RENAMED,
  UPLOAD_WARN_SKIPPED_NAMES,
  type UploadErrCode,
  type UploadErrVars,
  type UploadWarning,
  type UploadWarningEnvelope,
} from './uploadErrorText'

// Windows reserved device names — cannot be written to disk even with an extension.
export const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

/**
 * Make an upload name a BARE FILE NAME that is safe to `join()` with the uploads dir.
 *
 * Two hazards, one function because the join site cannot double-check:
 *   1. Path separators / drive letters / `..` in a renderer-supplied name escaped the session
 *      dir (`../../evil.docx` was measured landing at `<root>/sessions/evil.docx`), so the name is
 *      reduced to its last segment and any remaining traversal token is dropped.
 *   2. Stripping control characters can leave nothing in front of the extension
 *      (`"\u0001\u0002.docx"` → `".docx"`): that writes a hidden dotfile, so the picker shows no
 *      card and the user has no idea the file landed. Such a name gets the `file` stem instead and
 *      the caller reports it (`renamedNameWarning`). A name that was ALREADY a dotfile
 *      (`.gitignore`) is left alone — only the degenerate-after-stripping case is rewritten.
 */
export function sanitizeUploadName(raw: string): { name: string; renamed: boolean } {
  // Last segment only: `basename` handles both separators on win32 and strips a trailing `/`.
  const segment = basename(raw.replace(/[\\/]+$/, '').replace(/\\/g, '/').split('/').filter((p) => p && p !== '.' && p !== '..').pop() ?? '')
  const name = segment.replace(CONTROL_CHARS, '')
  // `renamed` tells the UI the name it should display: true when any prefix/separator was removed.
  return finishSegment(name, name !== raw)
}

/** Degenerate-stem rewrite (see sanitizeUploadName): `.docx` → `file.docx`, no stem → dropped. */
function finishSegment(name: string, renamed: boolean): { name: string; renamed: boolean } {
  if (!name) return { name: '', renamed }
  // A name that was already a dotfile (`.gitignore`, untouched) is a legitimate hidden file the user
  // chose — only the degenerate-after-stripping case gets a `file` stem.
  if (!renamed) return { name, renamed }
  const dot = name.lastIndexOf('.')
  const stem = dot >= 0 ? name.slice(0, dot) : name
  if (dot < 0 || /[^.\s]/.test(stem)) return { name, renamed }
  const ext = name.length - dot > 1 ? name.slice(dot) : ''
  if (!ext) return { name: '', renamed }
  return { name: `file${ext}`, renamed: true }
}

export type UploadValue = { name: string; relPath: string; size: number; artifactId?: string }

type Ok = { ok: true; value: unknown[]; warnings?: UploadWarning[] }
type Err = { ok: false; message: string; fatiaoCode?: UploadErrCode; vars?: UploadErrVars }

/**
 * User-facing upload warnings. Each carries a stable `fatiaoCode` + `vars` so the
 * renderer can localize it via `chat.warn.<code>` — the same contract the failure
 * path already had. The zh `message` stays the fallback (and byte-identical to the
 * literals these replaced), because main has no UI locale.
 */
export function emptyFileWarning(name: string): UploadWarningEnvelope {
  return uploadWarning(UPLOAD_WARN_EMPTY, { name })
}
export function skippedNamesWarning(count: number): UploadWarningEnvelope {
  return uploadWarning(UPLOAD_WARN_SKIPPED_NAMES, { count })
}
/** A name that only had control characters left was written under a fallback stem. */
export function renamedNameWarning(from: string, to: string): UploadWarningEnvelope {
  return uploadWarning(UPLOAD_WARN_RENAMED, { from, to })
}
/** Same file attached twice — deduplicated instead of written as `name_1`. */
export function duplicateFileWarning(name: string): UploadWarningEnvelope {
  return uploadWarning(UPLOAD_WARN_DUPLICATE, { name })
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
  // All-or-nothing batch: a failure mid-batch (oversize / reserved name / a throw) must not
  // leave files this batch already wrote behind — the renderer shows no card for them, so a
  // retry would upload them again as `x_1`. Declared outside `try` so the catch can undo too.
  const writtenThisBatch: string[] = []
  // Cards this batch imported, so a rollback does not leave a GHOST CARD behind: the renderer
  // shows nothing for a rolled-back file, yet the artifacts index kept a row (and the JSON on
  // disk) pointing at an `uploads/x` that no longer exists — worse than the orphan file.
  const importedThisBatch: { id: string; absPath: string }[] = []
  // Session cwd for `forgetImportIndex` — filled once the dir is resolved (empty = skip the call).
  let sessionCwdForRollback = ''
  const rollback = async (): Promise<void> => {
    // Artifact FIRST: the store's delete is idempotent and must be free to read the file.
    for (const imp of importedThisBatch) {
      try { await deleteArtifact(imp.id) } catch { /* best effort */ }
      try {
        forgetImportIndex({ absPath: imp.absPath, sessionCwd: sessionCwdForRollback, sessionId })
      } catch { /* best effort */ }
    }
    importedThisBatch.length = 0
    for (const dest of writtenThisBatch) {
      try { rmSync(dest, { force: true }) } catch { /* best effort */ }
    }
    writtenThisBatch.length = 0
  }
  try {
    const { absolutePath: abs } = ensureSessionDir(sessionId)
    sessionCwdForRollback = abs
    const uploadsDir = join(abs, 'uploads')
    mkdirSync(uploadsDir, { recursive: true })

    const out: UploadValue[] = []
    const warnings: UploadWarning[] = []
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
        await rollback()
        return { ok: false, ...uploadFailure(UPLOAD_ERR_RESERVED_NAME, { name }) }
      }
      const size = f.bytes.length
      if (size === 0) warnings.push(emptyFileWarning(name))
      if (size > MAX_UPLOAD_BYTES) {
        await rollback()
        return {
          ok: false,
          ...uploadFailure(UPLOAD_ERR_OVERSIZE, { name, limit: formatUploadLimit(MAX_UPLOAD_BYTES) }),
        }
      }
      const ext = dot > 0 ? name.slice(dot) : ''
      let finalName = name
      // Same-name duplicate: a second attach of an identical file must not become
      // `x_1.txt` (FA6-1). Compare name+size+bytes; only a genuinely different
      // file with the same name falls through to the `_1` suffix.
      const samePath = join(uploadsDir, name)
      if (existsSync(samePath)) {
        try {
          const prev = readFileSync(samePath)
          if (prev.length === f.bytes.length && prev.equals(Buffer.from(f.bytes))) {
            warnings.push(duplicateFileWarning(name))
            continue
          }
        } catch {
          /* unreadable previous copy — fall through to the suffix path */
        }
      }
      let n = 1
      while (existsSync(join(uploadsDir, finalName))) {
        finalName = `${stem}_${n}${ext}`
        n++
      }

      const dest = join(uploadsDir, finalName)
      writeFileSync(dest, f.bytes)
      writtenThisBatch.push(dest)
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
        if (meta?.id) {
          artifactId = meta.id
          importedThisBatch.push({ id: meta.id, absPath: dest })
        }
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
    // A throw mid-batch leaves the same orphan problem as an early return: nothing in the
    // renderer references the files already written, so drop them too.
    await rollback()
    return { ok: false, ...uploadFailure(UPLOAD_ERR_FAILED, { reason }) }
  }
}
