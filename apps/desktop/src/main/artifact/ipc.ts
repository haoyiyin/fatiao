import { ipcMain, BrowserWindow, dialog, shell } from 'electron'
import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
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
} from './store'
import { exportArtifactFile, exportFileName, resolveExportFormat } from './export'
import { ingestOffice, officeFileContent, persistDeckMedia, type OfficeExt } from './officeIngest'
import { ensurePdfGenerated } from './pdf/generate'
import { readFileSync, statSync, existsSync, writeFileSync, copyFileSync } from 'fs'
import { extname, basename, sep } from 'path'
import { isTrustedSender } from '../agentIpc'
import { readMediaFile } from './pptxMedia'
import { CURRENT_PIPELINE_VERSION } from './officeModel'

// ponytail: hydrate cache avoids re-parsing same bytes on re-hydrate/fail-open retries
// ceiling: unbounded Map; upgrade to LRU+disk when process churn or large files dominate
const hydrateCache = new Map<string, { mtimeMs: number; size: number; result: { format: ArtifactDocumentType['format']; content: ArtifactDocumentType['content'] } }>()
export function __testClearHydrateCache(): void { hydrateCache.clear() }
async function cachedIngestOffice(opts: { abs: string; ext: OfficeExt; relPath: string; name?: string; size?: number; mime?: string }): Promise<{ content: ArtifactContent; format: ArtifactFormatType }> {
  try {
    const st = statSync(opts.abs)
    const key = opts.abs
    const hit = hydrateCache.get(key)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result as unknown as { content: ArtifactContent; format: ArtifactFormatType }
    const r = await ingestOffice(opts)
    if (r.content.format === 'doc' || r.content.format === 'deck' || r.content.format === 'sheet' || r.content.format === 'spreadsheet' || r.content.format === 'html') {
      hydrateCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, result: r as unknown as { format: ArtifactDocumentType['format']; content: ArtifactDocumentType['content'] } })
    }
    return r
  } catch { return ingestOffice(opts) }
}
import { onImportJobDone } from '../agent/sandbox/importJobRegistry'
import { resolveSessionCwd } from '../session/store'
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


// ── Notify / broadcast ──

let getMainWindow: (() => BrowserWindow | null) | null = null

