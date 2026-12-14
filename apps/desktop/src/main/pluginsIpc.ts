import { BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { z } from 'zod'
import {
  setPluginConfig,
  listEnabledPluginUi,
  listEnabledPluginMetas,
  pluginsRoot,
} from './pluginsStore'
import type { PluginRow, PluginDetail, PluginConfig, EnabledPluginUi } from './pluginsStore'
import { readPluginManifestFile } from './pluginManifest'
import { collectEnabledPluginLocales } from './pluginLocales'
import {
  getAnyPluginDetail,
  listAllPlugins,
  removablePluginSlug,
  removeAnyPlugin,
  setAnyPluginEnabled,
} from './pluginHost/registry'
import { PLUGIN_ERR, PLUGIN_ERR_ZH } from './pluginHost/pluginErrors'
import { isTrustedSender } from './agentIpc'
import { isTrustedSenderForEvent, setMainWindowGetter } from './ipcSender'
import {
  readPluginAsset,
  writePluginCache,
  readPluginCache,
  deletePluginCache,
} from './pluginHost/pluginAssets'
import { syncPluginProviders } from './agent/modelAuth'
import { notifyProvidersChanged } from './agent/modelAuthIpc'
import {
  PIN_SEATS,
  readChrome,
  setPin,
  defaultPinsFromManifests,
} from './pluginHost/chromeStore'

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

/** #265 — the switch is per bot; omitted keeps today's shape (`default`). */
const SetEnabledSchema = z.object({
  pluginId: z.string().min(1),
  enabled: z.boolean(),
  botId: z.string().min(1).max(64).optional(),
})

/** #265 — one bot's view of the shared catalog. Omitted → the pre-#265 shape. */
const BotScopeSchema = z.object({
  botId: z.string().min(1).max(64).optional(),
})

function botScopeOf(params: unknown): string | undefined {
  if (params === undefined || params === null) return undefined
  const parsed = BotScopeSchema.safeParse(params)
  return parsed.success ? parsed.data.botId : undefined
}

const SetConfigSchema = z.object({
  pluginId: z.string().min(1),
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
})

const SetPinSchema = z.object({
  storageKey: z.string().min(1).max(64),
  seat: z.enum(PIN_SEATS),
  pinned: z.boolean(),
})

const ReadAssetSchema = z.object({
  slug: z.string().min(1).max(128),
  path: z.string().min(1).max(1024),
})

const WriteCacheSchema = z.object({
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(255),
  bytes: z.custom<Uint8Array>((v) => v instanceof Uint8Array, {
    message: 'bytes must be Uint8Array',
  }),
})

const ReadCacheSchema = z.object({
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(255),
})

const DeleteCacheSchema = z.object({
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(255),
})

// ── CORS-free loopback http bridge for plugin UI ──
// Only allow http(s) to localhost / 127.0.0.1 / [::1]; reject file: and any
// external host so a plugin UI cannot reach the network through the host.
export function isNetFetchUrlAllowed(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'
}

/**
 * Extended URL gate for plugins:netFetch.
 * Loopback always allowed (isNetFetchUrlAllowed semantics unchanged).
 * https: allowed only when netHttpsGranted (any enabled plugin declares
 * permissions: ['net.https']). Everything else false.
 * ponytail: renderer netFetch calls are window-scoped with no per-slug
 * attribution, so granting is window-wide once ANY enabled plugin holds
 * net.https. Known limitation; revisit if per-plugin attribution needed.
 */
export function isNetFetchUrlAllowedExtended(
  raw: string,
  netHttpsGranted: boolean,
): boolean {
  if (isNetFetchUrlAllowed(raw)) return true
  if (!netHttpsGranted) return false
  try {
    return new URL(raw).protocol === 'https:'
  } catch {
    return false
  }
}

const NetFetchSchema = z.object({
  url: z.string().min(1),
  init: z
    .object({
      method: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.union([z.string(), z.instanceof(Uint8Array)]).optional(),
    })
    .optional(),
})

function mapAssetError(err: unknown): Err {
  if (err instanceof Error) {
    const code = (err as unknown as { fatiaoCode?: string }).fatiaoCode
    if (code) {
      return failure(PLUGIN_ERR_ZH[code as keyof typeof PLUGIN_ERR_ZH] ?? err.message, code)
    }
  }
  return failure(err instanceof Error ? err.message : String(err))
}

export function notifyPluginsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('plugins:changed')
  }
}

