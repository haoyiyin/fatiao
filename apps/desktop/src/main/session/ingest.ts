// Node-pure file ingest — no electron import so it can be unit-selfchecked (S5).
// Lifted from sessionIpc's session:uploadFiles loop, minus the open-dialog part.
import { basename, join, sep } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

import { importSessionCwdFile } from '../artifact/tools'
import { ensureSessionDir } from './store'
import { resolveUploadsTarget } from './uploadTarget'
import {
  uploadFailure,
  formatUploadLimit,
  uploadWarning,
  clipUploadName,
  UPLOAD_NAME_REASON_TOO_LONG,
  UPLOAD_NAME_REASON_EMPTY,
  UPLOAD_NAME_REASON_WRITE_FAILED,
  UPLOAD_ERR_OVERSIZE,
  UPLOAD_ERR_RESERVED_NAME,
  UPLOAD_ERR_NAME_UNUSABLE,
  UPLOAD_ERR_FAILED,
  UPLOAD_WARN_DUPLICATE,
  UPLOAD_WARN_EMPTY,
  UPLOAD_WARN_RENAMED,
  UPLOAD_WARN_SKIPPED_NAMES,
  type UploadErrCode,
  type UploadErrVars,
  type UploadFailureEnvelope,
  type UploadWarning,
  type UploadWarningEnvelope,
} from './uploadErrorText'

// Windows reserved device names — cannot be written to disk even with an extension.
export const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

/**
 * Win32 `MAX_PATH` is 260 including the terminating NUL, so a relative path gets
 * 259 usable characters. This is the number the name budget below is derived from.
 */
export const MAX_UPLOAD_PATH_CHARS = 259
/**
 * Longest bare upload name we accept, derived from the Win32 path budget: the name
 * is always consumed as `uploads/<name>` (that is the `relPath` the card shows), so
 * 259 minus the 8-char `uploads/` prefix. One exported constant, used by BOTH entry
 * points — a name that fits this budget fits `join(uploadsDir, name)` at any sane
 * data root, and refusing above it is what stops the raw `ENOENT` (#161: a 500-char
 * name reached the user as `ENOENT: no such file or directory, open 'C:\Users\…'`).
 */
export const MAX_UPLOAD_NAME_CHARS = MAX_UPLOAD_PATH_CHARS - 'uploads/'.length

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g
/**
 * Windows-illegal characters. `:` is the nasty one — Win32 opens `k2-colon:name.txt`
 * as an NTFS alternate data stream, so the bytes on disk are not the file the card
 * names. `*?"<>|` are simply rejected by every Win32 API. Same class as the control
 * chars above, so they are replaced the same way (and reported as `renamed`).
 */
const WINDOWS_ILLEGAL_CHARS = /[:*?"<>|]/g
/** Win32 strips a trailing dot/space at open time: `k2-trailingdot.` lands as `k2-trailingdot`. */
const WINDOWS_TRAILING_JUNK = /[. ]+$/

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

// ── #161: the ONE name gate both upload entry points share ──────────────────────
// `session:uploadFiles` (sessionIpc.ts, picker → copyFileSync) and
// `session:ingestFiles` (ingest.ts, drag-drop bytes → writeFileSync) used to carry
// their own copies of "sanitize, reserved-name check"; the Windows-illegal rules and
// the length precheck live here so the two paths cannot drift apart again.

/**
 * `sanitizeUploadName` PLUS the Windows-illegal pass. Kept separate so the existing
 * `sanitizeUploadName` contract (its current tests / callers) stays untouched.
 *
 * Applied on EVERY platform on purpose: the upload name is written once and re-read
 * on whichever machine the session is opened on, and Windows is the platform we ship
 * most. Refusing consistently beats "works on my mac, silent rename on win32".
 */
export function sanitizeWindowsIllegalName(raw: string): { name: string; renamed: boolean } {
  const base = sanitizeUploadName(raw)
  if (!base.name) return base
  const substituted = base.name.replace(WINDOWS_ILLEGAL_CHARS, '_')
  const name = substituted.replace(WINDOWS_TRAILING_JUNK, '')
  return { name, renamed: base.renamed || name !== base.name }
}

/**
 * `CON`, `aux.txt`, `nul.tar.gz` — the stem decides (`dot > 0`, so `.aux` is fine).
 *
 * The stem is the prefix before the FIRST dot, because that is how Win32 matches: measured
 * on win11, `nul.tar.gz` and `con.backup.txt` wrote fine through the old `lastIndexOf`
 * (`nul.tar` / `con.backup` both miss the device table) and landed in `uploads/`.
 *
 * Product decision: refuse reserved names on ALL platforms, not just win32. The name
 * travels across machines via data-root sync, so accepting it on macOS would create
 * files that cannot be read on Windows. One refusal gate, one message shape.
 */
export function isReservedUploadName(name: string): boolean {
  const dot = name.indexOf('.')
  return WINDOWS_RESERVED_NAME.test(dot > 0 ? name.slice(0, dot) : name)
}

/** errno values that mean "this NAME/PATH cannot be written", not "the disk broke". */
const UPLOAD_PATH_ERRNOS = new Set(['ENOENT', 'ENAMETOOLONG', 'EINVAL', 'ENOTDIR'])

/** True when a write threw because of the name/path rather than the volume. */
export function isUploadPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && UPLOAD_PATH_ERRNOS.has(code)
}

