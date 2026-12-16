import { BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { lookup as dnsLookup } from 'node:dns/promises'
import { z } from 'zod'
import {
  setPluginConfig,
  listEnabledPluginUi,
  listEnabledPluginMetas,
  listEnabledPluginMetasForAnyBot,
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

function normalizeHost(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .replace(/\.$/, '')
}

function parseIPv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return null
  const nums = m.slice(1).map(Number)
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return nums as [number, number, number, number]
}

function isPrivateIPv4(a: number, b: number): boolean {
  if (a === 127 || a === 0 || a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

function isPrivateIPv4Pair(a: number, b: number): boolean {
  return isPrivateIPv4(a, b)
}

function parseIPv6(host: string): number[] | null {
  if (!host.includes(':')) return null
  let h = host
  // Dotted-quad embedded tail → two hextets (handles ::ffff:127.0.0.1 too).
  const lastColon = h.lastIndexOf(':')
  const tail = h.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail)
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    h = h.slice(0, lastColon + 1) + hi + ':' + lo
  }
  const dbl = h.indexOf('::')
  let parts: string[]
  if (dbl !== -1) {
    if (h.indexOf('::', dbl + 2) !== -1) return null
    const left = h.slice(0, dbl) ? h.slice(0, dbl).split(':') : []
    const right = h.slice(dbl + 2) ? h.slice(dbl + 2).split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    parts = [...left, ...Array(missing).fill('0'), ...right]
  } else {
    parts = h.split(':')
    if (parts.length !== 8) return null
  }
  const out: number[] = []
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    out.push(parseInt(part, 16))
  }
  return out
}

/** True for loopback / private / link-local hosts (incl. 0.0.0.0/8, 127/8, 10/8,
 *  172.16/12, 192.168/16, 169.254/16, 100.64/10, ::1, ::, fe80::/10, fc00::/7,
 *  and IPv4-mapped IPv6 in both dotted and hex-compressed forms). */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = normalizeHost(hostname)
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  const v4 = parseIPv4(h)
  if (v4) return isPrivateIPv4Pair(v4[0], v4[1])
  const v6 = parseIPv6(h)
  if (v6) {
    if (v6.every((x) => x === 0)) return true
    // IPv4-mapped ::ffff:0:0/96 (hex or dotted forms already normalized here)
    if (v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff) {
      return isPrivateIPv4Pair(v6[6] >> 8, v6[6] & 0xff)
    }
    // IPv4-compatible ::a.b.c.d (covers ::1 loopback and ::7f00:1)
    if (v6.slice(0, 6).every((x) => x === 0)) {
      const hi = v6[6]
      const lo = v6[7]
      if (hi === 0 && (lo === 0 || lo === 1)) return true
      return isPrivateIPv4Pair(hi >> 8, hi & 0xff)
    }
    if ((v6[0] & 0xfe00) === 0xfc00) return true // ULA fc00::/7
    if ((v6[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
    return false
  }
  return false
}

/** Explicit local loopback permitted by the initial URL gate. */
export function isStrictLoopbackHost(hostname: string): boolean {
  const h = normalizeHost(hostname)
  return h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '::1'
}

/** A redirect target is acceptable only under the same grant as the initial
 *  URL AND never to a private/loopback/link-local host on a non-HTTPS scheme
 *  hop from an HTTPS origin (downgrade), nor to a non-HTTPS scheme at all.
 *  A non-loopback HTTPS origin may not redirect into any private/loopback host. */
export function isNetFetchRedirectAllowed(raw: string, netHttpsGranted: boolean, fromRaw?: string): boolean {
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
  const targetPrivate = isPrivateOrLoopbackHost(u.hostname)
  const targetLoopback = isStrictLoopbackHost(u.hostname)
  if (!targetPrivate && u.protocol !== 'https:') return false
  if (fromRaw) {
    try {
      const from = new URL(fromRaw)
      if (from.protocol === 'https:' && u.protocol !== 'https:') return false
      if (
        from.protocol === 'https:' &&
        !isStrictLoopbackHost(from.hostname) &&
        targetPrivate
      ) {
        return false
      }
    } catch { /* ignore */ }
  }
  // Loopback hops stay allowed only on http/https to strict loopback hosts;
  // public targets require https + grant (same rule as the initial URL).
  if (targetPrivate) return targetLoopback
  return isNetFetchUrlAllowedExtended(raw, netHttpsGranted)
}

// ── DNS resolution validation for public HTTPS targets ──
export type NetFetchLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string }> | ReadonlyArray<string>>

const NET_FETCH_DNS_TIMEOUT_MS = 2500
const defaultNetFetchLookup: NetFetchLookupFn = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true })
let netFetchLookup: NetFetchLookupFn = defaultNetFetchLookup

