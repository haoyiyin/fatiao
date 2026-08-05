import { ipcMain } from 'electron'
import { z } from 'zod'
import {
  ensureSessionDir,
  deleteSessionDir,
  getSessionEntry,
  resolveSessionAbsolutePath,
} from './session/store'
import { deleteWorkflowBySession } from './workflow/store'
import { clearTodoSession } from './agent/todo/todoStore'

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string): Err {
  return { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => i.message).join('; ')
}

// ── Schemas ──
const EnsureDirSchema = z.object({
  sessionId: z.string().min(1),
  firstMessage: z.string().optional(),
})

const SessionIdSchema = z.object({
  sessionId: z.string().min(1),
})

// ── Shared result type ──
interface EnsureDirValue {
  sessionId: string
  relativeDir: string
  createdDate: string
  folderName: string
  absolutePath: string
}

interface GetDirValue {
  sessionId: string
  relativeDir: string
  createdDate: string
  folderName: string
  absolutePath: string
}

export function registerSessionIpc(): void {
  ipcMain.handle('session:ensureDir', async (_e, params: unknown): Promise<Result<EnsureDirValue>> => {
    try {
      const parsed = EnsureDirSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, firstMessage } = parsed.data
      const result = ensureSessionDir(sessionId, firstMessage)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:deleteDir', async (_e, params: unknown): Promise<Result<{ removed: boolean; relativeDir?: string }>> => {
    try {
      const parsed = SessionIdSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId } = parsed.data
      deleteWorkflowBySession(sessionId)
      clearTodoSession(sessionId)
      const result = deleteSessionDir(sessionId)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:getDir', async (_e, params: unknown): Promise<Result<GetDirValue | null>> => {
    try {
      const parsed = SessionIdSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId } = parsed.data
      const entry = getSessionEntry(sessionId)
      if (!entry) return success(null)

      const absolutePath = resolveSessionAbsolutePath(sessionId)
      if (!absolutePath) return success(null) // poisoned relativeDir
      return success({
        sessionId: entry.sessionId,
        relativeDir: entry.relativeDir,
        createdDate: entry.createdDate,
        folderName: entry.folderName,
        absolutePath,
      })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
