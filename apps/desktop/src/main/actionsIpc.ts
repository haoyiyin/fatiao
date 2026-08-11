import { ipcMain } from 'electron'
import { z } from 'zod'
import { listActions, getAction, removeAction } from './actions/actionsStore'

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

export function registerActionsIpc(): void {
  ipcMain.handle('actions:list', async (): Promise<Result<unknown>> => {
    try {
      return success(listActions())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  const ActionsGetParams = z.object({
    actionId: z.string().min(1).max(128),
  })

  ipcMain.handle('actions:get', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = ActionsGetParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const action = getAction(parsed.data.actionId)
      if (!action) return failure(`Action not found: "${parsed.data.actionId}"`)
      return success(action)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  const ActionsRemoveParams = z.object({
    actionId: z.string().min(1).max(128),
  })

  ipcMain.handle('actions:remove', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = ActionsRemoveParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const removed = removeAction(parsed.data.actionId)
      if (!removed) return failure(`Action not found: "${parsed.data.actionId}"`)
      return success({ removed: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