/** True for loopback / private / link-local hosts (incl. 0.0.0.0/8, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, ::1, fe80::/10, fc00::/7). */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0') return true
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) {
    const a = Number(v4[1]); const b = Number(v4[2])
    if (a === 127 || a === 0 || a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (/^[0-9a-f:]+$/.test(h)) {
    if (h === '::1' || h.startsWith('::ffff:127.') || h.startsWith('::ffff:10.') || h.startsWith('::ffff:192.168.')) return true
    if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true
  }
  return false
}

/** A redirect target is acceptable only under the same grant as the initial
 *  URL AND never to a private/loopback/link-local host on a non-HTTPS scheme
 *  hop from an HTTPS origin (downgrade), nor to a non-HTTPS scheme at all. */
export function isNetFetchRedirectAllowed(raw: string, netHttpsGranted: boolean, fromRaw?: string): boolean {
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (!isPrivateOrLoopbackHost(u.hostname) && u.protocol !== 'https:') return false
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
  if (fromRaw) {
    try {
      const from = new URL(fromRaw)
      if (from.protocol === 'https:' && u.protocol !== 'https:') return false
    } catch { /* ignore */ }
  }
  // Loopback hops stay allowed only on http/https to loopback hosts; public
  // targets require https + grant (same rule as the initial URL).
  if (isPrivateOrLoopbackHost(u.hostname)) {
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]' || u.hostname.endsWith('.localhost')
  }
  return isNetFetchUrlAllowedExtended(raw, netHttpsGranted)
}

