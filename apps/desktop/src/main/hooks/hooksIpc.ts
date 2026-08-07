import { ipcMain } from 'electron'
import { z } from 'zod'
import {
  listHooks,
  upsertHook,
  removeHook,
  toggleHook,
  type HookSource,
} from './hooksStore'
import {
  setImapConfig,
  getImapConfigForRenderer,
  type ImapConfig,
} from './imapConfig'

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

const FileWatchSourceSchema = z.object({
  kind: z.literal('fileWatch'),
  paths: z.array(z.string()).min(1, 'fileWatch 必须提供至少一个监控路径'),
  debounceMs: z.number().int().min(0),
})

const HotkeySourceSchema = z.object({
  kind: z.literal('hotkey'),
  accelerator: z.string().min(1, 'hotkey 必须提供 accelerator'),
})

const HookSourceSchema = z.discriminatedUnion('kind', [
  FileWatchSourceSchema,
  HotkeySourceSchema,
  // imap source — accepted in B2a. config is optional; the actual IMAP config
  // is stored main-side in imap.json and never returned to renderer.
  z.object({
    kind: z.literal('imap'),
    config: z.unknown().optional(),
  }),
  // webhook source — accepted in B2b
  z.object({
    kind: z.literal('webhook'),
    token: z.string().optional(),
    port: z.number().int().min(1).max(65535).optional(),
  }),
])

const UpsertSchema = z.object({
  id: z.string().optional(),
  workflowId: z.string().optional(),
  enabled: z.boolean().optional(),
  source: HookSourceSchema.optional(),
})

const RemoveSchema = z.object({ id: z.string() })

const ToggleSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
})

// ── Registration ──

export function registerHooksIpc(): void {
  ipcMain.handle('hooks:list', async (): Promise<Result<unknown>> => {
    try {
      return success(listHooks())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('hooks:upsert', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = UpsertSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = upsertHook(parsed.data as any)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('hooks:remove', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = RemoveSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const removed = removeHook(parsed.data.id)
      return success({ removed })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('hooks:toggle', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = ToggleSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const result = toggleHook(parsed.data.id, parsed.data.enabled)
      if (!result) return failure('Hook not found')
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── IMAP config (main-only secret boundary) ──

  const SetImapConfigSchema = z.object({
    host: z.string().min(1, 'IMAP 服务器地址不能为空'),
    port: z.number().int().min(1).max(65535),
    user: z.string().min(1, 'IMAP 用户名不能为空'),
    password: z.string().min(1, 'IMAP 密码不能为空'),
  })

  ipcMain.handle('hooks:setImapConfig', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = SetImapConfigSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const cfg: ImapConfig = {
        host: parsed.data.host,
        port: parsed.data.port,
        user: parsed.data.user,
        password: parsed.data.password,
      }
      setImapConfig(cfg)
      // Return secret-free DTO
      const dto = getImapConfigForRenderer()
      return success(dto ?? {})
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('hooks:getImapConfig', async (): Promise<Result<unknown>> => {
    try {
      const dto = getImapConfigForRenderer()
      return success(dto)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
