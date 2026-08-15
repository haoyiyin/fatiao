import { ipcMain, dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { randomUUID } from 'crypto'
import { basename, extname } from 'path'
import { stat } from 'fs/promises'
import { execFile } from 'child_process'
import { FatiaoErrorCode } from '@fatiao/shared'

type KBStore = typeof import('./kbStore')
type SidecarManager = typeof import('./sidecarManager')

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
  return err.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ')
}

function errCode(err: unknown): string | undefined {
  return (err as { fatiaoCode?: string } | null)?.fatiaoCode
}

/**
 * POST a file to the sidecar via Windows' built-in curl.exe.
 *
 * Electron's main-process fetch (undici) drops large FormData/Blob bodies with
 * ECONNRESET even though the sidecar is healthy, so file uploads go through
 * curl. No artificial timeout: a 5MB text upload can legitimately take ~8min
 * of CPU embedding (GGUF on consumer CPUs); curl has --max-time 0 = unlimited.
 */
async function sidecarUploadFile(
  port: number,
  token: string,
  filePath: string,
  fileName: string,
  mime: string,
  kbId: string,
): Promise<{ status?: number; data?: unknown }> {
  const url = `http://127.0.0.1:${port}/ingest`
  const curlArgs = [
    '-sS',
    '--max-time', '0',
    '-H', `X-Fatiao-Token: ${token}`,
    '-F', `kb_id=${kbId}`,
    '-F', `file=@${filePath};filename=${fileName};type=${mime}`,
    url,
  ]
  const body = await new Promise<string>((resolve, reject) => {
    execFile('curl.exe', curlArgs, { encoding: 'utf-8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        // curl exits non-zero on connection failure; surface as an ingest error
        // so the caller can mark the file 'error' (never leave it stuck pending).
        resolve(JSON.stringify({ ok: false, code: 'E_KB_SIDECAR_UNREACHABLE', error: stderr?.trim() || err.message || 'curl upload failed' }))
        return
      }
      resolve(stdout)
    })
  })
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    // keep raw text for diagnostics
    data = body
  }
  return { data }
}

const ALLOW_EXT = [
  'txt', 'md', 'pdf', 'docx', 'pptx', 'xlsx', 'xlsm', 'csv', 'html', 'htm',
  'json', 'yaml', 'yml', 'epub', 'rtf', 'msg', 'ipynb', 'png', 'jpg', 'jpeg',
  'bmp', 'tiff', 'webp', 'mp3', 'wav', 'm4a', 'flac', 'ogg'
]

// Cap raw file size before readFile so one huge upload can't buffer 200MB in
// main memory and fan out into ~200k embedding chunks (self-DoS). 5MB keeps the
// worst case ~5k chunks per file.
const MAX_FILE_BYTES = 5 * 1024 * 1024

function mimeFor(ext: string): string {
  switch (ext) {
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case 'xlsx':
    case 'xlsm':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case 'pdf':
      return 'application/pdf'
    case 'html':
    case 'htm':
      return 'text/html'
    case 'json':
      return 'application/json'
    case 'csv':
      return 'text/csv'
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'bmp':
      return 'image/bmp'
    case 'tiff':
      return 'image/tiff'
    case 'webp':
      return 'image/webp'
    case 'mp3':
      return 'audio/mpeg'
    case 'wav':
      return 'audio/wav'
    case 'm4a':
      return 'audio/mp4'
    case 'flac':
      return 'audio/flac'
    case 'ogg':
      return 'audio/ogg'
    default:
      return 'application/octet-stream'
  }
}

export interface KnowledgeIpcDeps {
  getMainWindow: () => BrowserWindow | null
  dataRoot: string
  kbStore: KBStore
  sidecar: SidecarManager
}

const CreateSchema = z.object({ name: z.string().trim().min(1).max(40) })
const RemoveSchema = z.object({ kbId: z.string() })
const RemoveFileSchema = z.object({ kbId: z.string(), fileId: z.string() })
const AddFilesSchema = z.object({ kbId: z.string() })