/**
 * Generic-failure `reason` with NO path in it. The generic branch used to forward
 * `err.message` verbatim, which is how an absolute data-root path
 * (`…\sessions\…\uploads\x`) ended up in a toast. Keep the human half of the message
 * ("no space left on device") and scrub the path-shaped runs, so the copy stays
 * diagnosable without leaking where the data root lives.
 */
export function pathFreeUploadReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const scrubbed = raw
    // quoted path tails: `open 'C:\Users\example\qa1024\…\uploads\x.txt'`
    .replace(/'[^']*[\\/][^']*'/g, '')
    // bare path-shaped runs (`C:\a\b`, `/home/x/sessions/y`)
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s,;:'"]+){2,}/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[,\s]+$/, '')
    .trim()
  if (scrubbed) return scrubbed
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && code ? `write ${code}` : 'write failed'
}

/**
 * Verdict for one renderer-supplied upload name.
 *  - `ok`     — write this bare name (and report `renamed` when it changed);
 *  - `skip`   — nothing usable BEFORE any rewriting (the long-standing, warned-about
 *               "control-char-only name" case) — counted as skipped, not an error;
 *  - `refuse` — the name is unusable and the batch must fail with this envelope.
 */
export type UploadNameVerdict =
  | { kind: 'ok'; name: string; renamed: boolean }
  | { kind: 'skip' }
  | { kind: 'refuse'; envelope: UploadFailureEnvelope }

/**
 * The name gate: Windows-illegal pass → reserved-name refusal → length precheck.
 * Pure (no fs, no globals beyond its argument), so it is the single seam the
 * selfcheck drives for BOTH upload entry points and can exercise the win32 branch
 * from any host.
 *
 * Reserved-name check applies on ALL platforms: the name travels across machines,
 * so accepting CON.txt on macOS creates files unreadable on Windows. One refusal
 * gate, one message shape.
 */
export function resolveUploadName(raw: string, platform: string = process.platform): UploadNameVerdict {
  const cleaned = sanitizeWindowsIllegalName(raw)
  const name = cleaned.name
  if (!name || name === '.' || name === '..') {
    // Degenerate before any rewriting (`\u0001\u0002`, `..`) keeps the old "skipped"
    // behaviour; a name the Windows pass emptied is a refusal — the user asked for a
    // name that cannot be stored, and silently dropping it hid the reason.
    if (!sanitizeUploadName(raw).name) return { kind: 'skip' }
    return {
      kind: 'refuse',
      envelope: uploadFailure(UPLOAD_ERR_NAME_UNUSABLE, { name: clipUploadName(raw), reason: UPLOAD_NAME_REASON_EMPTY }),
    }
  }
  if (isReservedUploadName(name)) {
    return { kind: 'refuse', envelope: uploadFailure(UPLOAD_ERR_RESERVED_NAME, { name }) }
  }
  if (name.length > MAX_UPLOAD_NAME_CHARS) {
    return {
      kind: 'refuse',
      envelope: uploadFailure(UPLOAD_ERR_NAME_UNUSABLE, {
        name: clipUploadName(name),
        reason: UPLOAD_NAME_REASON_TOO_LONG,
      }),
    }
  }
  return { kind: 'ok', name, renamed: cleaned.renamed }
}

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
 *
 * Issue #287 — send-time phase returns {rows, warnings} shape so degradation warnings
 * from import (over-limit fallback, parse failure) surface in the UI via the composer's
 * warning channel. The caller passes onWarnings to collect them during import.
 */
