import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../agentIpc'
import {
  isSteamAvailable,
  isHelperMode,
  getWorkshopClientAsync,
  isSteamArchUnsupportedAsync,
  E_STEAM_HELPER_MISSING,
  E_STEAM_HELPER_CRASHED,
  E_STEAM_HELPER_TIMEOUT,
  type AsyncWorkshopClient,
} from './steamClient'
import { listWorkshopItems, invalidateWorkshopQueryCache, type WorkshopItem } from './workshopQuery'
import {
  installWorkshopItem,
  syncWorkshopSubscriptions,
  unsubscribeWorkshopItem,
  WorkshopError,
  type InstallResult,
  type UnsubscribeResult,
} from './workshopInstall'
import { publishWorkshopItem, type PublishResult } from './workshopPublish'
import { notifyPluginsChanged } from '../pluginsIpc'
import { syncPluginProviders } from '../agent/modelAuth'
import { notifyProvidersChanged } from '../agent/modelAuthIpc'

// ── Result types (copied from skillsIpc.ts — do not extract a shared helper) ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string; agreementUrl?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string, agreementUrl?: string): Err {
  return { ok: false, message, ...(fatiaoCode ? { fatiaoCode } : {}), ...(agreementUrl ? { agreementUrl } : {}) }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── Zod schema ──
const ListSchema = z.object({
  tag: z.enum(['skill', 'plugin']),
  page: z.number().int().min(1).max(100).optional(),
})

const InstallSchema = z.object({
  itemId: z.string().regex(/^\d+$/),
  kind: z.enum(['skill', 'plugin']),
  reinstall: z.boolean().optional(),
})

const UnsubscribeSchema = z.object({
  itemId: z.string().regex(/^\d+$/),
  kind: z.enum(['skill', 'plugin']),
})

const UploadSchema = z.object({
  kind: z.enum(['skill', 'plugin']),
  slug: z.string().min(1),
  title: z.string().max(128).optional(),
  description: z.string().max(8000).optional(),
  changeNote: z.string().max(8000).optional(),
  visibility: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  previewPath: z.string().min(1).optional(),
  extraTags: z.array(z.string().min(1).max(255)).max(8).optional(),
})

/**
 * A double-clicked exe/.app is not attached to the running Steam client, so
 * steamworks.init fails even when Steam is open and the account owns Fatiao.
 * The workshop panel then says Steam is not running. Hand the process back to
 * Steam (steam://rungameid) once; Steam relaunches us with SteamAppId set and
 * the client attaches. Only when that handoff itself fails is Steam really
 * absent.
 */
async function relaunchUnderSteam(): Promise<boolean> {
  if (!app.isPackaged) return false
  if (process.env.SteamAppId || process.env.SteamGameId) return false
  const { relaunchSteamNative } = await import('./steamLaunchGate')
  const { STEAM_APP_ID } = await import('./steamClient')
  return relaunchSteamNative(process.platform, Number(STEAM_APP_ID))
}

export function registerWorkshopIpc(dataRoot: string): void {
  ipcMain.handle(
    'workshop:status',
    async (): Promise<Result<{ available: boolean; helperMode: boolean }>> => {
      try {
        // Non-helper (x64 host / macOS / Linux). A direct launch is not attached
        // to the running Steam client, so init fails even when Steam is open.
        if (!isHelperMode()) {
          if (!isSteamAvailable() && (await relaunchUnderSteam())) {
            app.quit()
            return failure('正在通过 Steam 重新启动')
          }
          return success({ available: isSteamAvailable(), helperMode: false })
        }
        // Helper mode (ARM64 Windows): resolve the async client. A null return
        // means Steam not running (helper alive); a thrown host error (missing /
        // crashed / timeout) surfaces its own fatiaoCode + message.
        let client: AsyncWorkshopClient | null = null
        try {
          client = await getWorkshopClientAsync()
        } catch (err) {
          const code = (err as { code?: string })?.code
          if (
            code === E_STEAM_HELPER_MISSING ||
            code === E_STEAM_HELPER_CRASHED ||
            code === E_STEAM_HELPER_TIMEOUT
          ) {
            return failure((err as { message?: string })?.message ?? 'Steam 辅助进程错误', code)
          }
          // Non-host error: fall through to the arch/availability check below.
        }
        if (client) {
          return success({ available: true, helperMode: true })
        }
        if (await isSteamArchUnsupportedAsync()) {
          return failure(
            'Steam workshop requires x64 Electron on ARM64 Windows (Unsupported OS: win32 arm64)',
            'E_STEAM_ARCH_UNSUPPORTED',
          )
        }
        if (await relaunchUnderSteam()) {
          app.quit()
          return failure('正在通过 Steam 重新启动')
        }
        return failure('Steam 未运行或辅助进程初始化失败')
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'workshop:list',
    async (
      _e,
      params: unknown,
    ): Promise<Result<{ available: boolean; items: WorkshopItem[] }>> => {
      try {
        const parsed = ListSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const result = await listWorkshopItems(
          dataRoot,
          parsed.data.tag,
          parsed.data.page,
        )
        return success(result)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'workshop:install',
    async (_e, params: unknown): Promise<Result<InstallResult>> => {
      try {
        const parsed = InstallSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const result = await installWorkshopItem(dataRoot, parsed.data)
        invalidateWorkshopQueryCache()
        if (parsed.data.kind === 'plugin' && result.status === 'installed') {
          notifyPluginsChanged()
          void syncPluginProviders(dataRoot)
            .then(() => notifyProvidersChanged())
            .catch(() => { /* runtime not ready */ })
        }
        return success(result)
      } catch (err) {
        if (err instanceof WorkshopError) {
          return failure(err.message, err.fatiaoCode)
        }
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'workshop:unsubscribe',
    async (_e, params: unknown): Promise<Result<UnsubscribeResult>> => {
      try {
        const parsed = UnsubscribeSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const result = await unsubscribeWorkshopItem(dataRoot, parsed.data)
        invalidateWorkshopQueryCache()
        if (parsed.data.kind === 'plugin') {
          notifyPluginsChanged()
          void syncPluginProviders(dataRoot)
            .then(() => notifyProvidersChanged())
            .catch(() => { /* runtime not ready */ })
        }
        return success(result)
      } catch (err) {
        if (err instanceof WorkshopError) {
          return failure(err.message, err.fatiaoCode, err.agreementUrl)
        }
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'workshop:sync',
    async (): Promise<Result<{ synced: number }>> => {
      try {
        const result = await syncWorkshopSubscriptions(dataRoot)
        return success(result)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'workshop:upload',
    async (_e, params: unknown): Promise<Result<PublishResult>> => {
      try {
        const parsed = UploadSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const result = await publishWorkshopItem(dataRoot, parsed.data)
        invalidateWorkshopQueryCache()
        return success(result)
      } catch (err) {
        if (err instanceof WorkshopError) {
          return failure(err.message, err.fatiaoCode, err.agreementUrl)
        }
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle('workshop:openExternal', async (e, params: unknown) => {
    const mainContents = BrowserWindow.getAllWindows()[0]?.webContents ?? null
    if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
      return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    }
    const parsed = z.object({ url: z.string() }).safeParse(params)
    if (!parsed.success) return failure(formatZodError(parsed.error))
    let u: URL
    try {
      u = new URL(parsed.data.url)
    } catch {
      return failure('invalid url')
    }
    if (u.protocol !== 'https:' || u.hostname !== 'steamcommunity.com') {
      return failure('url not allowed')
    }
    await shell.openExternal(parsed.data.url)
    return success(null)
  })
}
