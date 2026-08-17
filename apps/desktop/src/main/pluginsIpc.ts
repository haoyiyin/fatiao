import { BrowserWindow, ipcMain } from 'electron'
import { z } from 'zod'
import {
  listPlugins,
  getPlugin,
  getPluginDetail,
  setPluginEnabled,
  setPluginConfig,
  removePlugin,
  listEnabledPluginUi,
  PluginRow,
  PluginDetail,
  PluginConfig,
  EnabledPluginUi,
} from './pluginsStore'
import { syncPluginProviders } from './agent/modelAuth'
import { notifyProvidersChanged } from './agent/modelAuthIpc'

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

function maskPasswordConfig(detail: PluginDetail): PluginDetail {
  const options = detail.options.map((o) => ({ ...o }))
  const config: PluginConfig = { ...detail.config }
  for (const o of options) {
    if (o.type !== 'password') continue
    const v = config[o.key]
    if (typeof v === 'string' && v.length > 0) config[o.key] = '••••'
  }
  return { ...detail, options, config }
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

export function notifyPluginsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('plugins:changed')
  }
}

export function registerPluginsIpc(dataRoot: string): void {
  ipcMain.handle('plugins:list', async (): Promise<Result<PluginRow[]>> => {
    try {
      return success(listPlugins(dataRoot))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('plugins:listUi', async (): Promise<Result<EnabledPluginUi[]>> => {
    try {
      return success(listEnabledPluginUi(dataRoot))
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
        return success(maskPasswordConfig(row))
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
        void syncPluginProviders(dataRoot)
          .then(() => notifyProvidersChanged())
          .catch(() => { /* runtime not ready */ })
        notifyPluginsChanged()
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
        void syncPluginProviders(dataRoot)
          .then(() => notifyProvidersChanged())
          .catch(() => { /* runtime not ready */ })
        notifyPluginsChanged()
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
        void syncPluginProviders(dataRoot)
          .then(() => notifyProvidersChanged())
          .catch(() => { /* runtime not ready */ })
        return success(maskPasswordConfig(row))
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
