// mcp/ipc.ts — the three MCP config channels (nothing else).
//
//   mcp:list    ()                 → { servers, status }   current state, bounded wait
//   mcp:save    ({ servers })      → { servers, status }   write COMPLETE list, reconcile
//   mcp:refresh ()                 → { servers, status }   re-read the file, reconcile
//
// Frozen surface (the renderer lane codes against exactly this):
//
//   type McpListValue = { servers: McpServerEntry[]; status: McpHostStatus[] }
//   window.api.mcpList():            Promise<Result<McpListValue>>
//   window.api.mcpSave({ servers }): Promise<Result<McpListValue>>
//   window.api.mcpRefresh():         Promise<Result<McpListValue>>
//
// `McpServerEntry` is the store's own union (imported `type` only, for the
// `saveMcpServers` signature below) — the zod schema is what actually validates.
//
// Conventions are copied from the existing channels (`activityIpc.ts`,
// `sessionIpc.ts`): async `ipcMain.handle` + `{ ok, value } / { ok:false, message,
// fatiaoCode }` envelope + `isTrustedSender` main-window gate + zod params +
// try/catch so a renderer NEVER sees a thrown handler.
//
// Deliberate limits:
//   · there is NO generic file/process channel here — `mcp:save` is the only
//     write path and it accepts a validated server LIST (the store's own schema),
//     never a path and never a command that runs outside an explicit entry the
//     user wrote;
//   · enabling a stdio entry means "run this command": the settings UI must
//     confirm before saving an enabled stdio server (see lifecycle-report.md).
//     The host/main process never adds or enables a server by itself;
//   · `status[].toolCount` is a COUNT. Tool names are not part of this surface.

import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import { McpServerSchema, type McpServerEntry } from './store'
import {
  McpRuntimeError,
  listMcpServers,
  refreshMcpServers,
  saveMcpServers,
  type McpRuntimeSnapshot,
} from './runtime'

// ── Result envelope (same shape as the rest of the main process) ──

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

// ── Params ──

/**
 * `mcp:save` body. The entry shape is the STORE's schema (single source of
 * truth for ids, bounds, URL rules and "no secrets in v1"), so the renderer sees
 * the same field names the file on disk uses. The 200-entry cap is an IPC-level
 * work bound, not a storage rule: it keeps a hostile/looping renderer from
 * making the main process parse an unbounded array.
 */
const SaveParamsSchema = z
  .object({
    servers: z.array(McpServerSchema).max(200),
  })
  .strict()

// ── Handlers ──

let getMainWindowFn: (() => BrowserWindow | null) | undefined
let getDataRootFn: (() => string) | undefined

/**
 * Register the three handlers. Called from `main/index.ts` next to the other
 * feature modules:
 *
 *   registerMcpIpc(() => mainWindow, () => dataRoot)
 */
export function registerMcpIpc(
  getMainWindow: () => BrowserWindow | null,
  getDataRoot: () => string,
): void {
  getMainWindowFn = getMainWindow
  getDataRootFn = getDataRoot

  ipcMain.handle('mcp:list', async (e): Promise<Result<McpRuntimeSnapshot>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('MCP 配置需要数据根目录，当前不可用', 'E_NO_DATAROOT')
      return success(await listMcpServers(dataRoot))
    } catch (error) {
      return runtimeFailure(error)
    }
  })

  ipcMain.handle('mcp:save', async (e, params: unknown): Promise<Result<McpRuntimeSnapshot>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = SaveParamsSchema.safeParse(params)
      if (!parsed.success) return invalidServerList(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('MCP 配置需要数据根目录，当前不可用', 'E_NO_DATAROOT')
      return success(await saveMcpServers(dataRoot, parsed.data.servers))
    } catch (error) {
      return runtimeFailure(error)
    }
  })

  ipcMain.handle('mcp:refresh', async (e): Promise<Result<McpRuntimeSnapshot>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('MCP 配置需要数据根目录，当前不可用', 'E_NO_DATAROOT')
      return success(await refreshMcpServers(dataRoot))
    } catch (error) {
      return runtimeFailure(error)
    }
  })
}

// ── Gates / envelope helpers ──

function guard(e: { senderFrame?: unknown; sender?: unknown }): boolean {
  return isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)
}

function guardFailure(): Err {
  return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
}

/** dataRoot 取不到（没注册 / 取的时候抛）⇒ 空串，调用侧回 E_NO_DATAROOT。 */
function currentDataRoot(): string {
  try {
    return getDataRootFn?.() ?? ''
  } catch {
    return ''
  }
}

/** Forward the runtime's own actionable code; anything else is an unknown bug. */
function runtimeFailure(error: unknown): Err {
  if (error instanceof McpRuntimeError) return failure(error.message, error.code)
  return failure(error instanceof Error ? error.message : String(error), 'E_MCP_RUNTIME')
}

function invalidServerList(error: z.ZodError): Err {
  const issues = (error.issues as { path: readonly PropertyKey[]; message: string }[])
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path
        .map((part) => (typeof part === 'symbol' ? String(part.description ?? '?') : String(part)))
        .join('.')
      return `${path || '(root)'}: ${issue.message}`
    })
    .join('; ')
  return failure(`拒绝：servers 参数不合法（${issues}）`, 'E_INVALID_PARAMS')
}