/** Test seam: override the DNS lookup used by validateNetFetchTarget. */
export function setNetFetchLookupForTest(fn: NetFetchLookupFn | null): void {
  netFetchLookup = fn ?? defaultNetFetchLookup
}

function withDnsTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('DNS lookup timed out')), ms)
    if (typeof t.unref === 'function') t.unref()
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

/**
 * Resolve a public netFetch target and reject if ANY resolved address is
 * private/loopback/link-local (fail closed on lookup error or empty result).
 * Explicit localhost / 127.0.0.1 / ::1 stays allowed without DNS.
 */
export async function validateNetFetchTarget(
  raw: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return { ok: false, message: '地址无效' }
  }
  const host = normalizeHost(u.hostname)
  if (isStrictLoopbackHost(host)) return { ok: true }
  if (isPrivateOrLoopbackHost(host)) {
    return { ok: false, message: '仅允许访问本机回环地址或声明 net.https 插件的公网 https 地址' }
  }
  if (parseIPv4(host) || parseIPv6(host)) return { ok: true }
  let resolved: ReadonlyArray<{ address: string }> | ReadonlyArray<string>
  try {
    resolved = await withDnsTimeout(Promise.resolve(netFetchLookup(host)), NET_FETCH_DNS_TIMEOUT_MS)
  } catch {
    return { ok: false, message: '域名解析失败或超时' }
  }
  if (!resolved || resolved.length === 0) {
    return { ok: false, message: '域名解析无结果' }
  }
  for (const entry of resolved) {
    const address = typeof entry === 'string' ? entry : entry?.address
    if (!address || isPrivateOrLoopbackHost(address)) {
      return { ok: false, message: '域名解析到内网或回环地址，已拒绝' }
    }
  }
  return { ok: true }
}

/** Host-wide net.https permission: check packs enabled for ANY bot, not only default. */
export function netHttpsGrantedFor(dataRoot: string): boolean {
  return listEnabledPluginMetasForAnyBot(dataRoot).some((p) => {
    const manifest = readPluginManifestFile(join(pluginsRoot(dataRoot), p.slug))
    return manifest?.permissions?.includes('net.https') ?? false
  })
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
        // Union over ALL bots so a pack enabled only on a non-default bot still grants.
        const netHttpsGranted = netHttpsGrantedFor(dataRoot)
        if (!isNetFetchUrlAllowedExtended(parsed.data.url, netHttpsGranted)) {
          return failure('仅允许访问本机回环地址或声明 net.https 插件的 https 地址', 'E_NET_FETCH_DENIED')
        }
        {
          let u0: URL | null = null
          try { u0 = new URL(parsed.data.url) } catch { u0 = null }
          if (u0 && isPrivateOrLoopbackHost(u0.hostname) && !isStrictLoopbackHost(u0.hostname)) {
            return failure('仅允许访问本机回环地址或声明 net.https 插件的 https 地址', 'E_NET_FETCH_DENIED')
          }
        }
        const dnsCheck = await validateNetFetchTarget(parsed.data.url)
        if (!dnsCheck.ok) return failure(dnsCheck.message, 'E_NET_FETCH_DENIED')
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
            const hopDns = await validateNetFetchTarget(resolved.href)
            if (!hopDns.ok) {
              return failure(hopDns.message, 'E_NET_FETCH_DENIED')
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