export function registerPluginsIpc(
  dataRoot: string,
  getMainWindow: () => BrowserWindow | null,
): void {
  setMainWindowGetter(getMainWindow)
  ipcMain.handle('plugins:list', async (e, params?: unknown): Promise<Result<PluginRow[]>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
    try {
      return success(listAllPlugins(dataRoot, botScopeOf(params)))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('plugins:listUi', async (e): Promise<Result<EnabledPluginUi[]>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
    try {
      return success(listEnabledPluginUi(dataRoot))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(
    'plugins:get',
    async (e, params: unknown): Promise<Result<PluginDetail>> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      try {
        const parsed = PluginIdSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const row = getAnyPluginDetail(dataRoot, parsed.data.pluginId)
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
    async (e, params: unknown): Promise<Result<PluginRow>> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      try {
        const parsed = SetEnabledSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const row = setAnyPluginEnabled(
          dataRoot,
          parsed.data.pluginId,
          parsed.data.enabled,
          parsed.data.botId,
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
    async (e, params: unknown): Promise<Result<{ removed: true }>> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      try {
        const parsed = PluginIdSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        // Resolve the slug against the plugins root itself: a leftover dir with
        // a missing/invalid plugin.json does not load as a row (getAnyPlugin →
        // null) but is a real directory the user must be able to uninstall.
        // removablePluginSlug keeps the safe-slug + path-jail guarantees.
        const slug = removablePluginSlug(dataRoot, parsed.data.pluginId)
        if (!slug) {
          return failure('Plugin not found')
        }
        await removeAnyPlugin(dataRoot, slug)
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
    'plugins:getChrome',
    async (e): Promise<Result<{ defaults: Record<string, Record<string, boolean>>; pins: Record<string, Record<string, boolean>> }>> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      try {
        const slugs = listEnabledPluginMetas(dataRoot).map((r) => r.slug)
        const defaults = defaultPinsFromManifests(dataRoot, slugs)
        return success({ defaults, pins: readChrome(dataRoot) })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'plugins:setPin',
    async (e, params: unknown): Promise<Result<{ storageKey: string; seat: string; pinned: boolean }>> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      try {
        const parsed = SetPinSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        setPin(
          dataRoot,
          parsed.data.storageKey,
          parsed.data.seat,
          parsed.data.pinned,
        )
        notifyPluginsChanged()
        return success({
          storageKey: parsed.data.storageKey,
          seat: parsed.data.seat,
          pinned: parsed.data.pinned,
        })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'plugins:setConfig',
    async (e, params: unknown): Promise<Result<PluginDetail>> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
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
        notifyPluginsChanged()
        return success(maskPasswordConfig(row))
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle('plugins:listLocales', async (e): Promise<Result<unknown>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
    try {
      return success(collectEnabledPluginLocales(dataRoot))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(
    'plugins:readAsset',
    async (e, params: unknown): Promise<Result<Uint8Array>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = ReadAssetSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        const bytes = readPluginAsset(dataRoot, parsed.data.slug, parsed.data.path)
        return success(bytes)
      } catch (err) {
        return mapAssetError(err)
      }
    },
  )

  ipcMain.handle(
    'plugins:writeCache',
    async (e, params: unknown): Promise<Result<{ name: string; size: number }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = WriteCacheSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        writePluginCache(dataRoot, parsed.data.slug, parsed.data.name, parsed.data.bytes)
        return success({ name: parsed.data.name, size: parsed.data.bytes.length })
      } catch (err) {
        return mapAssetError(err)
      }
    },
  )

  ipcMain.handle(
    'plugins:readCache',
    async (e, params: unknown): Promise<Result<Uint8Array>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = ReadCacheSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        const bytes = readPluginCache(dataRoot, parsed.data.slug, parsed.data.name)
        return success(bytes)
      } catch (err) {
        return mapAssetError(err)
      }
    },
  )

  ipcMain.handle(
    'plugins:deleteCache',
    async (e, params: unknown): Promise<Result<{ removed: number; freedBytes: number }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = DeleteCacheSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        const result = deletePluginCache(dataRoot, parsed.data.slug, parsed.data.name)
        return success(result)
      } catch (err) {
        return mapAssetError(err)
      }
    },
  )

  ipcMain.handle(
    'plugins:netFetch',
    async (
      e,
      params: unknown,
    ): Promise<Result<{ status: number; headers: Record<string, string>; body: Uint8Array }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = NetFetchSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        // ponytail: window-scoped — any enabled net.https plugin grants
        // window-wide https fetch (no per-slug attribution on the call).
        const netHttpsGranted = listEnabledPluginMetas(dataRoot).some((p) => {
          const manifest = readPluginManifestFile(join(pluginsRoot(dataRoot), p.slug))
          return manifest?.permissions?.includes('net.https') ?? false
        })
        if (!isNetFetchUrlAllowedExtended(parsed.data.url, netHttpsGranted)) {
          return failure('仅允许访问本机回环地址或声明 net.https 插件的 https 地址', 'E_NET_FETCH_DENIED')
        }
        {
          let u0: URL | null = null
          try { u0 = new URL(parsed.data.url) } catch { u0 = null }
          if (u0 && isPrivateOrLoopbackHost(u0.hostname) && !(u0.hostname === '127.0.0.1' || u0.hostname === 'localhost' || u0.hostname === '::1' || u0.hostname === '[::1]')) {
            return failure('仅允许访问本机回环地址或声明 net.https 插件的 https 地址', 'E_NET_FETCH_DENIED')
          }
        }
        const maxRedirects = 5
        const maxBytes = 16 * 1024 * 1024
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 15_000)
        try {
          let current = parsed.data.url
          let initHeaders: Record<string, string> | undefined = parsed.data.init?.headers ? { ...parsed.data.init.headers } : undefined
          const fetchInit = (): RequestInit => ({ ...parsed.data.init, headers: initHeaders, redirect: 'manual', signal: controller.signal })
          let res = await fetch(current, fetchInit())
          for (
            let hop = 0;
            hop < maxRedirects && res.status >= 300 && res.status < 400;
            hop++
          ) {
            const loc = res.headers.get('location')
            if (!loc) break
            let resolved: URL
            try {
              resolved = new URL(loc, current)
            } catch {
              return failure('重定向地址无效', 'E_NET_FETCH_DENIED')
            }
            if (!isNetFetchUrlAllowedExtended(resolved.href, netHttpsGranted) || !isNetFetchRedirectAllowed(resolved.href, netHttpsGranted, current)) {
              return failure(
                '重定向目标被拒绝：仅允许回环地址或已授权的 https 地址',
                'E_NET_FETCH_DENIED',
              )
            }
            {
              let fromHost = ''
              try { fromHost = new URL(current).host } catch { fromHost = '' }
              if (resolved.host !== fromHost && initHeaders) {
                for (const k of Object.keys(initHeaders)) {
                  if (/^(authorization|cookie)$/i.test(k)) delete initHeaders[k]
                }
              }
            }
            current = resolved.href
            res = await fetch(current, fetchInit())
          }
          if (res.status >= 300 && res.status < 400) {
            return failure('重定向次数超过限制', 'E_NET_FETCH_DENIED')
          }
          const lenHeader = res.headers.get('content-length')
          if (lenHeader && Number(lenHeader) > maxBytes) {
            return failure('响应过大：超过 16MiB 限制')
          }
          let buf: ArrayBuffer
          if (res.body) {
            const reader = res.body.getReader()
            const chunks: Uint8Array[] = []
            let total = 0
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              total += value.byteLength
              if (total > maxBytes) {
                try { await reader.cancel() } catch { /* best effort */ }
                return failure('响应过大：超过 16MiB 限制')
              }
              chunks.push(value)
            }
            const merged = new Uint8Array(total)
            let off = 0
            for (const c of chunks) { merged.set(c, off); off += c.byteLength }
            buf = merged.buffer
          } else {
            buf = await res.arrayBuffer()
            if (buf.byteLength > maxBytes) {
              return failure('响应过大：超过 16MiB 限制')
            }
          }
          const headers: Record<string, string> = {}
          res.headers.forEach((value, key) => {
            if (key.toLowerCase() === 'set-cookie') return
            headers[key] = value
          })
          return success({ status: res.status, headers, body: new Uint8Array(buf) })
        } finally {
          clearTimeout(timer)
        }
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
