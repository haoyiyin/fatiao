import { mkdirSync } from 'fs'
import { join } from 'path'
import { ensureSessionDir, getSessionEntry, sessionStagingRootAbs } from './store'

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
 * Called after the picker returns, a concurrent attach sees the now-existing
 * index entry and writes straight into the real session folder — no error, and
 * the file lands where the user will look for it.
 */
export function resolveUploadsTarget(sessionId: string): UploadsTarget {
  const entry = getSessionEntry(sessionId)
  const cwdForUploads = entry
    ? ensureSessionDir(sessionId).absolutePath
    : sessionStagingRootAbs(sessionId)
  const uploadsDir = join(cwdForUploads, 'uploads')
  mkdirSync(uploadsDir, { recursive: true })
  return { cwdForUploads, uploadsDir }
}
