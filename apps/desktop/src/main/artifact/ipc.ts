import { app, ipcMain, BrowserWindow, dialog, shell } from 'electron'
import { z } from 'zod'
import { FatiaoErrorCode, FatiaoErrorMessageZh, fatiaoCodeOf } from '@fatiao/shared'
import {
  ArtifactContentSchema,
  ArtifactDocument,
  type ArtifactContent,
  type ArtifactFormatType,
  type ArtifactDocumentType,
  type ArtifactMetaType,
} from './schema'
import {
  genArtifactId,
  listArtifactMeta,
  loadArtifact,
  saveArtifact,
  deleteArtifact,
  assertSafeArtifactId,
  resolveArtifactPath,
  resolveArtifactPathForSession,
  artifactStoreDir,
  listArtifactMetaAll,
  artifactDocExists,
  renameArtifact,
} from './store'
import { exportArtifactFile, exportFileName, resolveExportFormat, withExportTimeout, ExportTimeoutError, ExportCanceledError, resolveExportTotalTimeoutMs, resolveExportTimeoutMs, MAX_TIMER_MS } from './export'
import { ingestOffice, officeFileContent, persistDeckMedia, type OfficeExt } from './officeIngest'
import { ensurePdfGenerated } from './pdf/generate'
import { readFileSync, statSync, existsSync, rmSync } from 'fs'
import { basename, extname, isAbsolute, join } from 'path'
import { writeFileAtomicSync, copyFileAtomicSync } from './writeAtomic'
import { readTextPreview } from './textPreview'
import { isTrustedSender } from '../agentIpc'
import { readMediaFile } from './pptxMedia'
import { CURRENT_PIPELINE_VERSION } from './officeModel'
import { findProjectRoot } from '../workspace/protocol'
import { exportDialogTitle } from './exportDialogTitle'
import { exportDialogMessage } from './exportDialogMessage'

/**
 * #192 (`artifact:deleteMany` helper): delete the real file an artifact owned — but only
 * when it lives inside `library/` (a projectPath session's file is the user's own and
 * is never touched). Returns true when the file was actually removed.
 */
export function deleteOwnedLibraryFile(abs: string): boolean {
  try {
    const rootNorm = artifactStoreDir().replace(/\\/g, '/').replace(/\/+$/, '')
    const norm = abs.replace(/\\/g, '/')
    if (!norm.startsWith(rootNorm + '/')) return false
    rmSync(abs, { force: true })
    return true
  } catch {
    return false
  }
}

// ponytail: hydrate cache avoids re-parsing same bytes on re-hydrate/fail-open retries
// ceiling: unbounded Map; upgrade to LRU+disk when process churn or large files dominate
const hydrateCache = new Map<string, { mtimeMs: number; size: number; result: { format: ArtifactDocumentType['format']; content: ArtifactDocumentType['content'] } }>()
export function __testClearHydrateCache(): void { hydrateCache.clear() }
async function cachedIngestOffice(opts: { abs: string; ext: OfficeExt; relPath: string; name?: string; size?: number; mime?: string }): Promise<{ content: ArtifactContent; format: ArtifactFormatType; failure?: { code: string; message: string } }> {
  try {
    const st = statSync(opts.abs)
    const key = opts.abs
    const hit = hydrateCache.get(key)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result as unknown as { content: ArtifactContent; format: ArtifactFormatType; failure?: { code: string; message: string } }
    const r = await ingestOffice(opts)
    if (r.content.format === 'doc' || r.content.format === 'deck' || r.content.format === 'sheet' || r.content.format === 'spreadsheet' || r.content.format === 'html') {
      hydrateCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, result: r as unknown as { format: ArtifactDocumentType['format']; content: ArtifactDocumentType['content'] } })
    }
    return r
  } catch { return ingestOffice(opts) }
}
import { onImportJobDone } from '../agent/sandbox/importJobRegistry'
import { appendDiag } from '../agent/agentDiag'


// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── Export save dialog (lifecycle-bound, one-per-window) ──
// `dialog.showSaveDialog` has no timeout by design (a human decides), but if the owning
// window dies while it is open the awaiting `artifact:export` handler stayed pending
// forever (real-machine: md 503.6s / pdf 436.1s — no file, no error, no timeout log).
// Bind the dialog to the window lifecycle and allow at most one dialog per window.
// ponytail: no auto-timeout on the user-facing dialog — that is a product decision kept human.
export type ExportDialogWindow = {
  isDestroyed?: () => boolean
  // Electron's BrowserWindow.once/removeListener are heavily overloaded; a single loose
  // signature keeps BrowserWindow structurally assignable (the helper only ever emits 'closed').
  once?: (...args: any[]) => unknown
  removeListener?: (...args: any[]) => unknown
}
export type ExportDialogOptions = {
  title: string
  defaultPath: string
  filters: { name: string; extensions: string[] }[]
}
export type ExportDialogDeps = {
  showSaveDialog: (win: ExportDialogWindow, options: ExportDialogOptions) => Promise<{ canceled: boolean; filePath?: string }>
  appendDiag: (dataRoot: string, entry: Record<string, unknown>) => void
  dataRoot: string
}
export type ExportDialogOutcome =
  | { kind: 'ok'; canceled: boolean; filePath?: string }
  | { kind: 'error'; code: string; message: string; reason: 'window-closed' | 'superseded' | 'dialog-error' }

// A record is only released when its own dialog settles. The panel itself has NO timeout:
// a human decides, and an unattended dialog must wait forever (product decision). Only the
// window dying releases it, which is what makes the one-per-window rule safe.
type PendingExportDialog = (outcome: ExportDialogOutcome) => void
const pendingExportDialogs = new WeakMap<object, PendingExportDialog>()

// ── Export dialog default directory (macOS: a BARE defaultPath opens at the volume root) ──
// `dialog.showSaveDialog({ defaultPath: 'qa-report.md' })` made the macOS panel open at
// "Macintosh HD" (the volume root); answering it wrote `/qa-report.md.<n>.tmp` → EROFS. Windows and
// Linux fall back to the last-used directory, which is why only mac reproduced it. Every default
// path is therefore anchored to a writable, predictable folder, resolved FRESH per call: `getPath`
// is never cached and nothing path-shaped lives at module scope (see exportDialogDefault.selfcheck.mjs).
export type ExportDefaultDirGetPath = (name: 'downloads' | 'documents' | 'home') => string

/** Fallback order for the dialog's base directory. A LIST, never a resolved value. */
const EXPORT_DIALOG_DIR_ORDER: readonly ('downloads' | 'documents' | 'home')[] = ['downloads', 'documents', 'home']

/**
 * First usable writable base directory: `downloads` → `documents` → `home`.
 * `getPath` may THROW (a platform/machine without a Downloads folder) or answer '' — both just move
 * on to the next candidate. A non-absolute answer is rejected too (joining it would leave the panel
 * unanchored), and so is the VOLUME ROOT: `join('/', name)` is literally the EROFS failure this
 * exists to prevent. Returns '' only when every candidate failed; the caller then keeps the bare
 * name rather than inventing a directory.
 */
export function resolveExportDefaultDir(getPath: ExportDefaultDirGetPath): string {
  for (const name of EXPORT_DIALOG_DIR_ORDER) {
    try {
      const dir = getPath(name)
      if (typeof dir !== 'string' || dir === '' || !isAbsolute(dir)) continue
      const trimmed = dir.replace(/[\\/]+$/, '')
      if (trimmed === '' || /^[A-Za-z]:$/i.test(trimmed)) continue
      return dir
    } catch {
      // no such folder on this platform — try the next candidate
    }
  }
  return ''
}

/**
 * `defaultPath` for the export / save-as panel: `<base>/<file name>`, never a bare name.
 * The name is reduced to its LEAF on either separator (dropping ''/'.'/'..' segments) so even a
 * caller that hands over a raw title cannot escape the base — `exportFileName` (export.ts) already
 * does this and stays untouched; this is the belt-and-braces second layer, exercised directly by
 * `exportDefaultDir.selfcheck.mjs`. When no writable base dir could be resolved the bare name is
 * kept (pre-fix behaviour) rather than inventing a directory.
 */
