/**
 * workspaceExportDeliver.ts — the "where do you want it?" phase of the slides-workspace ⬇ export.
 *
 * The workspace export GENERATES the file first (`exportWorkspacePdf` / `exportWorkspacePptx` in
 * `artifact/workspaceExport.ts`: live WebContentsView → measured model → pptx / printToPDF → pdf)
 * and only then asks the user where to put it, so a slow render never sits in front of a modal.
 *
 * Delivery is deliberately decoupled from generation: this module takes the finished buffer plus an
 * injectable save dialog / writer / card poster, which is exactly what
 * `workspaceExportDeliver.selfcheck.mjs` drives without electron. The REAL dialog is
 * `artifact/ipc.ts`'s lifecycle-bound `runExportSaveDialog` (reused, not re-implemented — see
 * `workspace/ipc.ts`), whose outcome shape this module mirrors structurally so it stays plain-node
 * importable.
 *
 * Card contract: the session-dir copy is written and carded in EVERY outcome (picked / canceled /
 * dialog error / write error). Losing the card on cancel would silently drop the exported deck from
 * the session; the user-chosen path is an ADDITIONAL copy on top of that.
 */
import { join } from 'node:path'

export type WorkspaceDeliverFormat = 'pdf' | 'pptx'

export type WorkspaceSaveOptions = {
  title: string
  defaultPath: string
  filters: { name: string; extensions: string[] }[]
}
/** Structural mirror of `artifact/ipc.ts`'s `ExportDialogOutcome`. `error` is never fatal here. */
export type WorkspaceSaveOutcome =
  | { kind: 'ok'; canceled: boolean; filePath?: string }
  | { kind: 'error'; message: string; reason: string }

export type WorkspaceDeliverDeps = {
  showSaveDialog: (options: WorkspaceSaveOptions) => Promise<WorkspaceSaveOutcome>
  /** Atomic writer (main injects `writeFileAtomicSync`; the selfcheck records paths). */
  writeFile: (absPath: string, buffer: Buffer) => void
  /** Post the artifact card for the session-dir copy. Returns the artifact id when one was made. */
  postCard: (absPath: string) => Promise<string | undefined>
  log?: (message: string) => void
}

export type WorkspaceDeliverResult = {
  /** Durable copy's path: the user-picked path when it was written, else the session-dir copy. */
  savedPath: string
  /** True when no external copy was written (dismissed / dialog error / nothing chosen). */
  canceled: boolean
  /** Artifact id of the card posted for the session-dir copy. */
  cardId?: string
  /** Non-fatal dialog failure (session copy + card still happened). */
  dialogError?: string
  /** Non-fatal failure writing the user-picked path (session copy + card survive). */
  writeError?: string
}

const INVALID_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g

/**
 * One filename-safe segment: path separators / reserved chars / control chars become `-`, and a
 * trailing dot/space is trimmed (Windows rejects those). Empty input → `''` (caller drops it).
 */
export function sanitizeExportNameSegment(raw: string): string {
  return String(raw ?? '')
    .replace(INVALID_NAME_CHARS, '-')
    .replace(/[\s.]+$/, '')
    .trim()
}

/**
 * Default save-dialog file name: `<project>-<slide>.<ext>` (e.g. `my-deck-cover.pptx`). Falls back
 * to whichever segment exists, then `slides` for a nameless project.
 */
export function buildWorkspaceExportFileName(
  projectName: string,
  slideId: string,
  format: WorkspaceDeliverFormat,
): string {
  const parts = [sanitizeExportNameSegment(projectName), sanitizeExportNameSegment(slideId)].filter(Boolean)
  return `${parts.length ? parts.join('-') : 'slides'}.${format}`
}

/** Slide id from the workspace tab URL (`/s/<id>`); `''` for the gallery / project root. */
export function slideIdFromWorkspaceUrl(url: string | undefined): string {
  const m = /\/s\/([^/?#]+)/.exec(String(url ?? ''))
  if (!m) return ''
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Deliver a finished export buffer. Order (dialog first, after the caller already rendered the
 * buffer): ask → session-dir copy (the card source) → card → optional external copy. The card is
 * posted in EVERY outcome; cancel/error only decide whether an ADDITIONAL copy lands on the
 * user-supplied path.
 */
export async function deliverWorkspaceExport(
  opts: {
    /**
     * Save-dialog caption, resolved by the CALLER (`exportDialogTitle('export')` in
     * `workspace/ipc.ts`). REQUIRED on purpose: a default here would re-introduce the H50 bug where
     * an en UI still saw a zh caption.
     */
    title: string
    buffer: Buffer
    sessionAbs: string
    defaultDir: string
    defaultName: string
    format: WorkspaceDeliverFormat
  },
  deps: WorkspaceDeliverDeps,
): Promise<WorkspaceDeliverResult> {
  const log = deps.log ?? ((): void => {})
  let chosen: string | undefined
  let dialogError: string | undefined
  try {
    const outcome = await deps.showSaveDialog({
      title: opts.title,
      defaultPath: join(opts.defaultDir, opts.defaultName),
      filters: [{ name: opts.format.toUpperCase(), extensions: [opts.format] }],
    })
    if (outcome.kind === 'error') dialogError = outcome.message
    else if (!outcome.canceled && outcome.filePath) chosen = outcome.filePath
  } catch (err) {
    dialogError = errorMessage(err)
  }

  // Session copy + card happen for selected / canceled / dialog-error alike: the card must never
  // depend on the user making a choice (that was the pre-dialog behavior and must stay).
  let savedPath = opts.sessionAbs
  try {
    deps.writeFile(opts.sessionAbs, opts.buffer)
  } catch (err) {
    log(`session copy write failed (${opts.sessionAbs}): ${errorMessage(err)}`)
  }
  let cardId: string | undefined
  try {
    cardId = await deps.postCard(opts.sessionAbs)
  } catch (err) {
    log(`card post failed (${opts.sessionAbs}): ${errorMessage(err)}`)
  }

  let writeError: string | undefined
  if (chosen) {
    try {
      deps.writeFile(chosen, opts.buffer)
      savedPath = chosen
    } catch (err) {
      writeError = errorMessage(err)
      log(`chosen path write failed (${chosen}): ${writeError}`)
    }
  } else if (dialogError) {
    log(`save dialog failed, kept the session copy: ${dialogError}`)
  } else {
    log(`save dialog canceled, kept the session copy: ${opts.sessionAbs}`)
  }

  return {
    savedPath,
    canceled: chosen === undefined,
    ...(cardId ? { cardId } : {}),
    ...(dialogError ? { dialogError } : {}),
    ...(writeError ? { writeError } : {}),
  }
}
