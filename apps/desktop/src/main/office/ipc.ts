import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import { assertSafeArtifactId, loadArtifact } from '../artifact/store'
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
  // getWin 保留：后续编辑/保存步骤需要窗口做 save dialog / broadcast。
  void getWin

  const PreviewParams = z.object({
    id: z.string().min(1),
  })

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