export function exportDialogDefaultPath(fileName: string, getPath: ExportDefaultDirGetPath): string {
  const base = resolveExportDefaultDir(getPath)
  const name = fileName.split(/[\\/]/).filter((s) => s !== '' && s !== '.' && s !== '..').pop() ?? ''
  if (name === '') return base
  if (base === '') return name
  return join(base, name)
}

/** The real thing: the live `app.getPath` chain, re-resolved on every dialog call (no caching). */
function systemExportDefaultPath(fileName: string): string {
  return exportDialogDefaultPath(fileName, (name) => app.getPath(name))
}

// Copy is resolved per call (not once at module load) so a mid-session language switch reaches
// the very next refusal — same lifecycle as `exportDialogTitle(...)` at the dialog call sites.

export async function runExportSaveDialog(
  win: ExportDialogWindow,
  options: ExportDialogOptions,
  deps: ExportDialogDeps,
): Promise<ExportDialogOutcome> {
  const startedAt = Date.now()
  const diag = (entry: Record<string, unknown>): void => {
    if (!deps.dataRoot) return
    try { deps.appendDiag(deps.dataRoot, entry) } catch {}
  }
  const endDiag = (o: ExportDialogOutcome): void => {
    diag({
      phase: 'artifact.export_dialog_end',
      elapsedMs: Date.now() - startedAt,
      canceled: o.kind === 'ok' ? o.canceled : true,
      outcome: o.kind,
      ...(o.kind === 'error' ? { reason: o.reason } : {}),
    })
  }
  const windowClosed = (): ExportDialogOutcome => ({
    kind: 'error',
    code: FatiaoErrorCode.ARTIFACT_EXPORT_FAILED,
    message: exportDialogMessage('windowClosed'),
    reason: 'window-closed',
  })

  diag({ phase: 'artifact.export_dialog_begin', defaultPath: options.defaultPath })

  // Rule 2: at most one dialog per window. A second request while a panel is
  // still open fails FAST — on macOS the new panel would queue behind the
  // still-open sheet, so the new invocation stayed pending for minutes and the
  // late settle was indistinguishable from a real cancel (MAC-EXPORT-10).
  // The first invocation keeps its panel; it settles normally and exports
  // work again as soon as the user answers it.
  //
  // issue #154 (b): the refusal is NOT a cancel — the second export never started. It used to answer
  // `E_ARTIFACT_EXPORT_FAILED` + zh `导出已取消：该窗口已有导出对话框。`, i.e. it both lied about
  // cancelling something and ignored the UI locale. Now: E_ARTIFACT_EXPORT_BUSY + localized copy that
  // names the open dialog. The `reason: 'superseded'` string stays (diag + selfcheck key off it).
  if (pendingExportDialogs.has(win)) {
    diag({ phase: 'artifact.export_dialog_rule2_superseded' })
    const busy: ExportDialogOutcome = {
      kind: 'error',
      code: FatiaoErrorCode.ARTIFACT_EXPORT_BUSY,
      message: exportDialogMessage('busy'),
      reason: 'superseded',
    }
    endDiag(busy)
    return busy
  }

  // Rule 1 (pre-check): window already gone before we even ask for a dialog.
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) {
    diag({ phase: 'artifact.export_dialog_rule1_window_closed' })
    const o = windowClosed()
    endDiag(o)
    return o
  }

  return await new Promise<ExportDialogOutcome>((resolve) => {
    let settled = false
    // Identity-scoped: a record that was evicted must never delete the record that took its
    // place — otherwise a late settle would reopen the leak for the new one.
    const clearPending = (): void => {
      if (pendingExportDialogs.get(win) === finish) pendingExportDialogs.delete(win)
    }
    const finish = (o: ExportDialogOutcome): void => {
      if (settled) return
      settled = true
      clearPending()
      if (typeof win.removeListener === 'function') win.removeListener('closed', onClosed)
      endDiag(o)
      resolve(o)
    }
    const onClosed = (): void => {
      diag({ phase: 'artifact.export_dialog_rule1_window_closed' })
      finish(windowClosed())
    }
    pendingExportDialogs.set(win, finish)
    if (typeof win.once === 'function') win.once('closed', onClosed)
    Promise.resolve()
      .then(() => deps.showSaveDialog(win, options))
      .then((r) => finish({ kind: 'ok', canceled: r.canceled === true, ...(r.filePath ? { filePath: r.filePath } : {}) }))
      .catch((err) => finish({
        kind: 'error',
        code: FatiaoErrorCode.ARTIFACT_EXPORT_FAILED,
        message: err instanceof Error ? err.message : String(err),
        reason: 'dialog-error',
      }))
      // Backstop for the lane's rule: a reject/close of the underlying dialog must release the slot
      // even if `finish` already short-circuited (settled) or was superseded by a newer record.
      .finally(clearPending)
  })
}

// ── Export cancel registry (issue #154 c) ──
// In-flight exports keyed by renderer (webContents id). `artifact:export:cancel` only ever touches the
// CALLING sender's entries, so another window can never cancel this window's export.
// The registry is a small exported unit on purpose: `exportCancel.selfcheck.mjs` drives it directly
// (headless, no electron, no whole handler) instead of re-implementing the wiring.
//
// One sender can briefly own two entries: a second export that rule 2 refuses fails fast but registers
// its gate first (the spec's "register before the dialog"). A plain single-slot map would let that
// short-lived gate steal the still-running export's cancellability when it disposes, so this is a SET
// per sender. Deviation from the spec's `Map<number, () => void>` — same public behaviour, no theft.
const exportCancellers = new Map<number, Set<() => void>>()

export interface ExportCancelGate {
  /** True once a cancel request landed. Checked before EVERY write. */
  canceled(): boolean
  /**
   * Await `work` but reject with `ExportCanceledError` as soon as a cancel lands, so the caller can
   * answer `{canceled:true}` without waiting for a render that may take minutes.
   */
  race<T>(work: Promise<T>): Promise<T>
  /** Drop this export's canceller (identity-scoped: never disturbs another export's). */
  dispose(): void
}

/**
 * Begin one cancelable export for `webContentsId`.
 *
 * `onCancel` runs synchronously when the cancel request arrives — `artifact:export` uses it to settle
 * a still-open save-dialog record, because Electron cannot dismiss a native panel programmatically
 * (so cancel during the dialog phase takes effect when the panel is answered).
 */
export function createExportCancelGate(webContentsId: number, onCancel?: () => void): ExportCancelGate {
  let canceled = false
  let rejectGate: ((err: unknown) => void) | null = null
  const gate = new Promise<never>((_resolve, reject) => {
    rejectGate = reject
  })
  // A cancel that lands while the caller is NOT racing the gate (e.g. during the save dialog) must
  // not surface as an unhandled rejection — its only consumer is `race()`.
  gate.catch(() => {})

  const cancel = (): void => {
    if (canceled) return
    canceled = true
    try {
      onCancel?.()
    } catch {
      /* the flag must still flip even if settling the dialog record throws */
    }
    rejectGate?.(new ExportCanceledError())
  }
  const set = exportCancellers.get(webContentsId) ?? new Set<() => void>()
  set.add(cancel)
  exportCancellers.set(webContentsId, set)

  return {
    canceled: () => canceled,
    race<T>(work: Promise<T>): Promise<T> {
      if (canceled) return Promise.reject(new ExportCanceledError())
      // The loser of the race is abandoned, not observed: swallow its later rejection so a render
      // that fails AFTER the user cancelled cannot crash the process as an unhandled rejection.
      work.catch(() => {})
      return Promise.race([work, gate]) as Promise<T>
    },
    dispose(): void {
      const live = exportCancellers.get(webContentsId)
      if (!live) return
      live.delete(cancel)
      if (live.size === 0) exportCancellers.delete(webContentsId)
    },
  }
}

/**
 * Cancel every in-flight export of `webContentsId` (the `artifact:export:cancel` handler's whole body).
 * Returns true when something was in flight, false when there was nothing to cancel — the renderer
 * treats both as "no export is running anymore", so pressing Cancel twice is harmless.
 */
