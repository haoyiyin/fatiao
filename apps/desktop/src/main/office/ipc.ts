import { ipcMain, dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import { copyFileSync, existsSync, statSync } from 'fs'
import { basename, extname, join } from 'path'
import { assertSafeArtifactId, loadArtifact } from '../artifact/store'
import { importSessionCwdFile, FILE_IMPORT_MAX } from '../artifact/tools'
import type { ArtifactMetaType } from '../artifact/schema'
import { assertSafeSessionId } from '../session/paths'
import { resolveSessionCwd } from '../session/store'
import { OfficecliBinaryMissingError } from './officecli'
import { ensureOfficeHtmlGenerated, officeSourceAbs, OfficePreviewError } from './preview'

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

export function registerOfficeIpc(getWin: () => BrowserWindow | null): void {
  const PreviewParams = z.object({
    id: z.string().min(1),
  })

  const OFFICE_IMPORT_EXTS = new Set(['.docx', '.xlsx', '.pptx'])

  function uniqueImportName(sessionCwd: string, name: string): string {
    const ext = extname(name)
    const stem = name.slice(0, name.length - ext.length)
    let candidate = name
    let n = 1
    while (existsSync(join(sessionCwd, candidate))) {
      candidate = `${stem} (${n})${ext}`
      n += 1
    }
    return candidate
  }

  const ImportParams = z.object({
    sessionId: z.string().min(1),
    absPath: z.string().optional(),
    fileName: z.string().optional(),
  })

  ipcMain.handle(
    'office:importFile',
    async (_e, params: unknown): Promise<Result<ArtifactMetaType | { canceled: true }>> => {
      try {
        const parsed = ImportParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))

        const sessionId = assertSafeSessionId(parsed.data.sessionId)

        let absPath = parsed.data.absPath?.trim()
        if (!absPath) {
          const win = getWin()
          const opts = {
            title: '导入 Office 文档',
            filters: [{ name: 'Office 文档', extensions: ['docx', 'xlsx', 'pptx'] }],
            properties: ['openFile' as const],
          }
          const result = win
            ? await dialog.showOpenDialog(win, opts)
            : await dialog.showOpenDialog(opts)
          if (result.canceled || result.filePaths.length === 0) {
            return success({ canceled: true })
          }
          absPath = result.filePaths[0]
        }

        const ext = extname(absPath).toLowerCase()
        if (!OFFICE_IMPORT_EXTS.has(ext)) {
          return failure('不支持的 Office 文件。', FatiaoErrorCode.OFFICE_UNSUPPORTED)
        }

        let st
        try {
          st = statSync(absPath)
        } catch {
          return failure('源文件不存在。')
        }
        if (!st.isFile()) return failure('源文件不是文件。')
        if (st.size === 0 || st.size > FILE_IMPORT_MAX) {
          return failure('Office 文件过大，无法导入。')
        }

        const dataRoot = process.env['FATIAO_DATA_ROOT']
        if (!dataRoot) return failure('data root not initialized', FatiaoErrorCode.OFFICE_ENGINE)
        const sessionCwd = resolveSessionCwd(sessionId, dataRoot)

        let fileName = (parsed.data.fileName?.trim() || basename(absPath))
        fileName = basename(fileName)
        if (!fileName || fileName.startsWith('.') || fileName.startsWith('~$')) {
          fileName = basename(absPath)
        }
        const stem = basename(fileName, extname(fileName))
        const target = uniqueImportName(sessionCwd, `${stem}${ext}`)
        const targetAbs = join(sessionCwd, target)
        copyFileSync(absPath, targetAbs)

        const meta = await importSessionCwdFile({
          absPath: targetAbs,
          sessionCwd,
          sessionId,
        })
        if (!meta) return failure('Office 文件导入失败。', FatiaoErrorCode.OFFICE_ENGINE)

        return success(meta)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'office:preview',
    async (_e, params: unknown): Promise<Result<{ html: string; sub: 'docx' | 'xlsx' | 'pptx' }>> => {
      try {
        const parsed = PreviewParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))

        const id = assertSafeArtifactId(parsed.data.id)
        const doc = await loadArtifact(id)
        if (!doc) {
          return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }
        if (doc.content.format !== 'office') {
          return failure('Not an office artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }

        const dataRoot = process.env['FATIAO_DATA_ROOT']
        if (!dataRoot) return failure('data root not initialized', FatiaoErrorCode.OFFICE_ENGINE)
        const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)

        // Jail + 存在性校验：缺失/逃逸在此抛 OfficePreviewError。
        officeSourceAbs(doc, sessionCwd)

        const html = await ensureOfficeHtmlGenerated(doc, sessionCwd)
        return success({ html, sub: doc.content.sub })
      } catch (err) {
        if (err instanceof OfficecliBinaryMissingError) {
          return failure(err.message, FatiaoErrorCode.OFFICE_BINARY_MISSING)
        }
        const code = err instanceof OfficePreviewError ? err.fatiaoCode : FatiaoErrorCode.OFFICE_ENGINE
        return failure(err instanceof Error ? err.message : String(err), code)
      }
    },
  )
}
