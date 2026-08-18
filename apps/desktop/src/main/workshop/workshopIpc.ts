import { ipcMain } from 'electron'
import { z } from 'zod'
import { isSteamAvailable, isSteamArchUnsupported } from './steamClient'
import { listWorkshopItems, type WorkshopItem } from './workshopQuery'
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

export function registerWorkshopIpc(dataRoot: string): void {
  ipcMain.handle(
    'workshop:status',
    async (): Promise<Result<{ available: boolean }>> => {
      if (isSteamArchUnsupported()) {
        return failure(
          'Steam workshop requires x64 Electron on ARM64 Windows (Unsupported OS: win32 arm64)',
          'E_STEAM_ARCH_UNSUPPORTED',
        )
      }
      try {
        return success({ available: isSteamAvailable() })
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
        return success(result)
      } catch (err) {
        if (err instanceof WorkshopError) {
          return failure(err.message, err.fatiaoCode, err.agreementUrl)
        }
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
