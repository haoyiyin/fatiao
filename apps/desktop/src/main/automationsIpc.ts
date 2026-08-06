import { ipcMain } from 'electron'
import { z } from 'zod'
import {
  listAutomations,
  upsertAutomation,
  removeAutomation,
  setAutomationEnabled,
  snapshotWorkflowForAutomation,
} from './workflow/automationsStore'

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
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── Schemas ──

const MIN_INTERVAL_MS = 30_000

const ScheduleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('interval'),
    intervalMs: z.number().int().min(MIN_INTERVAL_MS),
  }),
  z.object({
    kind: z.literal('daily'),
    dailyAt: z.string().regex(/^\d{2}:\d{2}$/),
    timeZone: z.string().max(64).optional(),
  }),
  z.object({
    kind: z.literal('once'),
    at: z.string().min(1),
    timeZone: z.string().max(64).optional(),
  }),
  z.object({
    kind: z.literal('weekly'),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    at: z.string().regex(/^\d{2}:\d{2}$/),
    timeZone: z.string().max(64).optional(),
  }),
])

const UpsertSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  workflowId: z.string().optional(),
  enabled: z.boolean().optional(),
  schedule: ScheduleSchema.optional(),
  maxRuns: z.number().int().positive().nullable().optional(),
  notes: z.string().optional(),
})

const RemoveSchema = z.object({ id: z.string() })

const SetEnabledSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
})

// ── Registration ──

export function registerAutomationsIpc(): void {
  ipcMain.handle('automations:list', async (): Promise<Result<unknown>> => {
    try {
      return success(listAutomations())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('automations:upsert', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = UpsertSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = upsertAutomation(parsed.data as any)
      // Snapshot if workflowId present and enabled (or becoming enabled)
      if (result.workflowId && result.enabled) {
        snapshotWorkflowForAutomation(result.id, result.workflowId)
      }
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('automations:remove', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = RemoveSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const removed = removeAutomation(parsed.data.id)
      return success({ removed })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('automations:setEnabled', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = SetEnabledSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = setAutomationEnabled(parsed.data.id, parsed.data.enabled)
      if (!result) return failure('Automation not found')
      // Refresh snapshot when enabling
      if (result.enabled && result.workflowId) {
        snapshotWorkflowForAutomation(result.id, result.workflowId)
      }
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