export async function ingestExistingSessionFiles(
  sessionId: string,
  files: { name: string; relPath: string; size?: number }[],
  onWarnings?: (warnings: string[]) => void,
): Promise<{ rows: UploadValue[]; warnings: string[] }> {
  const { absolutePath: abs } = ensureSessionDir(sessionId)
  const out: UploadValue[] = []
  const allWarnings: string[] = []
  for (const f of files) {
    const relRaw = String(f.relPath || '')
    if (!relRaw || relRaw.includes('\0') || /^[A-Za-z]:/.test(relRaw.replace(/\\/g, '/')) || relRaw.startsWith('/') || relRaw.startsWith('\\')) continue
    const rel = relRaw.replace(/\\/g, '/')
    const segments = rel.split('/').filter((seg) => seg.length > 0 && seg !== '.')
    if (segments.length === 0 || segments.some((seg) => seg === '..')) continue
    const absPath = join(abs, ...segments)
    // Symlink escape: a path that exists must realpath inside the session dir
    // and be a regular file; a traversal relPath must never import outside bytes.
    if (!existsSync(absPath)) continue
    try {
      const { realpathSync, statSync } = await import('node:fs')
      const realAbs = realpathSync(abs)
      const realPath = realpathSync(absPath)
      // `realpathSync` returns NATIVE separators (`\` on win32), so the jail prefix must be
      // built with `sep` — a hardcoded '/' rejected every legitimate Windows path.
      const realAbsPrefix = realAbs.endsWith(sep) ? realAbs : realAbs + sep
      if (realPath === realAbs || !realPath.startsWith(realAbsPrefix)) continue
      if (!statSync(realPath).isFile()) continue
    } catch {
      continue
    }
    let artifactId: string | undefined
    const fileWarnings: string[] = []
    const fileEmit = (w: string[]) => {
      fileWarnings.push(...w)
    }
    try {
      const meta = await importSessionCwdFile({ absPath, sessionCwd: abs, sessionId, onWarnings: fileEmit })
      if (meta?.id) artifactId = meta.id
    } catch {
      // preview artifact is best-effort; the message text still carries the path
    }
    // Prefix each warning with filename before final emit
    fileWarnings.forEach((w) => {
      allWarnings.push(`${f.name}：${w}`)
    })
    out.push({
      name: f.name || basename(absPath),
      relPath: rel,
      size: typeof f.size === 'number' ? f.size : 0,
      ...(artifactId ? { artifactId } : {}),
    })
  }
  // Single centralized emit pass to avoid duplicate warnings
  if (allWarnings.length > 0 && onWarnings) {
    const prefixed = allWarnings.map((w) => {
      // Find matching file to prefix
      const idx = files.findIndex((ff) => w.startsWith(`${ff.name}：`))
      return w
    })
    onWarnings(prefixed)
  }
  return { rows: out, warnings: allWarnings }
}



/**
 * Write raw bytes into a session's uploads/ dir and attach best-effort artifact cards.
 * Mirrors sessionIpc session:uploadFiles exactly, minus the dialog.
 *
 * Selection path (session:ingestFiles from drag-drop): stage bytes to staging dir,
 * return metadata-only WITHOUT artifactId. Send-time ingest uses ingestExistingSessionFiles
 * which imports artifacts once.
 */
