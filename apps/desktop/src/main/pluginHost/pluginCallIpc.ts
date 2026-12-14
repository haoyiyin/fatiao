// pluginCallIpc.ts — PORT A: the generic renderer → pack service RPC.
//
// Any ENABLED pack whose backend registered a service via
// bridge.registerService(name, fn) becomes reachable from its own UI half with
//
//   ctx.host.call(method, args)  →  window.api.pluginsCall({ slug, method, args })
//      →  ipcMain.handle('plugins:call')  →  invokePluginService(slug, method, args)
//
// This is the single port that lets ANY pack own its renderer-facing API, so the
// host can delete per-pack IPC shells later. The host stays a thin router: it
// knows nothing about individual pack methods.
//
// Fail-closed chain (the renderer is never trusted):
//   a. isTrustedSender — the main window's frame only
//   b. zod parse { slug: SAFE_SLUG, method: /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/, args? }
//   c. slug must be an ENABLED disk pack (pluginsStore via pluginHost/registry)
//   d. invokePluginService(slug, method, args) — throws when the pack backend is
//      not active or the service is not registered; surfaced as { ok:false }
//
// Every failure is a { ok:false, message } envelope: nothing throws across IPC.
// The pack names no host capability here — being enabled is the only gate.

import { ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import { isPluginEnabledForAnyBot } from '../pluginsStore'
import { getAnyPlugin } from './registry'
import { SAFE_SLUG } from '../pluginManifest'
import { invokePluginService } from '../plugins/hostBridge'

// ── Result types (mirrors scheduleIpc / todoIpc) ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
export type PluginCallResult<T = unknown> = Ok<T> | Err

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

// Service method names are the pack's own identifiers; the same shape the
// hostBridge enforces at registerService time so a round-trip name always
// round-trips.
export const PLUGIN_CALL_METHOD_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/

export const PluginCallSchema = z.object({
  slug: z.string().regex(SAFE_SLUG),
  method: z.string().regex(PLUGIN_CALL_METHOD_RE),
  args: z.unknown().optional(),
})

/**
 * Pure(ish) dispatch — no electron, no sender check. Exported so the selfcheck
 * can exercise the gate + routing under plain node. `dataRoot` is a string here
 * (the IPC registrar wraps a `() => string` getter).
 */
export async function handlePluginCall(
  dataRoot: string,
  params: unknown,
): Promise<PluginCallResult> {
  const parsed = PluginCallSchema.safeParse(params)
  if (!parsed.success) return failure(formatZodError(parsed.error))
  const { slug, method, args } = parsed.data

  // Enabled pack only. getAnyPlugin returns null for a missing dir / bad
  // manifest, and .enabled is false for a tombstoned (disabled.json) slug.
  // The lookup touches disk, so guard it: a read error must never escape as a
  // thrown IPC rejection.
  let row: ReturnType<typeof getAnyPlugin>
  try {
    row = getAnyPlugin(dataRoot, slug)
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }
  if (!row) return failure(`plugin not found: ${slug}`)
  // Enabled on ANY bot (not just default) counts: one backend serves all bots.
  if (!row.enabled && !isPluginEnabledForAnyBot(dataRoot, slug)) return failure(`plugin disabled: ${slug}`)

  try {
    const value = await invokePluginService(slug, method, args)
    return success(value)
  } catch (err) {
    // invokePluginService throws for "backend not active" / "service not
    // registered"; those (and any pack handler throw) become the message.
    return failure(err instanceof Error ? err.message : String(err))
  }
}

export function registerPluginCallIpc(
  dataRoot: () => string,
  getWindow: () => BrowserWindow | null,
): void {
  ipcMain.handle(
    'plugins:call',
    async (e: IpcMainInvokeEvent, params: unknown): Promise<PluginCallResult> => {
      try {
        if (!isTrustedSender(e.senderFrame ?? e.sender, getWindow()?.webContents)) {
          return failure('拒绝：IPC 发送方不是主窗口')
        }
        return await handlePluginCall(dataRoot(), params)
      } catch (err) {
        // Belt-and-braces: no failure path may reject the IPC call.
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
