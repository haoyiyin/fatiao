import { ipcMain } from 'electron'
import { z } from 'zod'
import {
  listPlugins,
  getPlugin,
  getPluginDetail,
  setPluginEnabled,
  setPluginConfig,
  removePlugin,
  PluginRow,
  PluginDetail,
  PluginConfig,
} from './pluginsStore'

// ── Result types ──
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

// ── Zod schemas ──
const PluginIdSchema = z.object({
  pluginId: z.string().min(1),
})

const SetEnabledSchema = z.object({
  pluginId: z.string().min(1),
  enabled: z.boolean(),
})

const SetConfigSchema = z.object({
  pluginId: z.string().min(1),
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
})

export function registerPluginsIpc(dataRoot: string): void {
  ipcMain.handle('plugins:list', async (): Promise<Result<PluginRow[]>> => {
    try {
      return success(listPlugins(dataRoot))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(
    'plugins:get',
    async (_e, params: unknown): Promise<Result<PluginDetail>> => {
      try {
        const parsed = PluginIdSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const row = getPluginDetail(dataRoot, parsed.data.pluginId)
        if (!row) {
          return failure('Plugin not found')
        }
        return success(row)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'plugins:setEnabled',
    async (_e, params: unknown): Promise<Result<PluginRow>> => {
      try {
        const parsed = SetEnabledSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const row = setPluginEnabled(
          dataRoot,
          parsed.data.pluginId,
          parsed.data.enabled,
        )
        return success(row)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'plugins:remove',
    async (_e, params: unknown): Promise<Result<{ removed: true }>> => {
      try {
        const parsed = PluginIdSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        // fail-closed: refuse to remove a plugin that isn't there
        const row = getPlugin(dataRoot, parsed.data.pluginId)
        if (!row) {
          return failure('Plugin not found')
        }
        removePlugin(dataRoot, parsed.data.pluginId)
        return success({ removed: true })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'plugins:setConfig',
    async (_e, params: unknown): Promise<Result<PluginDetail>> => {
      try {
        const parsed = SetConfigSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const row = setPluginConfig(
          dataRoot,
          parsed.data.pluginId,
          parsed.data.config as PluginConfig,
        )
        return success(row)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