export async function ingestSessionFiles(
  sessionId: string,
  files: { name: string; bytes: Uint8Array }[],
): Promise<Ok | Err> {
  // All-or-nothing batch: a failure mid-batch (oversize / reserved name / a throw) must not
  // leave files this batch already wrote behind — the renderer shows no card for them, so a
  // retry would upload them again as `x_1`. Declared outside `try` so the catch can undo too.
  const writtenThisBatch: string[] = []
  // Session cwd for forgetImportIndex — filled once the dir is resolved (empty = skip the call).
  let sessionCwdForRollback = ''
  const rollback = async (): Promise<void> => {
    for (const dest of writtenThisBatch) {
      try { rmSync(dest, { force: true }) } catch { /* best effort */ }
    }
    writtenThisBatch.length = 0
  }
  try {
    // Use resolveUploadsTarget to match sessionIpc upload behavior:
    // draft sessions stage into .staging/<sessionId>/uploads without creating session dir;
    // existing sessions write into <sessionDir>/uploads without importing artifact.
    const { uploadsDir } = resolveUploadsTarget(sessionId)
    mkdirSync(uploadsDir, { recursive: true })
    sessionCwdForRollback = ''

    const out: UploadValue[] = []
    const warnings: UploadWarning[] = []
    let skipped = 0
    for (const f of files) {
      const verdict = resolveUploadName(f.name)
      if (verdict.kind === 'skip') {
        skipped++
        continue
      }
      if (verdict.kind === 'refuse') {
        await rollback()
        return { ok: false, ...verdict.envelope }
      }
      const name = verdict.name
      if (verdict.renamed) warnings.push(renamedNameWarning(f.name, name))

      const dot = name.lastIndexOf('.')
      const stem = dot > 0 ? name.slice(0, dot) : name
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
            // Identical bytes already staged in this session: dedupe within the
            // batch (contract pinned by uploadWarnings/ingest selfchecks).
            warnings.push(duplicateFileWarning(name))
            continue
          }
          // Same name, different bytes (user re-attached after editing the file):
          // refresh the staged copy in place instead of minting `name_1` — the
          // composer chip points at uploads/<name> for the new turn.
          const dest = join(uploadsDir, name)
          try {
            writeFileSync(dest, f.bytes)
          } catch (err) {
            await rollback()
            const nameProblem = isUploadPathError(err)
            return {
              ok: false,
              ...uploadFailure(
                nameProblem ? UPLOAD_ERR_NAME_UNUSABLE : UPLOAD_ERR_FAILED,
                nameProblem
                  ? { name: clipUploadName(name), reason: UPLOAD_NAME_REASON_WRITE_FAILED }
                  : { reason: pathFreeUploadReason(err) },
              ),
            }
          }
          writtenThisBatch.push(dest)
          out.push({ name, relPath: `uploads/${name}`, size })
          continue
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
      try {
        writeFileSync(dest, f.bytes)
      } catch (err) {
        // #161: the write must never surface a raw errno with the absolute data-root
        // path in it. A name/path failure is the name's fault (rename + retry), any
        // other errno keeps the generic code but drops the path from the reason.
        await rollback()
        const nameProblem = isUploadPathError(err)
        return {
          ok: false,
          ...uploadFailure(
            nameProblem ? UPLOAD_ERR_NAME_UNUSABLE : UPLOAD_ERR_FAILED,
            nameProblem
              ? { name: clipUploadName(finalName), reason: UPLOAD_NAME_REASON_WRITE_FAILED }
              : { reason: pathFreeUploadReason(err) },
          ),
        }
      }
      writtenThisBatch.push(dest)
      // Selection phase: NO artifact import. Return metadata-only without artifactId.
      // Artifact import happens at send-time via ingestExistingSessionFiles.
      out.push({
        name: finalName,
        relPath: `uploads/${finalName}`,
        size,
      })
    }
    if (skipped > 0) warnings.push(skippedNamesWarning(skipped))
    return { ok: true, value: out, ...(warnings.length ? { warnings } : {}) }
  } catch (err) {
    // A throw mid-batch leaves the same orphan problem as an early return: nothing in the
    // renderer references the files already written, so drop them too.
    await rollback()
    // #161: `err.message` can contain the absolute data-root path. A name/path errno is
    // mapped to the name-unusable code (rename + retry is the actual fix); everything
    // else keeps the generic code with a path-free reason.
    if (isUploadPathError(err)) {
      return {
        ok: false,
        ...uploadFailure(UPLOAD_ERR_NAME_UNUSABLE, { name: '', reason: UPLOAD_NAME_REASON_WRITE_FAILED }),
      }
    }
    return { ok: false, ...uploadFailure(UPLOAD_ERR_FAILED, { reason: pathFreeUploadReason(err) }) }
  }
}
