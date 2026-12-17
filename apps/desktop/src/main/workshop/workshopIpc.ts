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
  logSteamDiagnostic,
  retrySteamInitIfFailed,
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
import { notifyBotsChanged } from '../bots/ipc'
import { resolveSteamHelperPaths } from './steamHelper/resolveHelperPaths'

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
  tag: z.enum(['skill', 'plugin', 'bot']),
  page: z.number().int().min(1).max(100).optional(),
})

const InstallSchema = z.object({
  itemId: z.string().regex(/^\d+$/),
  kind: z.enum(['skill', 'plugin', 'bot']),
  reinstall: z.boolean().optional(),
})

const UnsubscribeSchema = z.object({
  itemId: z.string().regex(/^\d+$/),
  kind: z.enum(['skill', 'plugin', 'bot']),
})

const UploadSchema = z.object({
  kind: z.enum(['skill', 'plugin', 'bot']),
  slug: z.string().min(1),
  title: z.string().max(128).optional(),
  description: z.string().max(8000).optional(),
  changeNote: z.string().max(8000).optional(),
  visibility: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  previewPath: z.string().min(1).optional(),
  extraTags: z.array(z.string().min(1).max(255)).max(8).optional(),
})

// ── External-link allowlist ──
// `workshop:openExternal` is renderer-reachable, so the URL is validated in
// main before it ever reaches the OS shell. Only https on the two Steam hosts
// the workshop UI legitimately opens (legal agreement + Fatiao store page) is
// allowed; lookalike hosts, embedded credentials and any other scheme (http:,
// steam:, file:, …) are rejected. Pure so it can be exercised directly.
export function isAllowedWorkshopExternalUrl(rawUrl: string): boolean {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return false
  }
  if (u.protocol !== 'https:') return false
  // `https://user:pass@store.steampowered.com/…` must not pass: URL keeps the
  // credentials in username/password and forwards them to the browser.
  if (u.username !== '' || u.password !== '') return false
  // Exact hostname match — `store.steampowered.com.evil.example` is a
  // different hostname and never becomes a suffix match.
  return u.hostname === 'steamcommunity.com' || u.hostname === 'store.steampowered.com'
}

export function registerWorkshopIpc(
  dataRoot: string,
  getMainWindow?: () => BrowserWindow | null,
): void {
  const resolveMainContents = () => {
    const win = getMainWindow ? getMainWindow() : BrowserWindow.getAllWindows()[0]
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null
    return win.webContents ?? null
  }
  ipcMain.handle(
    'workshop:status',
    async (e): Promise<Result<{ available: boolean; helperMode: boolean }>> => {
      const mainContents = resolveMainContents()
      if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const helperPaths = resolveSteamHelperPaths()
        if (helperPaths.reason) {
          return failure(
            helperPaths.reason,
            !app.isPackaged ? 'E_STEAM_HELPER_MISSING_DEV' : E_STEAM_HELPER_MISSING,
          )
        }
        // Non-helper (x64 host / macOS / Linux). Retry a failed init first: the
        // attempt at startup can lose a race against the Steam client starting,
        // and the negative cache would otherwise keep the workshop dead until
        // the app restarts. The app never quits or relaunches itself here.
        if (!isHelperMode()) {
          retrySteamInitIfFailed()
          const available = isSteamAvailable()
          if (!available) logSteamDiagnostic('workshop status: steam unavailable (non-helper)')
          return success({ available, helperMode: false })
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
        logSteamDiagnostic('workshop status: helper init failed')
        return failure('Steam 未运行或辅助进程初始化失败')
      } catch (err) {
        logSteamDiagnostic(`workshop status threw: ${err instanceof Error ? err.message : String(err)}`)
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'workshop:list',
    async (
      e,
      params: unknown,
    ): Promise<Result<{ available: boolean; items: WorkshopItem[] }>> => {
      const mainContents = resolveMainContents()
      if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        retrySteamInitIfFailed()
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
    async (e, params: unknown): Promise<Result<InstallResult>> => {
      const mainContents = resolveMainContents()
      if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        retrySteamInitIfFailed()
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
        if (parsed.data.kind === 'bot' && result.status === 'installed') {
          notifyBotsChanged({ kind: 'created', botId: result.slug! })
          if (result.pluginsChanged) {
            notifyPluginsChanged()
            void syncPluginProviders(dataRoot)
              .then(() => notifyProvidersChanged())
              .catch(() => { /* runtime not ready */ })
          }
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
    async (e, params: unknown): Promise<Result<UnsubscribeResult>> => {
      const mainContents = resolveMainContents()
      if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        retrySteamInitIfFailed()
        const parsed = UnsubscribeSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const result = await unsubscribeWorkshopItem(dataRoot, parsed.data)
        invalidateWorkshopQueryCache()
        // Bot unsubscribe: never delete local bot, only remove subscription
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
    async (e): Promise<Result<{ synced: number; botsSynced?: string[]; pluginsChanged?: boolean }>> => {
      const mainContents = resolveMainContents()
      if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        retrySteamInitIfFailed()
        const result = await syncWorkshopSubscriptions(dataRoot)
        if (result.botsSynced?.length) {
          for (const botId of result.botsSynced) notifyBotsChanged({ kind: 'updated', botId })
        }
        if (result.pluginsChanged) {
          notifyPluginsChanged()
          void syncPluginProviders(dataRoot)
            .then(() => notifyProvidersChanged())
            .catch(() => { /* runtime not ready */ })
        }
        return success(result)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'workshop:upload',
    async (e, params: unknown): Promise<Result<PublishResult>> => {
      const mainContents = resolveMainContents()
      if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        retrySteamInitIfFailed()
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
    const mainContents = resolveMainContents()
    if (!isTrustedSender(e.senderFrame ?? e.sender, mainContents)) {
      return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    }
    const parsed = z.object({ url: z.string() }).safeParse(params)
    if (!parsed.success) return failure(formatZodError(parsed.error))
    if (!isAllowedWorkshopExternalUrl(parsed.data.url)) {
      return failure('url not allowed')
    }
    await shell.openExternal(parsed.data.url)
    return success(null)
  })
}
