import { mkdirSync } from 'fs'
import { join } from 'path'
import { ensureSessionDir, getSessionEntry, getSessionsDataRoot, resolveSessionCwd, sessionStagingRootAbs } from './store'

export type UploadsTarget = { cwdForUploads: string; uploadsDir: string }

/**
 * Where this upload's copies go — resolved AT COPY TIME, not when the picker opens.
 *
 * A draft session has no folder yet, so uploads stage under
 * `sessions/.staging/<id>/uploads/`; the first send (or the first attach of a
 * draft, which materialises the session) moves them into the real folder and
 * `moveStagedUploads` then deletes the whole `.staging/<id>` tree.
 *
 * Resolving the directory before `dialog.showOpenDialog` therefore handed the
 * copy a path that could be gone by the time the modal closed: two attach clicks
 * in flight both targeted `.staging/<id>/uploads/`, the first one's
 * materialisation removed that tree, and the second `copyFileSync` died with
 * ENOENT → 「文件上传失败」 (issue #21, reproduced 18/20 on a real machine).
 *
 * #192: the "real folder" for uploads is now the session's agent cwd under
 * `library/files/<sessionId>/uploads/` — uploads live with what the agent
 * writes and survive the session's own storage folder under `sessions/`
 * (which keeps only transcripts / ui-events). `ensureSessionDir` still runs
 * first so the index entry / storage dir exists; the copy targets the cwd.
 *
 * Called after the picker returns, a concurrent attach sees the now-existing
 * index entry and writes straight into the real folder — no error, and
 * the file lands where the user will look for it.
 */
export function resolveUploadsTarget(sessionId: string): UploadsTarget {
  const entry = getSessionEntry(sessionId)
  let cwdForUploads: string
  if (entry) {
    // Materialise the index entry / storage dir exactly as before.
    ensureSessionDir(sessionId)
    // #192: uploads live with the agent cwd under library/files/<id>/ (they
    // survive the session's storage folder, which keeps only transcripts).
    cwdForUploads = resolveSessionCwd(sessionId, getSessionsDataRoot())
  } else {
    cwdForUploads = sessionStagingRootAbs(sessionId)
  }
  const uploadsDir = join(cwdForUploads, 'uploads')
  mkdirSync(uploadsDir, { recursive: true })
  return { cwdForUploads, uploadsDir }
}