function broadcastArtifactChanged(
  payload: {
    id: string
    artifactId: string
    sessionId: string
    meta: ArtifactMetaType
  },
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
  payload: { id: string; artifactId: string; sessionId: string; meta: ArtifactMetaType },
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
      // Legacy cards: doc/sheet/deck/office → md/csv/html (idempotent, persisted). Fail → read-only fallback (original content).
      if (doc.content.format === 'doc' || doc.content.format === 'sheet' || doc.content.format === 'deck') {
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
          } else if (doc.content.format === 'sheet') {
            const sm = (doc.content as { sheet?: unknown }).sheet as { sheets?: Array<{ cells?: unknown[] }> } | undefined
            if (sm) {
              const { renderSheet } = await import('./renderSheet')
              void renderSheet
              // sheet→csv via sheetToCsv-ish: flatten first sheet cells to csv string via exportFormats parse? Use simple join
              const first = (sm.sheets ?? [])[0] as { cells?: Array<{ row: number; col: number; value: { v: string | number } }> } | undefined
              if (first) {
                const grid: Record<string, string> = {}
                let maxR = 0, maxC = 0
                for (const c of first.cells ?? []) { grid[`${c.row},${c.col}`]= String((c.value as { v: unknown }).v ?? ''); maxR=Math.max(maxR,c.row); maxC=Math.max(maxC,c.col) }
                const rows: string[][] = []
                for (let r=0;r<=maxR;r++){ const row:string[]=[]; for(let c2=0;c2<=maxC;c2++) row.push(grid[`${r},${c2}`]??''); rows.push(row) }
                const cols = rows[0] ?? []
                const rest = rows.slice(1)
                converted = { format: 'spreadsheet' as const, content: { format: 'spreadsheet' as const, columns: cols, rows: rest } as unknown as ArtifactDocumentType['content'] }
              }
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
        const officeExts: Record<string, OfficeExt> = { '.docx': '.docx', '.xlsx': '.xlsx', '.pptx': '.pptx' }
        const oe = officeExts[ext]
        if (oe) {
          try {
            const abs = resolveFileArtifactAbs(doc)
            let nextContent: ArtifactDocumentType['content'] | undefined
            if (oe === '.xlsx') {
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
                  if (!html && typeof cc.previewRef === 'string' && cc.previewRef === `artifacts/${doc.id}.preview.html`) {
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
                if (oe === '.pptx' && parsed3.data.content.format === 'deck') {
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
        const { pdfFile } = await ensurePdfGenerated({
          id: existing.id,
          markdown: (content as Record<string, unknown>).markdown as string,
          pdfFile: existing.content.pdfFile,
        })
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
      broadcastArtifactChanged({
        id,
        artifactId: id,
        sessionId: existing?.sessionId ?? '',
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
      const abs = resolveArtifactPath(doc.content.path)
      if (!existsSync(abs)) return failure('图片文件不存在。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      const MAX_IMG = 12 * 1024 * 1024
      const size = statSync(abs).size
      if (size > MAX_IMG) return failure('图片过大，无法预览。', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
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
        return failure('Not a PDF artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }

      // Resolve pdfFile: if stored and exists on disk, use it; otherwise regenerate.
      let pdfFileRel = doc.content.pdfFile ?? null
      if (pdfFileRel) {
        const abs = resolveArtifactPath(pdfFileRel)
        if (!existsSync(abs)) pdfFileRel = null
      }
      if (!pdfFileRel) {
        const result = await ensurePdfGenerated({
          id: doc.id,
          markdown: doc.content.markdown,
          pdfFile: doc.content.pdfFile,
        })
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
        return failure('PDF 文件过大，无法预览。', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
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
  })

  ipcMain.handle('artifact:export', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = ExportParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id, binary: binaryParam, ext } = parsed.data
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
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
          title: '导出产物',
          defaultPath: exportFileName(doc.title, sub),
          filters: [{ name: sub.toUpperCase(), extensions: [sub] }],
        })
        if (canceled || !filePath) {
          return success({ canceled: true })
        }
        writeFileSync(filePath, readFileSync(abs))
        return success({ path: filePath, ext: sub })
      }

      const format = resolveExportFormat(doc, binary, ext)
      const filterExt = format.ext.toUpperCase()
      const win = getMainWindow?.()
      if (!win) {
        return failure('No main window available for save dialog', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
      }

      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: '导出产物',
        defaultPath: exportFileName(doc.title, format.ext),
        filters: [{ name: filterExt, extensions: [format.ext] }],
      })

      if (canceled || !filePath) {
        return success({ canceled: true })
      }

      const result = await exportArtifactFile(doc, { binary, ext })
      writeFileSync(filePath, result.buffer)

      return success({ path: filePath, ext: format.ext })
    } catch (err) {
      return failure(
        err instanceof Error ? err.message : String(err),
        FatiaoErrorCode.ARTIFACT_EXPORT_FAILED,
      )
    }
  })

  const FileIdParams = z.object({ id: z.string().min(1) })

  function resolveFileArtifactAbs(doc: ArtifactDocumentType): string {
    if (doc.content.format !== 'file') {
      throw new Error('Not a file artifact')
    }
    const raw = doc.content.path
    if (raw.includes('\0') || raw.startsWith('\\\\') || raw.startsWith('//')) {
      throw new Error('Invalid file path')
    }
    const dataRoot = process.env['FATIAO_DATA_ROOT']
    if (!dataRoot) throw new Error('data root not initialized')
    const jailed = resolveArtifactPath(raw)
    const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)
    if (jailed !== sessionCwd && !jailed.startsWith(sessionCwd + sep)) {
      throw new Error('Path escapes session directory')
    }
    if (!existsSync(jailed) || !statSync(jailed).isFile()) {
      throw new Error('File not found')
    }
    return jailed
  }

  function resolveOriginalBytesAbs(doc: ArtifactDocumentType): string {
    const raw = doc.sourcePath
    if (typeof raw !== 'string' || !raw) throw new Error('Not a file artifact')
    if (raw.includes('\0') || raw.startsWith('\\\\') || raw.startsWith('//')) throw new Error('Invalid file path')
    const dataRoot = process.env['FATIAO_DATA_ROOT']
    if (!dataRoot) throw new Error('data root not initialized')
    const jailed = resolveArtifactPath(raw)
    const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)
    if (jailed !== sessionCwd && !jailed.startsWith(sessionCwd + sep)) throw new Error('Path escapes session directory')
    if (!existsSync(jailed) || !statSync(jailed).isFile()) throw new Error('File not found')
    return jailed
  }

  ipcMain.handle('artifact:openFile', async (_e, params: unknown): Promise<Result<{ opened: true }>> => {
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
        abs = resolveFileArtifactAbs(doc)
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
  })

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
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
          title: '另存文件',
          defaultPath: defaultName,
          filters: [{ name: fmt.ext.toUpperCase(), extensions: [fmt.ext] }],
        })
        if (canceled || !filePath) return success({ canceled: true })
        const result = await exportArtifactFile(doc, { binary })
        writeFileSync(filePath, result.buffer)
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
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: '另存文件',
        defaultPath: defaultName,
      })
      if (canceled || !filePath) return success({ canceled: true })
      copyFileSync(abs, filePath)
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
        } else if (doc.content.format === 'file') {
          abs = resolveFileArtifactAbs(doc as ArtifactDocumentType & { content: { format: 'file'; path: string } })
          // if sourcePath was the resolved source and differs from content.path, re-resolve sourcePath via session jail
          if (raw !== (doc.content as { path: string }).path) {
            // raw is sourcePath (session-cwd-relative); resolve via session cwd
            const dataRoot = process.env['FATIAO_DATA_ROOT']
            if (!dataRoot) throw new Error('data root not initialized')
            const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)
            const cand = resolveArtifactPath(raw)
            // if raw was session-relative, cand is dataRoot/raw — not inside sessionCwd, try sessionCwd join
            if (cand !== sessionCwd && !cand.startsWith(sessionCwd + sep)) {
              const alt = resolveArtifactPath(sessionCwd.replace(process.env['FATIAO_DATA_ROOT']!, '').replace(/^[/\\]+/, '') + sep + raw)
              // fallback: direct join under sessionCwd
              const { join: pjoin2 } = await import('path')
              const direct = pjoin2(sessionCwd, raw)
              const { existsSync: ex2, statSync: st2 } = await import('fs')
              if (ex2(direct) && st2(direct).isFile()) abs = direct
              else if (ex2(alt) && st2(alt).isFile()) abs = alt
              else if (ex2(cand) && st2(cand).isFile()) abs = cand
              else throw new Error('File not found')
            }
          }
        } else {
          // deck/doc/sheet with sourcePath: try office resolve then session jail
          try {
            abs = resolveArtifactPath(raw)
            if (!existsSync(abs)) throw new Error('not found')
          } catch {
            const dataRoot = process.env['FATIAO_DATA_ROOT']
            if (!dataRoot) throw new Error('data root not initialized')
            const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)
            const { join: pjoin3 } = await import('path')
            const direct = pjoin3(sessionCwd, raw)
            if (existsSync(direct)) abs = direct
            else {
              // also try dataRoot-relative
              const cand2 = resolveArtifactPath(raw)
              if (existsSync(cand2)) abs = cand2
              else throw new Error('File not found')
            }
          }
        }
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        return failure('源文件不存在', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }
      const ext = extname(abs).toLowerCase() as OfficeExt
      const officeExts: Record<string, OfficeExt> = { '.docx': '.docx', '.xlsx': '.xlsx', '.pptx': '.pptx' }
      const oe = officeExts[ext]
      if (!oe) return failure('不支持的文件类型')
      let ingested: { content: ArtifactContent; format: ArtifactFormatType }
      try {
        ingested = await cachedIngestOffice({ abs, ext: oe, relPath: raw, name: (doc.content as { name?: string }).name, size: (doc.content as { size?: number }).size, mime: (doc.content as { mime?: string }).mime })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
      // ingest returned file fallback → treat as failure, keep old content
      if (ingested.content.format === 'file' || ingested.content.format === 'office') {
        return failure('解析失败，产物保持不变')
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
      if (oe === '.pptx' && parsed2.data.content.format === 'deck') {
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
      if (c.previewRef !== `artifacts/${id}.preview.html`) {
        return failure('Invalid preview reference', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      }
      const abs = resolveArtifactPath(c.previewRef)
      if (!existsSync(abs)) return failure('Preview file not found', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
      const st = statSync(abs)
      if (st.size > 1048576) return failure('Preview too large', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
      const html = readFileSync(abs, 'utf8')
      return success({ html })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