export function requestExportCancel(webContentsId: number): boolean {
  const set = exportCancellers.get(webContentsId)
  if (!set || set.size === 0) return false
  // Clear first: one cancel request cancels the exports it found, and the next export in this window
  // must register its own canceller (and stay cancellable on its own).
  exportCancellers.delete(webContentsId)
  for (const cancel of set) cancel()
  return true
}

/**
 * Settle the window's still-open save-dialog record as "canceled" so the awaiting `artifact:export`
 * stops without writing a file. Returns whether a record was pending.
 */
export function cancelPendingExportDialog(win: ExportDialogWindow): boolean {
  const finish = pendingExportDialogs.get(win)
  if (!finish) return false
  finish({ kind: 'ok', canceled: true })
  return true
}

// Rule 5: surface a format downgrade (requested xlsx but resolved to md) on the success payload.
// Present ONLY for an actual downgrade — empty object otherwise, so existing callers are unaffected.
export function exportDegradeMarker(
  requestedExt: string | undefined,
  resolvedExt: string,
): { requestedExt?: string; degraded?: true } {
  if (!requestedExt || requestedExt === resolvedExt) return {}
  return { requestedExt, degraded: true }
}


// ── Notify / broadcast ──

let getMainWindow: (() => BrowserWindow | null) | null = null

/**
 * #157: one shape for every `artifact:changed` broadcast. `deleted` is OPTIONAL and only the
 * `artifact:delete` handler sets it — create/update payloads stay byte-identical (the field is
 * absent, not `false`), so the renderer's append/update branches keep matching them.
 *
 * Without this marker the renderer saw a delete as "an existing id got new meta" and kept the
 * card (ghost card, survives reload because the session store is persisted); clicking it opened
 * a panel reading `Artifact not found`.
 */
type ArtifactChangedPayload = {
  id: string
  artifactId: string
  sessionId: string
  meta: ArtifactMetaType
  deleted?: true
}

function broadcastArtifactChanged(
  payload: ArtifactChangedPayload,
  attempt = 1,
): void {
  const wnd = getMainWindow?.()
  if (wnd && !wnd.isDestroyed()) {
    wnd.webContents.send('artifact:changed', payload)
    const drOk = process.env['FATIAO_DATA_ROOT'] ?? ''
    if (drOk) {
      try {
        appendDiag(drOk, {
          phase: 'artifact.broadcast_ok',
          artifactId: payload.artifactId,
          sessionId: payload.sessionId,
          attempt,
        })
      } catch {}
    }
    return
  }
  const reason = !wnd ? 'wnd_null' : 'wnd_destroyed'
  const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
  if (dr) {
    try {
      appendDiag(dr, {
        phase: 'artifact.broadcast_failed',
        artifactId: payload.artifactId,
        sessionId: payload.sessionId,
        attempt,
        reason,
      })
    } catch {}
  }
  if (attempt < 4) {
    const delay = attempt === 1 ? 200 : attempt === 2 ? 500 : 1000
    setTimeout(() => broadcastArtifactChanged(payload, attempt + 1), delay)
  }
}
// test-only: allow selfcheck to drive broadcast without electron window
export function __testBroadcastArtifactChanged(
  payload: ArtifactChangedPayload,
  attempt = 1,
): void {
  broadcastArtifactChanged(payload, attempt)
}
export function __testSetGetMainWindow(fn: (() => BrowserWindow | null) | null): void {
  getMainWindow = fn as unknown as typeof getMainWindow
}

// Module-level notifier for agent-tool writes. tools.ts reads it via getArtifactChangeNotifier()
// (static import of ipc.ts is fine — ipc.ts never imports tools.ts); wiring happens inside
// registerArtifactIpc so the broadcast re-derives meta from the saved doc.
let artifactChangeNotifier: ((change: { artifactId: string; sessionId: string }) => void) | null = null
let importJobDoneUnsub: (() => void) | null = null

export function setArtifactChangeNotifier(
  fn: ((change: { artifactId: string; sessionId: string }) => void) | null,
): void {
  artifactChangeNotifier = fn
}

export function getArtifactChangeNotifier(): ((change: { artifactId: string; sessionId: string }) => void) | null {
  return artifactChangeNotifier
}

// ── IPC registration ──

