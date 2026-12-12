/**
 * `steam:microtxn*` IPC — in-app Steam Wallet top-ups.
 *
 * Mirrors steamProfileIpc.ts / agent/oauth/ipc.ts: sender-checked, zod-validated
 * handlers that return the `{ ok, value } | { ok, message }` envelope, plus a
 * push channel for Overlay phases so the renderer can show progress. All error
 * messages pass through `sanitizeOAuthError` before crossing the bridge.
 */
import { ipcMain, shell, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from './ipcSender'
import { sanitizeOAuthError } from './agent/oauth/providers/shared'
import {
  createSteamMicrotxnController,
  validateSteamCheckoutUrl,
  type SteamMicrotxnStatusEvent,
  type SteamTopupPackId,
} from './workshop/steamMicrotxn'

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}

function failure(message: string): Err {
  return { ok: false, message: sanitizeOAuthError(message) }
}

const PACK_IDS = ['pack_5', 'pack_10', 'pack_20', 'pack_50'] as const

export function registerSteamMicrotxnIpc(
  getMainWindow: () => BrowserWindow | null | undefined,
): void {
  const checkSender = (e: Electron.IpcMainInvokeEvent | undefined): boolean => {
    const mainWc = getMainWindow()?.webContents
    if (!e || !mainWc) return true
    const wcId = (mainWc as { id?: unknown }).id
    if (typeof wcId !== 'number') return true
    return isTrustedSender(e.senderFrame ?? e.sender, mainWc)
  }

  const controller = createSteamMicrotxnController({
    // Valve's official `user_session: 'web'` checkout: the console answers /init
    // with an https `steamUrl` on checkout.steampowered.com, we open it in the
    // user's browser and poll /finalize. This works on every seat (Win x64 /
    // ARM64, macOS, software GPU, non-Steam launches) because it needs no
    // GameOverlayRenderer injection.
    userSession: 'web',
    openCheckoutUrl: async (url) => {
      await shell.openExternal(validateSteamCheckoutUrl(url))
    },
    onStatus: (ev: SteamMicrotxnStatusEvent) => {
      const win = getMainWindow()
      if (!win || win.isDestroyed()) return
      try {
        win.webContents.send('steam:microtxnStatus', ev)
      } catch {
        /* window went away between the check and the send */
      }
    },
  })

  // ── steam:microtxnPacks ──
  ipcMain.handle('steam:microtxnPacks', async (e): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('E_UNTRUSTED_SENDER')
    try {
      return success(await controller.fetchPacks())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── steam:microtxnStart ──
  ipcMain.handle('steam:microtxnStart', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('E_UNTRUSTED_SENDER')
    const parsed = z
      .object({
        packId: z.enum(PACK_IDS),
        language: z.string().trim().min(1).max(32).optional(),
      })
      .safeParse(params)
    if (!parsed.success) {
      return failure(parsed.error.issues.map((i) => i.message).join('; '))
    }
    try {
      return success(
        await controller.start({
          packId: parsed.data.packId as SteamTopupPackId,
          language: parsed.data.language,
        }),
      )
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── steam:microtxnFinalize ──
  ipcMain.handle('steam:microtxnFinalize', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('E_UNTRUSTED_SENDER')
    const parsed = z
      .object({ orderId: z.string().trim().regex(/^\d+$/) })
      .safeParse(params)
    if (!parsed.success) {
      return failure(parsed.error.issues.map((i) => i.message).join('; '))
    }
    try {
      return success(await controller.finalize(parsed.data.orderId))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── steam:microtxnCancel ──
  ipcMain.handle('steam:microtxnCancel', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('E_UNTRUSTED_SENDER')
    const parsed = z
      .object({ orderId: z.string().trim().min(1).max(64).optional() })
      .safeParse(params ?? {})
    if (!parsed.success) {
      return failure(parsed.error.issues.map((i) => i.message).join('; '))
    }
    try {
      return success(await controller.cancel(parsed.data.orderId))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