export function registerKnowledgeIpc(deps: KnowledgeIpcDeps): void {
  const { getMainWindow, kbStore, sidecar } = deps

  const push = (payload: Record<string, unknown>): void => {
    getMainWindow()?.webContents.send('knowledge:progress', payload)
  }

  ipcMain.handle('knowledge:list', async (): Promise<Result<unknown>> => {
    try {
      return success(kbStore.list())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:create', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = CreateSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(kbStore.create(parsed.data.name))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:remove', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = RemoveSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const kbId = parsed.data.kbId
      const removed = kbStore.remove(kbId)
      if (sidecar.getState() === 'ready') {
        try {
          await sidecar.sidecarFetch('/delete_kb', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kb_id: kbId })
          })
        } catch (err) {
          console.error('[kb] sidecar delete_kb failed', err)
        }
      }
      return success({ removed })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:removeFile', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = RemoveFileSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const { kbId, fileId } = parsed.data
      const kb = kbStore.list().find((k) => k.id === kbId)
      if (!kb) return failure('知识库不存在', FatiaoErrorCode.KB_NOT_FOUND)
      const file = kb.files.find((f) => f.id === fileId)
      if (!file) return failure('文件不存在', FatiaoErrorCode.KB_NOT_FOUND)

      // Pull the sidecar up on demand — a fresh/restarted app may have the
      // service down while the KB itself is still usable for chat.
      const ensure = await sidecar.ensureReady()
      if (!ensure.ok) {
        return failure(ensure.message || '知识库服务不可用', ensure.fatiaoCode ?? FatiaoErrorCode.KB_SIDECAR_UNREACHABLE)
      }
      const res = await sidecar.sidecarFetch('/delete_file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kb_id: kbId, file_name: file.name })
      })
      if (!res.ok) {
        const body = (res.data ?? {}) as { ok?: boolean; code?: string; error?: string }
        return failure(body.error ?? res.message ?? '删除失败', body.code ?? res.fatiaoCode)
      }
      kbStore.removeFile(kbId, fileId)
      return success({ removed: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:addFiles', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = AddFilesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const kbId = parsed.data.kbId
      const kb = kbStore.list().find((k) => k.id === kbId)
      if (!kb) return failure('知识库不存在', FatiaoErrorCode.KB_NOT_FOUND)

      const win = getMainWindow()
      const opts: Electron.OpenDialogOptions = {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Documents', extensions: ALLOW_EXT }]
      }
      const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      if (picked.canceled) return success({ fileIds: [] })

      const fileIds: string[] = []
      let attempted = 0
      let errors = 0
      let firstError = ''
      for (const path of picked.filePaths) {
        attempted++
        const name = basename(path)
        const ext = extname(name).slice(1).toLowerCase()
        if (!ALLOW_EXT.includes(ext)) {
          push({
            kbId, name, phase: 'error', error: '不支持的文件格式',
            code: FatiaoErrorCode.KB_UNSUPPORTED_FORMAT
          })
          continue
        }

        let size: number
        try {
          size = (await stat(path)).size
        } catch (err) {
          push({ kbId, name, phase: 'error', error: '无法读取文件', code: FatiaoErrorCode.KB_PARSE_FAILED })
          continue
        }
        if (size > MAX_FILE_BYTES) {
          errors++
          if (!firstError) firstError = '文件超过 5MB 上限'
          push({ kbId, name, phase: 'error', error: '文件超过 5MB 上限', code: FatiaoErrorCode.KB_UNSUPPORTED_FORMAT })
          continue
        }

        const fileId = randomUUID()
        kbStore.addFile(kbId, { id: fileId, name, ext, size })
        fileIds.push(fileId)
        push({ kbId, fileId, name, phase: 'uploading' })

        const ensure = await sidecar.ensureReady()
        if (!ensure.ok) {
          errors++
          if (!firstError) firstError = ensure.message || '知识库服务启动失败'
          kbStore.updateFile(kbId, fileId, { status: 'error', error: ensure.message })
          push({ kbId, fileId, name, phase: 'error', error: ensure.message, code: ensure.fatiaoCode })
          continue
        }

        // Upload via curl.exe (undici fetch drops large multipart bodies).
        const upload = await sidecarUploadFile(
          sidecar.getPort(),
          sidecar.getToken(),
          path,
          name,
          mimeFor(ext),
          kbId,
        )
        const body = (upload.data ?? {}) as { ok?: boolean; chunks?: number; error?: string; code?: string }
        if (body.ok === true) {
          kbStore.updateFile(kbId, fileId, {
            status: 'done',
            chunks: body.chunks,
            ingestedAt: new Date().toISOString()
          })
          push({ kbId, fileId, name, phase: 'done', chunks: body.chunks })
        } else {
          const error = body.error ?? body.code ?? '解析失败'
          errors++
          if (!firstError) firstError = error
          kbStore.updateFile(kbId, fileId, { status: 'error', error })
          push({ kbId, fileId, name, phase: 'error', error, code: body.code })
        }
      }
      if (attempted > 0 && errors === attempted) {
        return failure(firstError || '上传失败')
      }
      return success({ fileIds })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:status', async (): Promise<Result<unknown>> => {
    return success({
      state: sidecar.getState(),
      modelsReady: sidecar.getModelsReady(),
      error: sidecar.getPythonError(),
    })
  })
}
