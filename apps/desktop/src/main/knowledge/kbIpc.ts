import { ipcMain, dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { randomUUID } from 'crypto'
import { basename, extname } from 'path'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import { request as httpRequest } from 'http'
import { FatiaoErrorCode } from '@fatiao/shared'
import { PLUGIN_ERR, PLUGIN_ERR_ZH } from '../pluginHost/pluginErrors'
import { knowledgeWanted } from '../pluginHost/knowledgePort'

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
 * timeout = 0: parsing is fast; the sidecar queues the embed job and returns
 * quickly, so keep the socket open until the sidecar responds.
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
const RenameSchema = z.object({ kbId: z.string().min(1), name: z.string().trim().min(1).max(40) })
const PickFilesSchema = z.object({ kbId: z.string().min(1), __testPaths: z.array(z.string().min(1)).max(200).optional() })
const CommitFilesSchema = z.object({
  kbId: z.string().min(1),
  addPickIds: z.array(z.string().min(1)).max(200).optional(),
  removeFileIds: z.array(z.string().min(1)).max(200).optional(),
})
const DropPicksSchema = z.object({
  kbId: z.string().min(1),
  pickIds: z.array(z.string().min(1)).max(200).optional(),
})

type PickEntry = {
  pickId: string
  kbId: string
  absPath: string
  name: string
  ext: string
  size: number
}
const pendingPicks = new Map<string, PickEntry>()
const commitLocks = new Set<string>()

function dropPicks(pred: (p: PickEntry) => boolean): void {
  for (const [id, p] of pendingPicks) {
    if (pred(p)) pendingPicks.delete(id)
  }
}

type JobTrack = { kbId: string; fileId: string; name: string }
const inflightJobs = new Map<string, JobTrack>()
let pollTimer: ReturnType<typeof setInterval> | null = null

function dropJobs(pred: (jobId: string, t: JobTrack) => boolean): void {
  for (const [jobId, t] of inflightJobs) {
    if (pred(jobId, t)) inflightJobs.delete(jobId)
  }
  if (inflightJobs.size === 0 && pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function registerJob(
  jobId: string,
  track: JobTrack,
  sidecar: SidecarManager,
  kbStore: KBStore,
  push: (payload: Record<string, unknown>) => void,
): void {
  inflightJobs.set(jobId, track)
  if (pollTimer) return
  pollTimer = setInterval(() => {
    const jobIds = [...inflightJobs.keys()]
    for (const id of jobIds) {
      const t = inflightJobs.get(id)
      if (!t) continue
      void (async () => {
        if (!inflightJobs.has(id)) return
        try {
          const res = await sidecar.sidecarFetch('/job/' + id)
          if (!inflightJobs.has(id)) return
          const data = (res.data ?? {}) as {
            ok?: boolean
            status?: string
            chunks?: number
            error?: string
            code?: string
          }
          if (res.ok && data.status === 'done') {
            kbStore.updateFile(t.kbId, t.fileId, {
              status: 'done',
              chunks: data.chunks,
              ingestedAt: new Date().toISOString(),
            })
            push({ kbId: t.kbId, fileId: t.fileId, name: t.name, phase: 'done', chunks: data.chunks })
            inflightJobs.delete(id)
          } else if (res.ok && data.status === 'failed') {
            kbStore.updateFile(t.kbId, t.fileId, {
              status: 'error',
              error: data.error ?? '入库失败',
            })
            push({
              kbId: t.kbId,
              fileId: t.fileId,
              name: t.name,
              phase: 'error',
              error: data.error ?? '入库失败',
              code: data.code,
            })
            inflightJobs.delete(id)
          }
          // 404 / !ok / timeout / unreachable: leave pending and retry on the
          // next tick. Do not mark error and do not stop the sidecar.
        } catch {
          // sidecarFetch itself does not throw; keep the job pending if it does.
        }
        if (inflightJobs.size === 0 && pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
      })()
    }
  }, 1500)
}

export function registerKnowledgeIpc(deps: KnowledgeIpcDeps): void {
  const { getMainWindow, dataRoot, kbStore, sidecar } = deps
  const denyKb = (): Err =>
    failure(PLUGIN_ERR_ZH.E_PLUGIN_DISABLED, PLUGIN_ERR.DISABLED)

  const push = (payload: Record<string, unknown>): void => {
    getMainWindow()?.webContents.send('knowledge:progress', payload)
  }

  async function ingestPickedFile(
    kbId: string,
    pick: { absPath: string; name: string; ext: string; size: number },
  ): Promise<{ fileId?: string; error?: string }> {
    const { absPath: path, name, ext, size } = pick
    const fileId = randomUUID()
    kbStore.addFile(kbId, { id: fileId, name, ext, size })
    push({ kbId, fileId, name, phase: 'uploading' })

    const ensure = await sidecar.ensureReady()
    if (!ensure.ok) {
      kbStore.updateFile(kbId, fileId, { status: 'error', error: ensure.message })
      push({ kbId, fileId, name, phase: 'error', error: ensure.message, code: ensure.fatiaoCode })
      return { fileId, error: ensure.message || '知识库服务启动失败' }
    }

    // Upload via Node http.request (Electron's undici fetch drops large
    // multipart bodies). The sidecar parses the file immediately and, when
    // the embed work is queued, returns job_id; the module-level poller
    // flips the file to done/error in the background.
    const upload = await sidecarUploadFile(
      sidecar.getPort(),
      sidecar.getToken(),
      path,
      name,
      mimeFor(ext),
      kbId,
    )
    const body = (upload.data ?? {}) as {
      ok?: boolean
      status?: string
      job_id?: string
      chunks?: number
      error?: string
      code?: string
    }

    // The user may remove/removeFile while the upload await above is in
    // flight — dropJobs cannot see a job that is not registered yet. Re-read
    // the store before registering / marking done and reconcile with the
    // sidecar if the kb or file disappeared underneath us.
    const kbNow = kbStore.list().find((k) => k.id === kbId)
    if (!kbNow) {
      if (body.job_id) {
        try {
          await sidecar.sidecarFetch('/delete_kb', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kb_id: kbId }),
          })
        } catch (err) {
          console.error('[kb] sidecar delete_kb (post-upload) failed', err)
        }
      }
      return { fileId }
    }
    if (!kbNow.files.find((f) => f.id === fileId)) {
      if (body.job_id) {
        try {
          await sidecar.sidecarFetch('/delete_file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kb_id: kbId, file_name: name }),
          })
        } catch (err) {
          console.error('[kb] sidecar delete_file (post-upload) failed', err)
        }
      }
      return { fileId }
    }
    if (body.ok && body.status === 'queued' && body.job_id) {
      kbStore.updateFile(kbId, fileId, { jobId: body.job_id })
      registerJob(body.job_id, { kbId, fileId, name }, sidecar, kbStore, push)
      return { fileId }
    }
    if (body.ok && (body.status === 'done' || !body.status)) {
      kbStore.updateFile(kbId, fileId, {
        status: 'done',
        chunks: body.chunks,
        ingestedAt: new Date().toISOString(),
      })
      push({ kbId, fileId, name, phase: 'done', chunks: body.chunks })
      return { fileId }
    }
    const error = body.error ?? body.code ?? '解析失败'
    kbStore.updateFile(kbId, fileId, { status: 'error', error })
    push({ kbId, fileId, name, phase: 'error', error, code: body.code })
    return { fileId, error }
  }

  async function deleteCommittedFile(kbId: string, fileId: string): Promise<Err | null> {
    const kb = kbStore.list().find((k) => k.id === kbId)
    if (!kb) return failure('知识库不存在', FatiaoErrorCode.KB_NOT_FOUND)
    const file = kb.files.find((f) => f.id === fileId)
    // Already gone (other session / prior partial commit) — treat as done.
    if (!file) return null

    dropJobs((_, t) => t.kbId === kbId && t.fileId === fileId)

    const ensure = await sidecar.ensureReady()
    if (!ensure.ok) {
      return failure(
        ensure.message || '知识库服务不可用',
        ensure.fatiaoCode ?? FatiaoErrorCode.KB_SIDECAR_UNREACHABLE,
      )
    }
    const res = await sidecar.sidecarFetch('/delete_file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kb_id: kbId, file_name: file.name }),
    })
    if (!res.ok) {
      const body = (res.data ?? {}) as { ok?: boolean; code?: string; error?: string }
      return failure(body.error ?? res.message ?? '删除失败', body.code ?? res.fatiaoCode)
    }
    kbStore.removeFile(kbId, fileId)
    return null
  }

  ipcMain.handle('knowledge:list', async (): Promise<Result<unknown>> => {
    try {
      if (!knowledgeWanted(dataRoot)) return denyKb()
      return success(kbStore.list())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:create', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!knowledgeWanted(dataRoot)) return denyKb()
      const parsed = CreateSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(kbStore.create(parsed.data.name))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:rename', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!knowledgeWanted(dataRoot)) return denyKb()
      const parsed = RenameSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(kbStore.rename(parsed.data.kbId, parsed.data.name))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:remove', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!knowledgeWanted(dataRoot)) return denyKb()
      const parsed = RemoveSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const kbId = parsed.data.kbId
      dropJobs((_, t) => t.kbId === kbId)
      dropPicks((p) => p.kbId === kbId)
      const removed = kbStore.remove(kbId)
      if (sidecar.getState() === 'ready') {
        try {
          await sidecar.sidecarFetch('/delete_kb', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kb_id: kbId }),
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
      if (!knowledgeWanted(dataRoot)) return denyKb()
      const parsed = RemoveFileSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const del = await deleteCommittedFile(parsed.data.kbId, parsed.data.fileId)
      if (del) return del
      return success({ removed: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:pickFiles', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!knowledgeWanted(dataRoot)) return denyKb()
      const parsed = PickFilesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const kbId = parsed.data.kbId
      const kb = kbStore.list().find((k) => k.id === kbId)
      if (!kb) return failure('知识库不存在', FatiaoErrorCode.KB_NOT_FOUND)

      // Test-only: CDP/e2e may inject absolute paths to bypass the native dialog.
      const testPaths = (parsed.data as { __testPaths?: string[] }).__testPaths
      let filePaths: string[]
      if (testPaths && testPaths.length > 0) {
        filePaths = testPaths
      } else {
        const win = getMainWindow()
        const opts: Electron.OpenDialogOptions = {
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'Documents', extensions: ALLOW_EXT }],
        }
        const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
        if (picked.canceled) return success({ files: [] })
        filePaths = picked.filePaths
      }

      const files: { pickId: string; name: string; ext: string; size: number }[] = []
      const skipped: { name: string; error: string }[] = []
      for (const path of filePaths) {
        const name = basename(path)
        const ext = extname(name).slice(1).toLowerCase()
        if (!ALLOW_EXT.includes(ext)) {
          skipped.push({ name, error: '不支持的文件格式' })
          continue
        }
        let size: number
        try {
          size = (await stat(path)).size
        } catch {
          skipped.push({ name, error: '无法读取文件' })
          continue
        }
        if (size > MAX_FILE_BYTES) {
          skipped.push({ name, error: '文件超过 5MB 上限' })
          push({
            kbId,
            name,
            phase: 'error',
            error: '文件超过 5MB 上限',
            code: FatiaoErrorCode.KB_UNSUPPORTED_FORMAT,
          })
          continue
        }
        const pendingForKb = [...pendingPicks.values()].filter((p) => p.kbId === kbId).length
        if (pendingForKb + files.length >= 200) {
          skipped.push({ name, error: '一次最多 200 个文件' })
          continue
        }
        const pickId = randomUUID()
        pendingPicks.set(pickId, { pickId, kbId, absPath: path, name, ext, size })
        files.push({ pickId, name, ext, size })
      }
      return success({ files, skipped })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:commitFiles', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!knowledgeWanted(dataRoot)) return denyKb()
      const parsed = CommitFilesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const kbId = parsed.data.kbId
      const addPickIds = parsed.data.addPickIds ?? []
      const removeFileIds = parsed.data.removeFileIds ?? []
      const kb = kbStore.list().find((k) => k.id === kbId)
      if (!kb) return failure('知识库不存在', FatiaoErrorCode.KB_NOT_FOUND)
      if (commitLocks.has(kbId)) return failure('正在保存')
      commitLocks.add(kbId)
      try {
        const picks: PickEntry[] = []
        for (const pickId of addPickIds) {
          const pick = pendingPicks.get(pickId)
          if (!pick || pick.kbId !== kbId) continue
          picks.push(pick)
        }
        const pickNames = new Set(picks.map((p) => p.name))
        const replaceIds = kb.files
          .filter((f) => removeFileIds.includes(f.id) && pickNames.has(f.name))
          .map((f) => f.id)
        const leftoverRemove = removeFileIds.filter((id) => !replaceIds.includes(id))

        const removed: string[] = []
        // Same-name replace must drop old vectors first. Fail closed — do not ingest.
        for (const fileId of replaceIds) {
          const del = await deleteCommittedFile(kbId, fileId)
          if (del) return del
          removed.push(fileId)
        }

        const fileIds: string[] = []
        let attempted = 0
        let errors = 0
        let firstError = ''
        const consumedPickIds: string[] = []
        for (const pick of picks) {
          attempted++
          try {
            await stat(pick.absPath)
          } catch {
            pendingPicks.delete(pick.pickId)
            consumedPickIds.push(pick.pickId)
            errors++
            if (!firstError) firstError = '无法读取文件'
            push({
              kbId,
              name: pick.name,
              phase: 'error',
              error: '无法读取文件',
              code: FatiaoErrorCode.KB_PARSE_FAILED,
            })
            continue
          }
          const r = await ingestPickedFile(kbId, pick)
          pendingPicks.delete(pick.pickId)
          consumedPickIds.push(pick.pickId)
          if (r.fileId) fileIds.push(r.fileId)
          if (r.error) {
            errors++
            if (!firstError) firstError = r.error
          }
        }

        for (const fileId of leftoverRemove) {
          const del = await deleteCommittedFile(kbId, fileId)
          if (del) {
            if (!firstError) firstError = del.message
            continue
          }
          removed.push(fileId)
        }

        if (fileIds.length === 0 && removed.length === 0 && (attempted > 0 || removeFileIds.length > 0)) {
          return failure(firstError || '保存失败')
        }
        if (firstError && fileIds.length === 0 && removed.length === 0) {
          return failure(firstError)
        }
        return success({ fileIds, removed, consumedPickIds, error: firstError || undefined })
      } finally {
        commitLocks.delete(kbId)
      }
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), errCode(err))
    }
  })

  ipcMain.handle('knowledge:dropPicks', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!knowledgeWanted(dataRoot)) return denyKb()
      const parsed = DropPicksSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const { kbId, pickIds } = parsed.data
      if (pickIds && pickIds.length > 0) {
        for (const id of pickIds) {
          const p = pendingPicks.get(id)
          if (p && p.kbId === kbId) pendingPicks.delete(id)
        }
      } else {
        dropPicks((p) => p.kbId === kbId)
      }
      return success({ dropped: true })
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
