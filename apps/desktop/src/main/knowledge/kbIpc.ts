import { ipcMain, dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { randomUUID } from 'crypto'
import { basename, extname } from 'path'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import { request as httpRequest } from 'http'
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
 * Stream a file to the sidecar as multipart/form-data via Node's http module.
 *
 * Do NOT use Electron's global fetch (undici) — large FormData/Blob bodies
 * get ECONNRESET. Do NOT use curl.exe either: user-machine HTTP(S)_PROXY
 * and MSYS curl on PATH both produce curl 56 "Connection was reset" against
 * 127.0.0.1. Node http.request never consults those proxies.
 *
 * timeout = 0: a 5MB text upload can take ~15min of CPU embedding.
 */
function sidecarUploadFile(
  port: number,
  token: string,
  filePath: string,
  fileName: string,
  mime: string,
  kbId: string,
): Promise<{ data?: unknown }> {
  return new Promise((resolve) => {
    const fail = (error: string, code = 'E_KB_SIDECAR_UNREACHABLE') => {
      resolve({ data: { ok: false, code, error } })
    }
    const boundary = `----FatiaoKb${randomUUID().replace(/-/g, '')}`
    const safeName = fileName.replace(/["\r\n]/g, '_')
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="kb_id"\r\n\r\n` +
        `${kbId}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: ${mime}\r\n\r\n`,
      'utf8',
    )
    const closing = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
    const fileStream = createReadStream(filePath)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/ingest',
        method: 'POST',
        headers: {
          'X-Fatiao-Token': token,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Connection: 'close',
        },
        timeout: 0,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c as Buffer))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          try {
            resolve({ data: JSON.parse(raw) })
          } catch {
            resolve({ data: raw })
          }
        })
      },
    )
    req.on('error', (err) => fail(err.message || 'upload failed'))
    req.on('timeout', () => {
      req.destroy()
      fail('知识库服务响应超时', 'E_KB_TIMEOUT')
    })
    req.write(preamble)
    fileStream.on('error', (err) => {
      req.destroy()
      fail(err.message || '无法读取文件', FatiaoErrorCode.KB_PARSE_FAILED)
    })
    fileStream.on('end', () => {
      req.end(closing)
    })
    fileStream.pipe(req, { end: false })
  })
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
