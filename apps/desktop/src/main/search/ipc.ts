/**
 * search/ipc.ts — typed main IPC for host search (issue #233 §2). Follows the
 * `library/ipc.ts` conventions exactly: async handle + `{ok,value|message}`
 * envelope + `isTrustedSender` gate + zod params. Renderer never sees a path —
 * hits carry ids and snippets only.
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import {
  ensureFresh,
  expandSearchScope,
  querySearchIndex,
  searchStatus,
  type SearchHit,
  type SearchQueryResult,
} from './index'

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
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

const KINDS = ['session', 'message', 'artifact'] as const
const QuerySchema = z.object({
  query: z.string().min(1).max(200),
  kinds: z.array(z.enum(KINDS)).max(3).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  expand: z.boolean().optional(),
  /** #249 — restrict to one bot's sessions. Omitted = all bots. */
  botId: z.string().min(1).max(64).optional(),
})

export function registerSearchIpc(getWin: () => BrowserWindow | null): void {
  ipcMain.handle('search:query', async (e, params: unknown): Promise<Result<SearchQueryResult>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getWin()?.webContents)) {
      return failure('拒绝：IPC 发送方不是主窗口')
    }
    try {
      const parsed = QuerySchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      if (parsed.data.expand) expandSearchScope()
      const fresh = await ensureFresh()
      return success({ ...querySearchIndex(parsed.data), hasMore: fresh.hasMore === true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('search:status', async (e): Promise<Result<ReturnType<typeof searchStatus>>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getWin()?.webContents)) {
      return failure('拒绝：IPC 发送方不是主窗口')
    }
    try {
      return success(searchStatus())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}

export type { SearchHit, SearchQueryResult }