export function registerArtifactIpc(getWin: () => BrowserWindow | null): void {
  getMainWindow = getWin

  // C2 slice-2: async job done → reuse existing artifact push channel.
  // status==='done' && artifactId → re-derive meta via notifier; error/cancelled: no card.
  if (importJobDoneUnsub) { try { importJobDoneUnsub() } catch {} importJobDoneUnsub = null }
  importJobDoneUnsub = onImportJobDone((e) => {
    if (e.status !== 'done' || !e.artifactId) return
    const n = getArtifactChangeNotifier()
    if (n) n({ artifactId: e.artifactId, sessionId: e.sessionId })
  })

  // Wire the agent-tool notifier (tools.ts create/update) to a real broadcast.
  // Meta is re-derived from the saved doc so the renderer gets a consistent payload.
  setArtifactChangeNotifier(async (change) => {
    try {
      let doc = await loadArtifact(change.artifactId)
      if (!doc) {
        const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
        if (dr) {
          try {
            appendDiag(dr, {
              phase: 'artifact.broadcast_failed',
              artifactId: change.artifactId,
              sessionId: change.sessionId,
              attempt: 1,
              reason: 'load_null',
            })
          } catch {}
        }
        // file just written may not yet be visible — one short retry (fail-open)
        await new Promise<void>((r) => setTimeout(r, 120))
        doc = await loadArtifact(change.artifactId)
        if (!doc) {
          if (dr) {
            try {
              appendDiag(dr, {
                phase: 'artifact.broadcast_failed',
                artifactId: change.artifactId,
                sessionId: change.sessionId,
                attempt: 2,
                reason: 'load_null',
              })
            } catch {}
          }
          return
        }
      }
      broadcastArtifactChanged({
        id: doc.id,
        artifactId: doc.id,
        sessionId: doc.sessionId,
        meta: {
          id: doc.id,
          sessionId: doc.sessionId,
          format: doc.format,
          title: doc.title,
          status: doc.status,
          updatedAt: doc.updatedAt,
          sizeHint: JSON.stringify(doc.content).length,
        },
      })
    } catch (err) {
      // Corrupt/missing artifact file must never take down main (unhandledRejection).
      console.warn('[artifact] change notifier failed:', err)
    }
  })

  // ── artifact:list ──
  const ListParams = z.object({
    sessionId: z.string().min(1),
  })

  ipcMain.handle('artifact:list', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = ListParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId } = parsed.data
      assertSafeArtifactId(sessionId) // ensure sessionId doesn't traverse
      const items = listArtifactMeta({ sessionId })
      return success(items)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:get ──
  const GetParams = z.object({
    id: z.string().min(1),
  })

  ipcMain.handle('artifact:get', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = GetParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id } = parsed.data
      assertSafeArtifactId(id)
      const doc = await loadArtifact(id)
      if (!doc) {
        return failure(
          '产物不存在或已被删除。',
          FatiaoErrorCode.ARTIFACT_NOT_FOUND,
        )
      }
      // Legacy cards: doc/deck → md/html (idempotent, persisted). Fail → read-only fallback (original content).
      // 注意：'sheet' 已是一等格式（导入 .xlsx 的全表模型），不能在这里被迁移成 spreadsheet —— 那会只留第一张表。
      if (doc.content.format === 'doc' || doc.content.format === 'deck') {
        try {
          let converted: { format: ArtifactDocumentType['format']; content: ArtifactDocumentType['content'] } | null = null
          if (doc.content.format === 'doc') {
            const dm = (doc.content as { doc?: unknown }).doc as { blocks?: unknown[] } | undefined
            if (dm && Array.isArray(dm.blocks)) {
              const { renderDoc } = await import('./renderDoc')
              // md via convert? doc already parsed — render to html then html→? Actually SoR wants markdown for docs
              // Reuse renderDoc html as markdown-ish fallback if mdModel not available: emit html for now, A1/A3 will normalize
              // Minimal: render to markdown-like text via blocks join
              const blocks = dm.blocks as Array<{ kind: string; runs?: Array<{ text: string }> }>
              const lines = blocks.map(b => (b.runs ?? []).map(r => r.text).join('')).join('\n\n')
              converted = { format: 'document' as const, content: { format: 'document' as const, markdown: lines } as ArtifactDocumentType['content'] }
            }
          } else if (doc.content.format === 'deck') {
            const deck = (doc.content as { deck?: unknown }).deck as unknown
            if (deck) {
              const { renderDeck } = await import('./renderDeck')
              const html = renderDeck(deck as Parameters<typeof renderDeck>[0])
              converted = { format: 'html' as const, content: { format: 'html' as const, html } as ArtifactDocumentType['content'] }
            }
          }
          if (converted) {
            const next: ArtifactDocumentType = { ...doc, format: converted.format, content: converted.content, updatedAt: Date.now(), pipelineVersion: CURRENT_PIPELINE_VERSION }
            const parsed = ArtifactDocument.safeParse(next)
            if (parsed.success) { await saveArtifact(parsed.data); const n = getArtifactChangeNotifier(); if(n) n({artifactId: parsed.data.id, sessionId: parsed.data.sessionId}); return success(parsed.data) }
          }
        } catch {}
        // fail-open: return original with read-only hint (no white screen)
      }
      if (doc.content.format === 'office') {
        const persist = async (ingested: { format: ArtifactDocumentType['format']; content: ArtifactDocumentType['content'] }) => {
          const next: ArtifactDocumentType = {
            ...doc,
            format: ingested.format,
            content: ingested.content,
            updatedAt: Date.now(),
            sourcePath: doc.sourcePath ?? (doc.content.format === 'image' || doc.content.format === 'file' ? doc.content.path : undefined),
            pipelineVersion: CURRENT_PIPELINE_VERSION,
          }
          await saveArtifact(next)
          const notifier = getArtifactChangeNotifier()
          if (notifier) notifier({ artifactId: next.id, sessionId: next.sessionId })
          return next
        }
        try {
          const abs = resolveArtifactPath(doc.content.path)
          const ingested = await ingestOffice({
            abs,
            ext: ('.' + doc.content.sub) as OfficeExt,
            relPath: doc.content.path,
            name: doc.content.name,
            size: doc.content.size,
            mime: doc.content.mime,
          })
          const saved = await persist(ingested)
          if (doc.content.sub === 'pptx' && saved.content.format === 'deck') {
            try { await persistDeckMedia(saved.id, abs) } catch {}
          }
          return success(saved)
        } catch {
          const fallback = officeFileContent({
            path: doc.content.path,
            ext: ('.' + doc.content.sub) as OfficeExt,
            name: doc.content.name,
            size: doc.content.size,
            mime: doc.content.mime,
          })
          return success(await persist(fallback))
        }
      }
      // Lazy hydrate file-card office → converted content, KEEP document.format 'file'
      if (doc.format === 'file' && doc.content.format === 'file') {
        const c = doc.content
        const p = c.path
        const ext = extname(p).toLowerCase()
        // P1-D2: the legacy OLE extensions ride the same lazy-hydrate road; `ingestOffice` normalizes
        // them through the engine first (and reports E_OFFICE_* when it cannot).
        const officeExts: Record<string, OfficeExt> = { '.docx': '.docx', '.xlsx': '.xlsx', '.pptx': '.pptx', '.doc': '.doc', '.xls': '.xls', '.ppt': '.ppt' }
        const oe = officeExts[ext]
        if (oe) {
          try {
            const abs = resolveFileArtifactAbs(doc)
            let nextContent: ArtifactDocumentType['content'] | undefined
            if (oe === '.xlsx' || oe === '.xls') {
              const ingested = await cachedIngestOffice({ abs, ext: oe, relPath: p, name: c.name, size: c.size, mime: c.mime })
              if (ingested.content.format === 'sheet' || ingested.content.format === 'spreadsheet') nextContent = ingested.content
            } else {
              const ingested = await cachedIngestOffice({ abs, ext: oe, relPath: p, name: c.name, size: c.size, mime: c.mime })
              if (ingested.content.format === 'doc' || ingested.content.format === 'deck') nextContent = ingested.content
              else {
                let html: string | null = null
                if (ingested.content.format === 'html') html = (ingested.content as { html: string }).html
                if (!html) {
                  const cc = c as { previewHtml?: string; previewRef?: string }
                  if (typeof cc.previewHtml === 'string' && cc.previewHtml.trim()) html = cc.previewHtml
                  if (!html && typeof cc.previewRef === 'string' && (cc.previewRef === `library/${doc.id}.preview.html` || cc.previewRef === `artifacts/${doc.id}.preview.html`)) {
                    try {
                      const pref = resolveArtifactPath(cc.previewRef)
                      if (existsSync(pref)) html = readFileSync(pref, 'utf8')
                    } catch { /* leave html null */ }
                  }
                }
                if (html) nextContent = { format: 'html', html }
              }
            }
            if (nextContent) {
              const next = {
                ...doc,
                format: 'file' as const,
                content: nextContent,
                updatedAt: Date.now(),
                sourcePath: doc.sourcePath ?? p,
                pipelineVersion: CURRENT_PIPELINE_VERSION,
              }
              const parsed3 = ArtifactDocument.safeParse(next)
              if (parsed3.success) {
                await saveArtifact(parsed3.data)
                if ((oe === '.pptx' || oe === '.ppt') && parsed3.data.content.format === 'deck') {
                  try { await persistDeckMedia(parsed3.data.id, abs) } catch {}
                }
                const notifier = getArtifactChangeNotifier()
                if (notifier) notifier({ artifactId: parsed3.data.id, sessionId: parsed3.data.sessionId })
                return success(parsed3.data)
              }
            }
          } catch {
            // fail-open: return original file card
          }
        }
      }
      // Text/code cards (lane L1): attach the first bytes of a whitelisted text file so the
      // card can render a preview. Read-path augmentation only — never persisted.
      // B1: slides-project entries (`…/slides/<id>/index.tsx`) skip previewText — a stale
      // renderer must still not paint TSX as the card face.
      // Cwd-rooted entries (`slides/<id>/index.tsx`, no leading dir) miss '/slides/' checks;
      // probe BOTH path fields — deck cards keep sourcePath="*.pptx" while content.path holds the entry.
      if (doc.format === 'file' && doc.content.format === 'file') {
        try {
          const slidesEntry = [doc.sourcePath, doc.content.path].some((p) => typeof p === 'string' && /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(p.replace(/\\/g, '/')))
          if (!slidesEntry) {
            const abs = resolveFileArtifactAbs(doc)
            const previewText = readTextPreview(abs, extname(doc.content.path).toLowerCase())
            if (previewText) return success({ ...doc, content: { ...doc.content, previewText } })
          }
        } catch { /* missing/unreadable file → skeleton */ }
      }
      return success(doc)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:update ──
  const UpdateParams = z.object({
    id: z.string().min(1),
    content: z.unknown().optional(),
    title: z.string().min(1).max(200).optional(),
    status: z.enum(['draft', 'final']).optional(),
  })

  ipcMain.handle('artifact:update', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = UpdateParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id, content, title, status } = parsed.data
      assertSafeArtifactId(id)

      const existing = await loadArtifact(id)
      if (!existing) {
        return failure(
          '产物不存在或已被删除。',
          FatiaoErrorCode.ARTIFACT_NOT_FOUND,
        )
      }

      // If this is a PDF artifact and the content includes a new markdown
      // (different from the existing one), regenerate the PDF beforehand.
      let resolvedContent: unknown = content !== undefined ? content : existing.content
      if (
        content !== undefined &&
        typeof content === 'object' &&
        content !== null &&
        'format' in content &&
        (content as { format: string }).format === 'pdf' &&
        existing.content.format === 'pdf' &&
        'markdown' in (content as Record<string, unknown>) &&
        typeof (content as Record<string, unknown>).markdown === 'string' &&
        (content as Record<string, unknown>).markdown !== existing.content.markdown
      ) {
        // Pre-validate before spending a hidden-window printToPDF round trip.
        const contentCheck = ArtifactContentSchema.safeParse(content)
        if (!contentCheck.success) {
          return failure(
            contentCheck.error.issues[0]?.message ?? '无效的产物内容。',
            FatiaoErrorCode.ARTIFACT_INVALID_CONTENT,
          )
        }
        const { pdfFile } = await withExportTimeout(ensurePdfGenerated({
          id: existing.id,
          markdown: (content as Record<string, unknown>).markdown as string,
          pdfFile: existing.content.pdfFile,
        }), resolveExportTotalTimeoutMs())
        // Extracted text is tied to the old markdown — drop it so the next
        // preview re-extracts from the freshly generated PDF.
        const { text: _staleText, ...contentWithoutText } = content as Record<string, unknown> & { text?: unknown }
        resolvedContent = { ...contentWithoutText, pdfFile }
      }

      const updated: ArtifactDocumentType = {
        id: existing.id,
        sessionId: existing.sessionId,
        format: existing.format,
        createdAt: existing.createdAt,
        runId: existing.runId,
        sourceTool: existing.sourceTool,
        title: title ?? existing.title,
        status: status ?? existing.status,
        content: resolvedContent,
        updatedAt: Date.now(),
        sourcePath: existing.sourcePath,
        // P1-D1: an agent edit must not silently drop the fidelity preview (this literal does not
        // spread `existing`; unknown fields are stripped by ArtifactDocument.parse on the next load).
        fidelityPdfRef: existing.fidelityPdfRef,
        // P1-D1②: same for the preserved ORIGINAL copy — losing this ref would silently downgrade a
        // later PDF export from the engine road to Chromium.
        originalRef: existing.originalRef,
      } as ArtifactDocumentType

      // Full re-validate against schema
      const parsed2 = ArtifactDocument.safeParse(updated)
      if (!parsed2.success) return failure(formatZodError(parsed2.error))

      const meta = await saveArtifact(parsed2.data)
      broadcastArtifactChanged({
        id: meta.id,
        artifactId: meta.id,
        sessionId: meta.sessionId,
        meta,
      })
      return success(meta)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:create ──
  const CreateParams = z.object({
    sessionId: z.string().min(1),
    format: z.enum(['document', 'spreadsheet', 'app', 'pdf']),
    title: z.string().min(1).max(200),
    content: z.unknown(),
    status: z.enum(['draft', 'final']).optional(),
  })

  ipcMain.handle('artifact:create', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = CreateParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, format, title, content, status } = parsed.data
      assertSafeArtifactId(sessionId)

      const now = Date.now()
      // Build candidate doc
      const candidate = {
        id: genArtifactId(),
        sessionId,
        format,
        title,
        status: status ?? 'draft',
        createdAt: now,
        updatedAt: now,
        content,
      }

      // Validate full doc against schema
      const parsed2 = ArtifactDocument.safeParse(candidate)
      if (!parsed2.success) return failure(formatZodError(parsed2.error))

      const meta = await saveArtifact(parsed2.data)
      broadcastArtifactChanged({
        id: meta.id,
        artifactId: meta.id,
        sessionId: meta.sessionId,
        meta,
      })
      return success(meta)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:delete ──
  const DeleteParams = z.object({
    id: z.string().min(1),
  })

  ipcMain.handle('artifact:delete', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = DeleteParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id } = parsed.data
      assertSafeArtifactId(id)

      // Load meta before delete for broadcast payload
      const existing = await loadArtifact(id)
      const removed = await deleteArtifact(id)
      if (!removed) {
        return failure(
          '产物不存在或已被删除。',
          FatiaoErrorCode.ARTIFACT_NOT_FOUND,
        )
      }

      // Always broadcast delete so renderer removes stale views.
      // Use existing meta if load succeeded, otherwise minimal payload.
      // #157: `deleted: true` is what tells the renderer this is a REMOVAL, not a meta refresh —
      // without it the card survived every broadcast (and every reload). Keep the ordering: the
      // delete has already happened when this fires.
      broadcastArtifactChanged({
        id,
        artifactId: id,
        sessionId: existing?.sessionId ?? '',
        deleted: true,
        meta: existing
          ? {
              id,
              sessionId: existing.sessionId,
              format: existing.format,
              title: existing.title,
              status: existing.status,
              updatedAt: existing.updatedAt,
              sizeHint: 0,
            }
          : {
              id,
              sessionId: '',
              format: 'app' as const,
              title: '',
              status: 'draft' as const,
              updatedAt: Date.now(),
              sizeHint: 0,
            },
      })
      return success({ deleted: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:exists (issue #192 Library list path) ──
  // Cheap sync probe, no JSON parse: a Library with thousands of rows must not
  // load every doc on the main thread. L4's `library:list` calls this per row.
  ipcMain.handle('artifact:exists', async (_e, params: unknown): Promise<Result<{ exists: boolean }>> => {
    try {
      const parsed = FileIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const id = assertSafeArtifactId(parsed.data.id)
      return success({ exists: artifactDocExists(id) })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:rename (issue #192 §4.4) ──
  // Index title + doc title, and the on-disk file rename when the artifact owns
  // a file inside `library/` (a projectPath session's file is never touched).
  ipcMain.handle('artifact:rename', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = z
        .object({ id: z.string().min(1), title: z.string().min(1).max(200) })
        .safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const id = assertSafeArtifactId(parsed.data.id)
      const before = await loadArtifact(id)
      const r = await renameArtifact(id, parsed.data.title)
      broadcastArtifactChanged({
        id,
        artifactId: id,
        sessionId: r.meta.sessionId,
        meta: r.meta,
      })
      const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
      if (dr) {
        try {
          appendDiag(dr, {
            phase: 'library.rename',
            artifactId: id,
            fileRenamed: r.fileRenamed,
            ...(r.fileKept ? { fileKept: true } : {}),
          })
        } catch { /* diag never blocks */ }
      }
      void before
      return success({
        meta: r.meta,
        fileRenamed: r.fileRenamed,
        ...(r.fileKept ? { fileKept: true } : {}),
      })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:deleteMany (issue #192 Library batch delete) ──
  // Batch variant of `artifact:delete`: per-id failure isolation — one held doc
  // must not stop the rest. Each delete still broadcasts `deleted: true` so the
  // renderer's artifact event bus removes stale views.
  ipcMain.handle('artifact:deleteMany', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = z
        .object({ ids: z.array(z.string().min(1)).min(1).max(500) })
        .safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const ids = parsed.data.ids.map((raw) => assertSafeArtifactId(raw))
      const failed: { id: string; message: string }[] = []
      let deleted = 0
      for (const id of ids) {
        try {
          const doc = await loadArtifact(id)
          // #192: the owned real file goes too — but ONLY inside library/.
          if (doc?.content.format === 'file') {
            try {
              const raw = (doc.content as { path?: unknown }).path
              if (typeof raw === 'string' && raw) {
                const abs = resolveArtifactPathForSession(raw, doc.sessionId)
                deleteOwnedLibraryFile(abs)
              }
            } catch { /* owned-file cleanup is best-effort */ }
          }
          const removed = await deleteArtifact(id)
          if (!removed) {
            failed.push({ id, message: '产物不存在或已被删除。' })
            continue
          }
          deleted++
          broadcastArtifactChanged({
            id,
            artifactId: id,
            sessionId: doc?.sessionId ?? '',
            deleted: true,
            meta: doc
              ? {
                  id,
                  sessionId: doc.sessionId,
                  format: doc.format,
                  title: doc.title,
                  status: doc.status,
                  updatedAt: doc.updatedAt,
                  sizeHint: 0,
                }
              : {
                  id,
                  sessionId: '',
                  format: 'app' as const,
                  title: '',
                  status: 'draft' as const,
                  updatedAt: Date.now(),
                  sizeHint: 0,
                },
          })
        } catch (err) {
          failed.push({ id, message: err instanceof Error ? err.message : String(err) })
        }
      }
      return success({ deleted, failed })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:listAll (issue #192 Library data source) ──
  // The all-sessions, no-cap meta list. `artifact:list` stays session-scoped
  // and unchanged (§4.3); the Library reads from here.
  ipcMain.handle('artifact:listAll', async (): Promise<Result<unknown>> => {
    try {
      return success({ items: listArtifactMetaAll(), total: listArtifactMetaAll().length })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:getImage ──
  const GetImageParams = z.object({
    id: z.string().min(1),
  })

  // Renderer previews image artifacts via a data URL (renderer cannot read fs).
  ipcMain.handle('artifact:getImage', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = GetImageParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id } = parsed.data
      assertSafeArtifactId(id)
      const doc = await loadArtifact(id)
      if (!doc) return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      if (doc.content.format !== 'image') {
        return failure('Not an image artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }

      if (doc.content.dataUrl !== undefined) {
        return success({ dataUrl: doc.content.dataUrl })
      }
      if (!doc.content.path) {
        return failure('Image artifact has no source', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }
      const abs = resolveArtifactPathForSession(doc.content.path, doc.sessionId)
      if (!existsSync(abs)) return failure('图片文件不存在。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      const MAX_IMG = 12 * 1024 * 1024
      const size = statSync(abs).size
      if (size > MAX_IMG) return failure('图片过大，无法预览。', FatiaoErrorCode.ARTIFACT_OUTPUT_TOO_LARGE)
      const ext = extname(abs).toLowerCase().replace('.', '')
      const mime = ext === 'jpg' ? 'jpeg' : ext
      const dataUrl = `data:image/${mime};base64,${readFileSync(abs).toString('base64')}`
      return success({ dataUrl })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:getPdf ──
  const GetPdfParams = z.object({
    id: z.string().min(1),
  })

  // Renderer previews PDF artifacts via a data URL (renderer cannot read fs).
  ipcMain.handle('artifact:getPdf', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = GetPdfParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id } = parsed.data
      assertSafeArtifactId(id)
      const doc = await loadArtifact(id)
      if (!doc) return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      if (doc.content.format !== 'pdf') {
        // P1-D1: a converted digest may carry an engine-rendered fidelity preview of the ORIGINAL it
        // was imported from. Serve it through this SAME channel — the renderer already asks for a PDF
        // by artifact id, so no new IPC/preload surface is needed — so the user can look at the file
        // they were given instead of only at our re-rendered model. Since 2026-10-01 the ORIGINAL is
        // also kept (a copy under artifacts/, `originalRef`), so this preview is a convenience — the
        // export road can re-render the original from that copy when the bypass did not run.
        const ref = (doc as { fidelityPdfRef?: string }).fidelityPdfRef
        if (typeof ref !== 'string' || !ref) return failure('Not a PDF artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        const fAbs = resolveArtifactPath(ref)
        if (!existsSync(fAbs)) return failure('保真预览文件不存在。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        // Same ceiling as a PDF artifact preview: a preview that cannot be sent to the renderer is a
        // labelled miss, never a crashed panel.
        const fSize = statSync(fAbs).size
        if (fSize > 24 * 1024 * 1024) return failure('保真预览过大，无法预览。', FatiaoErrorCode.ARTIFACT_OUTPUT_TOO_LARGE)
        const fBuf = readFileSync(fAbs)
        return success({ dataUrl: `data:application/pdf;base64,${fBuf.toString('base64')}` })
      }

      // Resolve pdfFile: if stored and exists on disk, use it; otherwise regenerate.
      let pdfFileRel = doc.content.pdfFile ?? null
      if (pdfFileRel) {
        const abs = resolveArtifactPath(pdfFileRel)
        if (!existsSync(abs)) pdfFileRel = null
      }
      if (!pdfFileRel) {
        const result = await withExportTimeout(ensurePdfGenerated({
          id: doc.id,
          markdown: doc.content.markdown,
          pdfFile: doc.content.pdfFile,
        }), resolveExportTotalTimeoutMs())
        pdfFileRel = result.pdfFile
        // Persist updated pdfFile so later reads hit the cache.
        doc.content.pdfFile = pdfFileRel
        await saveArtifact(doc)
      }

      const abs = resolveArtifactPath(pdfFileRel)
      if (!existsSync(abs)) {
        return failure('PDF 文件生成失败。', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
      }

      const MAX_PDF = 24 * 1024 * 1024
      const size = statSync(abs).size
      if (size > MAX_PDF) {
        return failure('PDF 文件过大，无法预览。', FatiaoErrorCode.ARTIFACT_OUTPUT_TOO_LARGE)
      }

      const buf = readFileSync(abs)
      const dataUrl = `data:application/pdf;base64,${buf.toString('base64')}`
      return success({ dataUrl })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:export ──
  const ExportParams = z.object({
    id: z.string().min(1),
    binary: z.boolean().optional(),
    ext: z.enum(['pdf', 'pptx', 'docx', 'md', 'csv', 'xlsx']).optional(),
    // 多表工作簿导出 CSV 时必须点名要哪一张（export.ts 的 'sheet' 分支会校验）
    sheetName: z.string().min(1).optional(),
  })

  ipcMain.handle('artifact:export', async (e, params: unknown): Promise<Result<unknown>> => {
    // issue #154 (c): every export call registers a canceller keyed by ITS renderer id, before the
    // save dialog, and disposes it in the `finally`. A cancel request rejects the raced render promise
    // and settles a still-open save-dialog record, so this call returns `{canceled:true}` BEFORE any
    // `writeFileAtomicSync` — no file is written for a cancelled export.
    let dialogWin: ExportDialogWindow | null = null
    const gate = createExportCancelGate(e.sender.id, () => {
      if (dialogWin) cancelPendingExportDialog(dialogWin)
    })

    try {
      const parsed = ExportParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id, binary: binaryParam, ext, sheetName } = parsed.data
      assertSafeArtifactId(id)

      // S4.4: binary export default ON — S4.1 spike confirmed docx/xlsx/pptx bundles are valid.
      // Set FATIAO_OFFICE_EXPORT_BINARY=0 to force md/csv/txt fallback (v1 env-only escape hatch; no settings toggle yet).
      const binary = binaryParam ?? (process.env.FATIAO_OFFICE_EXPORT_BINARY === '0' ? false : true)

      const doc = await loadArtifact(id)
      if (!doc) {
        return failure(
          '产物不存在或已被删除。',
          FatiaoErrorCode.ARTIFACT_NOT_FOUND,
        )
      }

      if (doc.content.format === 'office') {
        const abs = resolveArtifactPath(doc.content.path)
        if (!existsSync(abs)) {
          return failure('源文件不存在。', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
        }

        const sub = doc.content.sub
        const win = getMainWindow?.()
        if (!win) {
          return failure('No main window available for save dialog', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
        }
        const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
        dialogWin = win
        const outcome = await runExportSaveDialog(win, {
          title: exportDialogTitle('export'),
          defaultPath: systemExportDefaultPath(exportFileName(doc.title, sub)),
          filters: [{ name: sub.toUpperCase(), extensions: [sub] }],
        }, {
          showSaveDialog: (w, o) => dialog.showSaveDialog(w as BrowserWindow, o),
          appendDiag,
          dataRoot: dr,
        })
        dialogWin = null
        if (outcome.kind === 'error') return failure(outcome.message, outcome.code)
        if (outcome.canceled || !outcome.filePath) {
          return success({ canceled: true })
        }
        // Cancel landed while the panel was open (or right after it was answered): still no write.
        if (gate.canceled()) return success({ canceled: true })
        writeFileAtomicSync(outcome.filePath, readFileSync(abs))
        return success({ path: outcome.filePath, ext: sub })
      }

      const format = resolveExportFormat(doc, binary, ext)
      const filterExt = format.ext.toUpperCase()
      const win = getMainWindow?.()
      if (!win) {
        return failure('No main window available for save dialog', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
      }

      const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
      dialogWin = win
      const outcome = await runExportSaveDialog(win, {
        title: exportDialogTitle('export'),
        defaultPath: systemExportDefaultPath(exportFileName(doc.title, format.ext)),
        filters: [{ name: filterExt, extensions: [format.ext] }],
      }, {
        showSaveDialog: (w, o) => dialog.showSaveDialog(w as BrowserWindow, o),
        appendDiag,
        dataRoot: dr,
      })
      dialogWin = null
      if (outcome.kind === 'error') return failure(outcome.message, outcome.code)
      if (outcome.canceled || !outcome.filePath) {
        return success({ canceled: true })
      }
      const filePath = outcome.filePath

      // 总墙上限只适用于走渲染队列的 PDF（队列内部同时施加 run-deadline 与总上限）；
      // 其它格式没有队列，必须继续用「单项 deadline」，否则单个卡死的导出会从 300s 放宽到总上限。
      const boundMs = format.ext === 'pdf' ? resolveExportTotalTimeoutMs() : resolveExportTimeoutMs()
      // issue #154 (c): cancel stops the WAITING here, not the render (printToPDF exposes no abort —
      // see the `ponytail:` ceiling in export.ts). The render may still finish; its bytes are dropped.
      const result = await gate.race(withExportTimeout(exportArtifactFile(doc, { binary, ext, sheetName }), boundMs))
      if (gate.canceled()) return success({ canceled: true })
      writeFileAtomicSync(filePath, result.buffer)

      return success({
        path: filePath,
        ext: format.ext,
        // Only present when resolveExportFormat actually downgraded the requested ext.
        ...exportDegradeMarker(ext, format.ext),
        // P0-B4: fail-open degradations (fonts/media/raster/engine), counted per kind. Empty = clean
        // export. The renderer only LABELS these — never fails the export for them.
        degradations: result.degradations ?? [],
        // PPTX only: extra fields, absent for every other format (existing consumers unaffected).
        ...(result.pptx ? { imageOnly: result.pptx.imageOnly, pptxCounts: result.pptx } : {}),
      })
    } catch (err) {
      // A cancel is a SUCCESS (the user asked for no file), never an error surfaced to the UI.
      if (err instanceof ExportCanceledError) return success({ canceled: true })
      const msg = err instanceof Error ? err.message : String(err)
      // 语义分码：超时 / 抛错自带的码（格式不支持等）/ 其余保持旧码兼容。
      if (err instanceof ExportTimeoutError) return failure(msg, FatiaoErrorCode.ARTIFACT_TIMEOUT)
      return failure(msg, fatiaoCodeOf(err) ?? FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
    } finally {
      gate.dispose()
    }
  })

  // issue #154 (c): cancel the CALLING renderer's in-flight export. Idempotent by contract —
  // `canceled:false` means "nothing was running", which the renderer treats the same as success.
  ipcMain.handle('artifact:export:cancel', (e): Result<{ canceled: boolean }> => {
    return success({ canceled: requestExportCancel(e.sender.id) })
  })


  const FileIdParams = z.object({ id: z.string().min(1) })

  /**
   * Jail a `file` artifact's `content.path` under the session cwd WITHOUT requiring it to be a
   * regular file. Directory artifacts (the agent imported a project folder) must survive this so
   * the workspace branch below can open them; the single-file callers keep `resolveFileArtifactAbs`,
   * which still rejects a directory with `File not found`.
   */
  function jailedFileArtifactPath(doc: ArtifactDocumentType): string {
    if (doc.content.format !== 'file') {
      throw new Error('Not a file artifact')
    }
    const raw = doc.content.path
    if (raw.includes('\0') || raw.startsWith('\\\\') || raw.startsWith('//')) {
      throw new Error('Invalid file path')
    }
    return resolveArtifactPathForSession(raw, doc.sessionId)
  }

  function resolveFileArtifactAbs(doc: ArtifactDocumentType): string {
    const jailed = jailedFileArtifactPath(doc)
    if (!existsSync(jailed) || !statSync(jailed).isFile()) {
      throw new Error('File not found')
    }
    return jailed
  }

  function resolveOriginalBytesAbs(doc: ArtifactDocumentType): string {
    const raw = doc.sourcePath
    if (typeof raw !== 'string' || !raw) throw new Error('Not a file artifact')
    if (raw.includes('\0') || raw.startsWith('\\\\') || raw.startsWith('//')) throw new Error('Invalid file path')
    const jailed = resolveArtifactPathForSession(raw, doc.sessionId)
    if (!existsSync(jailed) || !statSync(jailed).isFile()) throw new Error('File not found')
    return jailed
  }

  /**
   * L4 project-entry branch (RULING R4). A path whose own-or-ancestor chain (≤ 32 levels,
   * already jailed to the session cwd by `jailedFileArtifactPath`) holds BOTH
   * `open-slide.config.ts` and `slides/` is a slides PROJECT: opening it must hand off to the
   * workbench (L3 `openWorkspace`), NEVER `shell.openPath` (which would pop Explorer for a
   * directory).
   *
   * Returns `null` when the path is not a project (caller keeps the legacy single-file path).
   * Fail-soft: the L3 module is imported DYNAMICALLY (no top-level static import of a
   * possibly-missing sibling) and any missing module/export surfaces as a `failure()`, never a
   * module-load crash.
   */
  async function tryOpenWorkspaceBranch(
    sessionId: string,
    abs: string,
  ): Promise<Result<{ opened: true } | { opened: 'workspace'; tabId?: string }> | null> {
    let root: string | null = null
    try {
      root = findProjectRoot(abs, (p) => existsSync(p), {
        isDir: (p) => {
          try {
            return statSync(p).isDirectory()
          } catch {
            return false
          }
        },
      })
    } catch {
      root = null
    }
    if (!root) return null

    type WorkspaceIpcModule = {
      openWorkspace?: (
        sid: string,
        path: string,
        opts?: { focus?: boolean },
      ) => Promise<{ ok: true; value?: { tabId?: string } } | { ok: false; message?: string; fatiaoCode?: string }>
    }
    try {
      // L3 owns this module; it may land after this lane. Import it lazily so a missing file
      // can never break module load here. (ts-ignore: the sibling may not exist at typecheck time.)
      // @ts-ignore — dynamic import of the L3 workspace IPC (fail-soft when absent)
      const mod = (await import('../workspace/ipc')) as unknown as WorkspaceIpcModule
      if (typeof mod.openWorkspace !== 'function') {
        return failure(
          '工程工作台尚未接线（workspace/ipc.ts 未导出 openWorkspace）',
          FatiaoErrorCode.ARTIFACT_UNAVAILABLE,
        )
      }
      const res = await mod.openWorkspace(sessionId, root, { focus: true })
      if (!res || res.ok !== true) {
        const message = res && 'message' in res && res.message ? String(res.message) : '工作台打开失败'
        const fatiaoCode = res && 'fatiaoCode' in res ? res.fatiaoCode : undefined
        return failure(message, fatiaoCode)
      }
      return success({ opened: 'workspace' as const, tabId: res.value?.tabId })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  }

  ipcMain.handle(
    'artifact:openFile',
    async (
      _e,
      params: unknown,
    ): Promise<Result<{ opened: true } | { opened: 'workspace'; tabId?: string }>> => {
      try {
        const parsed = FileIdParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        const id = assertSafeArtifactId(parsed.data.id)
        const doc = await loadArtifact(id)
        if (!doc) return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        let abs: string
        if (doc.content.format === 'office') {
          abs = resolveArtifactPath(doc.content.path)
        } else if (doc.content.format === 'file') {
          // L4: a `file` artifact may point at a DIRECTORY (or at a file INSIDE a slides project).
          // Jail it without the isFile() rejection, then route a project hit to the workbench
          // instead of `shell.openPath` (which must never be called with a directory).
          abs = jailedFileArtifactPath(doc)
          const workspaceResult = await tryOpenWorkspaceBranch(doc.sessionId, abs)
          if (workspaceResult) return workspaceResult
          if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error('File not found')
        } else if (typeof doc.sourcePath === 'string' && doc.sourcePath) {
          abs = resolveOriginalBytesAbs(doc)
        } else {
          throw new Error('Not a file artifact')
        }
        const errStr = await shell.openPath(abs)
        if (errStr) return failure(errStr)
        return success({ opened: true })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle('artifact:saveFile', async (_e, params: unknown): Promise<Result<{ canceled: true } | { saved: true } | { path: string; ext: string }>> => {
    try {
      const parsed = FileIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const id = assertSafeArtifactId(parsed.data.id)
      const doc = await loadArtifact(id)
      if (!doc) return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)

      // Hydrated office: content is html/spreadsheet while format stays 'file'.
      // Export native bytes from CURRENT edits; do NOT copy original bytes.
      if (doc.content.format === 'html' || doc.content.format === 'spreadsheet') {
        const binary = process.env.FATIAO_OFFICE_EXPORT_BINARY === '0' ? false : true
        const fmt = resolveExportFormat(doc, binary)
        const win = getMainWindow?.()
        if (!win) return failure('No main window available for save dialog')
        const defaultName = exportFileName(doc.title, fmt.ext)
        const outcome = await runExportSaveDialog(win, {
          title: exportDialogTitle('saveAs'),
          defaultPath: systemExportDefaultPath(defaultName),
          filters: [{ name: fmt.ext.toUpperCase(), extensions: [fmt.ext] }],
        }, {
          showSaveDialog: (w, o) => dialog.showSaveDialog(w as BrowserWindow, o),
          appendDiag,
          dataRoot: process.env['FATIAO_DATA_ROOT'] ?? '',
        })
        if (outcome.kind === 'error') return failure(outcome.message, outcome.code)
        if (outcome.canceled || !outcome.filePath) return success({ canceled: true })
        // 同上：非 PDF 保持单项 deadline；PDF 走队列，由队列施加 run-deadline + 总上限。
        const boundMs = fmt.ext === 'pdf' ? resolveExportTotalTimeoutMs() : resolveExportTimeoutMs()
        const result = await withExportTimeout(exportArtifactFile(doc, { binary }), boundMs)
        writeFileAtomicSync(outcome.filePath, result.buffer)
        return success({ saved: true })
      }

      let abs: string
      let defaultName: string
      if (doc.content.format === 'office') {
        abs = resolveArtifactPath(doc.content.path)
        defaultName = exportFileName(doc.title, doc.content.sub)
      } else {
        abs = resolveFileArtifactAbs(doc)
        defaultName = (doc.content.format === 'file' && doc.content.name) || basename(abs)
      }

      const win = getMainWindow?.()
      if (!win) return failure('No main window available for save dialog')
      const outcome = await runExportSaveDialog(win, {
        title: exportDialogTitle('saveAs'),
        defaultPath: systemExportDefaultPath(defaultName),
        filters: [],
      }, {
        showSaveDialog: (w, o) => dialog.showSaveDialog(w as BrowserWindow, o),
        appendDiag,
        dataRoot: process.env['FATIAO_DATA_ROOT'] ?? '',
      })
      if (outcome.kind === 'error') return failure(outcome.message, outcome.code)
      if (outcome.canceled || !outcome.filePath) return success({ canceled: true })
      copyFileAtomicSync(abs, outcome.filePath)
      return success({ saved: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── artifact:getMedia ──
  const GetMediaParams = z.object({
    artifactId: z.string().min(1),
    ref: z.string().min(1),
  })
  const MEDIA_REF_RE = /^[0-9a-f]{40}\.[A-Za-z0-9]+$/
  ipcMain.handle('artifact:getMedia', async (e, params: unknown): Promise<Result<Uint8Array>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow?.()?.webContents)) {
      return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    }
    try {
      const parsed = GetMediaParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const { artifactId, ref } = parsed.data
      assertSafeArtifactId(artifactId)
      if (!MEDIA_REF_RE.test(ref)) return failure('Invalid media ref')
      const bytes = await readMediaFile(artifactId, ref)
      if (!bytes) return failure('Media not found', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      return success(bytes as unknown as Uint8Array)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === 'Invalid media ref') return failure(msg)
      if (msg === 'Media file too large') return failure(msg, FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
      return failure(msg)
    }
  })

  // Lazy spill fetch for large file previews (artifacts/<id>.preview.html).
  // ── artifact:reingest ──
  const ReingestParams = z.object({ id: z.string().min(1) })
  ipcMain.handle('artifact:reingest', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow?.()?.webContents)) {
      return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    }
    try {
      const parsed = ReingestParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const id = assertSafeArtifactId(parsed.data.id)
      const doc = await loadArtifact(id)
      if (!doc) return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      // authoritative source: sourcePath first, else content.path for file/office
      let raw: string | undefined
      if (typeof doc.sourcePath === 'string' && doc.sourcePath) raw = doc.sourcePath
      else if (doc.content.format === 'office' || doc.content.format === 'file') raw = (doc.content as { path?: string }).path
      if (!raw) return failure('没有可刷新的源文件', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      // resolve to absolute — mirror hydrate/file jail logic
      let abs: string
      try {
        if (doc.content.format === 'office') {
          abs = resolveArtifactPath(raw)
        } else {
          // file / deck / doc / sheet: jail the source path to the session cwd.
          // sourcePath is stored session-cwd-relative (project sessions live
          // outside dataRoot), so this never assumes dataRoot containment.
          abs = resolveArtifactPathForSession(raw, doc.sessionId)
        }
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        return failure('源文件不存在', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }
      const ext = extname(abs).toLowerCase() as OfficeExt
      const officeExts: Record<string, OfficeExt> = { '.docx': '.docx', '.xlsx': '.xlsx', '.pptx': '.pptx', '.doc': '.doc', '.xls': '.xls', '.ppt': '.ppt' }
      const oe = officeExts[ext]
      if (!oe) return failure('不支持的文件类型')
      let ingested: { content: ArtifactContent; format: ArtifactFormatType; failure?: { code: string; message: string } }
      try {
        ingested = await cachedIngestOffice({ abs, ext: oe, relPath: raw, name: (doc.content as { name?: string }).name, size: (doc.content as { size?: number }).size, mime: (doc.content as { mime?: string }).mime })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
      // ingest returned file fallback → treat as failure, keep old content.
      // P1-D2: for an engine-backed source, carry the engine's own code/message so the caller can tell
      // “这条文件需要引擎” from a genuine parse failure instead of a bare “解析失败”.
      if (ingested.content.format === 'file' || ingested.content.format === 'office') {
        return failure(ingested.failure?.message ?? '解析失败，产物保持不变', ingested.failure?.code)
      }
      const next: ArtifactDocumentType = {
        ...doc,
        format: ingested.format,
        content: ingested.content,
        updatedAt: Date.now(),
        pipelineVersion: CURRENT_PIPELINE_VERSION,
      }
      const parsed2 = ArtifactDocument.safeParse(next)
      if (!parsed2.success) return failure(formatZodError(parsed2.error))
      await saveArtifact(parsed2.data)
      // sub-step: deck media — warn but keep re-ingested model
      if ((oe === '.pptx' || oe === '.ppt') && parsed2.data.content.format === 'deck') {
        try { await persistDeckMedia(parsed2.data.id, abs) } catch (err) { console.warn('[artifact:reingest] persistDeckMedia failed:', err instanceof Error ? err.message : String(err)) }
      }
      const notifier = getArtifactChangeNotifier()
      if (notifier) notifier({ artifactId: parsed2.data.id, sessionId: parsed2.data.sessionId })
      return success(parsed2.data)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('artifact:getFilePreview', async (_e, params: unknown): Promise<Result<{ html: string }>> => {
    try {
      const parsed = FileIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const id = assertSafeArtifactId(parsed.data.id)
      const doc = await loadArtifact(id)
      if (!doc) return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      if (doc.content.format !== 'file') return failure('Not a file artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      const c = doc.content as { previewHtml?: string; previewRef?: string }
      if (typeof c.previewHtml === 'string' && c.previewHtml.length > 0) {
        return success({ html: c.previewHtml })
      }
      if (typeof c.previewRef !== 'string' || !c.previewRef) {
        return failure('No preview available', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }
      if (c.previewRef !== `library/${id}.preview.html` && c.previewRef !== `artifacts/${id}.preview.html`) {
        return failure('Invalid preview reference', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }
      const abs = resolveArtifactPath(c.previewRef)
      if (!existsSync(abs)) return failure('Preview file not found', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      const st = statSync(abs)
      if (st.size > 1048576) return failure('Preview too large', FatiaoErrorCode.ARTIFACT_OUTPUT_TOO_LARGE)
      const html = readFileSync(abs, 'utf8')
      return success({ html })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
