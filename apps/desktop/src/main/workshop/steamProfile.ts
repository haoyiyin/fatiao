/**
 * Steam profile + paid entitlement for the sidebar account badge.
 *
 * steamworks.js 0.4.0 exposes neither ISteamFriends nor the ISteamUtils image
 * helpers (no avatar) and no BIsSubscribedFromFamilySharing, so the few extra
 * calls go through koffi — already a dependency — straight at the SDK's flat C
 * API. We dlopen the SAME library file steamworks.js loaded: dlopen/`dyld`
 * dedupes by absolute path, so both callers share one module and one
 * SteamAPI_Init state (never initialise Steam twice).
 *
 * Entitlement (product decision 2026-09-21): the account must HOLD app 1416190,
 * must not be borrowing it (Steam Families) and must not be on a Free Weekend.
 * A Steam Recurring Subscription grants an ordinary licence while active, so it
 * passes the same probe — the client API cannot tell a subscription from a
 * purchase, subscription state is the backend's SoR.
 *
 * Local-only check: it gates UI, not secrets. A patched client can bypass it.
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  getSteamClient,
  isHelperMode,
  logSteamDiagnostic,
  retrySteamInitIfFailed,
  STEAM_APP_ID,
} from './steamClient'

// Resolution follows the main bundle tree (koffi + steamworks.js stay
// external — native .node/.dylib loaded from the app dir).
const _require = createRequire(import.meta.url)

/** Apps whose licence counts as "paid". Subscription SKUs land here too. */
export const STEAM_ENTITLED_APP_IDS: readonly number[] = [STEAM_APP_ID]

/**
 * Service identity for Steam Web API session tickets.
 * MUST match the `identity` the backend passes to ISteamUserAuth/AuthenticateUserTicket,
 * otherwise Valve refuses the ticket ("only tickets created with that parameter will
 * successfully authenticate"). Changing it invalidates every ticket already issued.
 */
export const STEAM_WEB_API_IDENTITY = 'fatiao'

/**
 * Native timeout passed to `steamworks.js`'s `getAuthTicketForWebApi`.
 * The binding defaults to 10s and aborts the Rust process on a late response
 * (`tx.send(...).unwrap()` at `src/api/auth.rs:144`), so cold-boot/CM latency
 * needs a generous timeout rather than the default.
 */
export const STEAM_AUTH_TICKET_TIMEOUT_SECONDS = 60

/**
 * Per-client tail queue for `getAuthTicketForWebApi`.
 * steamworks.js stores one native callback slot per callback type, so two
 * concurrent calls overwrite each other and the first caller fails with
 * `channel closed` (or drops its receiver into the aborting panic above).
 */
const authTicketQueues = new WeakMap<object, Promise<unknown>>()

export type SteamEntitlementReason =
  | 'ok'
  | 'no-steam'
  | 'not-owned'
  | 'family-shared'
  | 'free-weekend'
  | 'error'

export interface SteamEntitlementInput {
  /** BIsSubscribedApp(1416190) — owns it, borrowed licences count as owned too. */
  subscribed: boolean
  fromFreeWeekend: boolean
  /** GetAppOwner(): the original licence owner (≠ self when borrowed). */
  ownerSteamId64: string | null
  selfSteamId64: string | null
}

export interface SteamEntitlement {
  entitled: boolean
  reason: SteamEntitlementReason
}

/**
 * Pure entitlement verdict. Order matters: no licence at all is 'not-owned'
 * (the free/demo build lands here), then the two temporary-access cases.
 */
export function computeSteamEntitlement(input: SteamEntitlementInput): SteamEntitlement {
  if (!input.selfSteamId64 || !input.subscribed) return { entitled: false, reason: 'not-owned' }
  if (input.fromFreeWeekend) return { entitled: false, reason: 'free-weekend' }
  if (input.ownerSteamId64 && input.ownerSteamId64 !== input.selfSteamId64) {
    return { entitled: false, reason: 'family-shared' }
  }
  return { entitled: true, reason: 'ok' }
}

export interface SteamProfile {
  entitled: boolean
  reason: SteamEntitlementReason
  steamId64?: string
  accountId?: number
  name?: string
  /** `data:image/bmp;base64,…` — 64x64 Steam avatar, absent when unreadable. */
  avatarDataUrl?: string
}

const NO_STEAM: SteamProfile = { entitled: false, reason: 'no-steam' }

/** Structural view of the steamworks.js client bits this module reads. */
export interface SteamProfileClient {
  apps: {
    isSubscribedApp?: (appId: number) => boolean
    isSubscribedFromFreeWeekend?: () => boolean
    appOwner?: () => { steamId64?: bigint } | null | undefined
  }
  localplayer: { getSteamId: () => { steamId64?: bigint; accountId?: number } }
  auth?: {
    getAuthTicketForWebApi?: (
      identity: string,
      timeoutSeconds?: number,
    ) => Promise<{ getBytes: () => Buffer | Uint8Array } | null | undefined>
  }
}

/** Result envelope for the backend handshake: there is no local entitlement gate. */
export interface SteamTicketResult {
  ok: boolean
  /** Hex-encoded ticket bytes — the `ticket` query param of AuthenticateUserTicket. */
  ticketHex?: string
  reason?: SteamEntitlementReason | 'no-ticket'
}

/** Valve wants the binary ticket as a hex string; keep the conversion in one place. */
export function ticketBytesToHex(bytes: Buffer | Uint8Array): string {
  return Buffer.from(bytes).toString('hex')
}

/**
 * 32-bit BGRA BMP with a top-down row order (negative height). Browsers decode
 * BMP natively, so no encoder dependency: 64x64 = 16KB, once per app start.
 */
export function rgbaToBmp(rgba: Buffer, width: number, height: number): Buffer {
  const rowSize = width * 4
  const out = Buffer.alloc(54 + rowSize * height)
  out.write('BM', 0, 'ascii')
  out.writeUInt32LE(out.length, 2)
  out.writeUInt32LE(54, 10)
  out.writeUInt32LE(40, 14)
  out.writeInt32LE(width, 18)
  out.writeInt32LE(-height, 22)
  out.writeUInt16LE(1, 26)
  out.writeUInt16LE(32, 28)
  out.writeUInt32LE(rowSize * height, 34)
  for (let i = 0; i < width * height; i++) {
    out[54 + i * 4] = rgba[i * 4 + 2]
    out[54 + i * 4 + 1] = rgba[i * 4 + 1]
    out[54 + i * 4 + 2] = rgba[i * 4]
    out[54 + i * 4 + 3] = rgba[i * 4 + 3]
  }
  return out
}

/**
 * Steamworks.js package dir. asar-aware in the Electron main process, a real
 * path in the plain-node x64 helper (whose unpacked tree carries the package
 * files too). `process.resourcesPath` is the packaged fallback.
 */
function resolveSteamPackageDir(): string | null {
  for (const specifier of ['steamworks.js/package.json', 'steamworks.js']) {
    try {
      return dirname(_require.resolve(specifier))
    } catch {
      // try the next specifier
    }
  }
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resources) {
    const fallback = join(resources, 'app.asar.unpacked', 'node_modules', 'steamworks.js')
    if (existsSync(fallback)) return fallback
  }
  return null
}

/**
 * Candidate paths for the Steamworks redistributable, best first.
 *
 * Order matters in packaged builds: Electron's fs shim makes a path INSIDE
 * app.asar look like a real file, but koffi passes the string to the OS loader,
 * which cannot read through the archive. The unpacked copy therefore wins, and
 * an in-archive path is never offered at all.
 */
export function steamSdkLibCandidates(
  packageDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const rel =
    platform === 'win32'
      ? ['dist', 'win64', 'steam_api64.dll']
      : platform === 'darwin'
        ? ['dist', 'osx', 'libsteam_api.dylib']
        : ['dist', 'linux64', 'libsteam_api.so']
  const out: string[] = []
  for (const root of [packageDir.replace('app.asar', 'app.asar.unpacked'), packageDir]) {
    const p = join(root, ...rel)
    if (p.includes('.asar') && !p.includes('.asar.unpacked')) continue
    if (!out.includes(p)) out.push(p)
  }
  return out
}

/** The redistributable steamworks.js loads; the flat C API lives in the same file. */
export function resolveSteamSdkLibPath(
  platform: NodeJS.Platform = process.platform,
  packageDir: string | null = resolveSteamPackageDir(),
  existsAt: (path: string) => boolean = existsSync,
): string | null {
  if (!packageDir) return null
  for (const p of steamSdkLibCandidates(packageDir, platform)) {
    if (existsAt(p)) return p
  }
  return null
}

interface FlatApi {
  friends: unknown
  utils: unknown
  personaName: (self: unknown, steamId: bigint) => string | null
  mediumAvatar: (self: unknown, steamId: bigint) => number
  imageSize: (self: unknown, handle: number, w: number[], h: number[]) => number
  imageRgba: (self: unknown, handle: number, buf: Buffer, len: number) => number
}

let flatApi: FlatApi | null | undefined

/** Bind the flat API once per process; null = Steam SDK unavailable. */
function getFlatApi(): FlatApi | null {
  if (flatApi !== undefined) return flatApi
  flatApi = null
  try {
    const libPath = resolveSteamSdkLibPath()
    if (!libPath) {
      console.warn('[steam] SDK redistributable not found — avatar/nickname unavailable')
      logSteamDiagnostic(`sdk lib missing (packageDir=${resolveSteamPackageDir()})`)
      return flatApi
    }
    const koffi = _require('koffi') as { load: (path: string) => { func: (sig: string) => any } }
    const lib = koffi.load(libPath)
    const friends = (lib.func('void *SteamAPI_SteamFriends_v017()') as () => unknown)()
    const utils = (lib.func('void *SteamAPI_SteamUtils_v010()') as () => unknown)()
    if (!friends || !utils) return flatApi
    flatApi = {
      friends,
      utils,
      personaName: lib.func('const char *SteamAPI_ISteamFriends_GetFriendPersonaName(void *self, uint64 steamId)'),
      mediumAvatar: lib.func('int SteamAPI_ISteamFriends_GetMediumFriendAvatar(void *self, uint64 steamId)'),
      imageSize: lib.func(
        'uint8 SteamAPI_ISteamUtils_GetImageSize(void *self, int handle, _Out_ uint32 *w, _Out_ uint32 *h)',
      ),
      imageRgba: lib.func(
        'uint8 SteamAPI_ISteamUtils_GetImageRGBA(void *self, int handle, _Out_ uint8 *buf, int bytes)',
      ),
    }
  } catch (err) {
    console.warn('[steam] flat API unavailable:', err instanceof Error ? err.message : String(err))
    logSteamDiagnostic(`flat API load failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  return flatApi
}

/** Persona name + medium (64x64) avatar for the local account. */
export function readSteamAvatarFlat(
  steamId64: bigint,
): { name: string; avatarDataUrl: string | null } | null {
  const api = getFlatApi()
  if (!api) return null
  try {
    const name = api.personaName(api.friends, steamId64) ?? ''
    const handle = api.mediumAvatar(api.friends, steamId64)
    if (handle <= 0) return { name, avatarDataUrl: null }
    const w = [0]
    const h = [0]
    if (!api.imageSize(api.utils, handle, w, h)) return { name, avatarDataUrl: null }
    if (!w[0] || !h[0] || w[0] > 512 || h[0] > 512) return { name, avatarDataUrl: null }
    const buf = Buffer.alloc(w[0] * h[0] * 4)
    if (!api.imageRgba(api.utils, handle, buf, buf.length)) return { name, avatarDataUrl: null }
    return { name, avatarDataUrl: `data:image/bmp;base64,${rgbaToBmp(buf, w[0], h[0]).toString('base64')}` }
  } catch (err) {
    console.warn('[steam] avatar read failed:', err instanceof Error ? err.message : String(err))
    logSteamDiagnostic(`avatar read failed: ${err instanceof Error ? err.message : String(err)}`)
    return { name: '', avatarDataUrl: null }
  }
}

/** Entitlement + profile from a live steamworks.js client (main or x64 helper). */
export function buildSteamProfile(client: SteamProfileClient): SteamProfile {
  try {
    const lp = client.localplayer.getSteamId()
    const selfSteamId64 = lp?.steamId64 != null ? String(lp.steamId64) : null
    const subscribed = STEAM_ENTITLED_APP_IDS.some((id) =>
      Boolean(client.apps.isSubscribedApp?.(id)),
    )
    let ownerSteamId64: string | null = null
    try {
      const owner = client.apps.appOwner?.()
      ownerSteamId64 = owner?.steamId64 != null ? String(owner.steamId64) : null
    } catch {
      ownerSteamId64 = null
    }
    const verdict = computeSteamEntitlement({
      subscribed,
      fromFreeWeekend: Boolean(client.apps.isSubscribedFromFreeWeekend?.()),
      ownerSteamId64,
      selfSteamId64,
    })
    if (!verdict.entitled || lp?.steamId64 == null) return { entitled: false, reason: verdict.reason }
    const info = readSteamAvatarFlat(lp.steamId64)
    return {
      entitled: true,
      reason: 'ok',
      steamId64: selfSteamId64 ?? undefined,
      accountId: lp.accountId,
      name: info?.name || undefined,
      avatarDataUrl: info?.avatarDataUrl ?? undefined,
    }
  } catch (err) {
    console.warn('[steam] profile read failed:', err instanceof Error ? err.message : String(err))
    return { entitled: false, reason: 'error' }
  }
}

let cachedProfile: SteamProfile | null = null

/**
 * Should we touch the SDK at all? Probing can make the Steam client start on
 * Windows, so a plain bundle install must never trigger it: we only read the
 * profile when this process came from Steam (SteamAppId env), when a dev
 * steam_appid.txt sits next to the app, or when Steam is already initialised.
 * Pure for the selfcheck.
 */
export function shouldProbeSteam(input: {
  env: NodeJS.ProcessEnv | undefined
  steamAlreadyAvailable: boolean
  appIdFileExists: boolean
}): boolean {
  if (input.steamAlreadyAvailable) return true
  if (input.appIdFileExists) return true
  return Boolean(input.env?.SteamAppId || input.env?.SteamGameId || input.env?.SteamOverlayGameId)
}

function hasSteamLaunchContext(): boolean {
  let appIdFileExists = false
  try {
    appIdFileExists =
      existsSync(join(process.cwd(), 'steam_appid.txt')) ||
      existsSync(join(dirname(process.execPath), 'steam_appid.txt'))
  } catch {
    appIdFileExists = false
  }
  return shouldProbeSteam({
    env: process.env,
    steamAlreadyAvailable: getSteamClient() !== null,
    appIdFileExists,
  })
}

/**
 * Fresh Steam Web API session ticket for the backend handshake. Deliberately NOT
 * gated on the local entitlement verdict — the backend is the authority, and a
 * free user's ticket simply fails ownership verification there. Never cached
 * (tickets expire) and never cancelled (cancel() would void it before the
 * backend can redeem it).
 */
export async function readSteamAuthTicket(client: SteamProfileClient): Promise<SteamTicketResult> {
  try {
    const auth = client.auth
    const fn = auth?.getAuthTicketForWebApi
    if (typeof fn !== 'function') return { ok: false, reason: 'no-ticket' }
    const previous = authTicketQueues.get(client) ?? Promise.resolve()
    const gate = previous.then(
      () => {},
      () => {},
    )
    const run = gate.then(() =>
      fn.call(auth, STEAM_WEB_API_IDENTITY, STEAM_AUTH_TICKET_TIMEOUT_SECONDS),
    )
    let tail: Promise<unknown>
    const clearTail = () => {
      if (authTicketQueues.get(client) === tail) authTicketQueues.delete(client)
    }
    tail = run.then(clearTail, clearTail)
    authTicketQueues.set(client, tail)
    const ticket = await run
    const bytes = ticket?.getBytes?.()
    if (!bytes || bytes.length === 0) return { ok: false, reason: 'no-ticket' }
    return { ok: true, ticketHex: ticketBytesToHex(bytes) }
  } catch (err) {
    console.warn('[steam] ticket read failed:', err instanceof Error ? err.message : String(err))
    return { ok: false, reason: 'error' }
  }
}

/**
 * Cached per-process profile. Helper mode (ARM64 Windows) routes the same build
 * through the x64 helper, which owns the only steamworks.js instance there.
 */
export async function getSteamProfileAsync(opts?: { force?: boolean }): Promise<SteamProfile> {
  if (cachedProfile) return cachedProfile
  // The probe can run before the Steam client is ready; retry the init instead
  // of pinning a failed attempt for the lifetime of the process. `force`
  // bypasses STEAM_RETRY_COOLDOWN_MS for deliberate retries (e.g. FatiaoAI
  // auto-connect retrying once after Steam finishes signing in).
  retrySteamInitIfFailed(opts?.force ? { force: true } : undefined)
  let profile: SteamProfile
  try {
    if (isHelperMode()) {
      const { steamHelperHost } = await import('./steamHelper/helperHost')
      await steamHelperHost.call('init').catch(() => null)
      profile = (await steamHelperHost.call<SteamProfile>('getProfile')) ?? NO_STEAM
    } else {
      const client = hasSteamLaunchContext() ? getSteamClient() : null
      profile = client ? buildSteamProfile(client as unknown as SteamProfileClient) : NO_STEAM
    }
  } catch {
    profile = NO_STEAM
  }
  // A missing client is transient (Steam not started yet) — never pin it.
  if (profile.reason !== 'no-steam') cachedProfile = profile
  return profile
}

/**
 * Entitlement handshake entry point for the future quota backend (see AGENTS.md
 * "付费额度接入契约"): the renderer hands the ticket to the backend, which
 * resolves the steamID via Valve and checks ownership there.
 *
 * A failed init is retried first, exactly like getSteamProfileAsync(): without
 * this the negative init cache kept every later `steam_ticket` / `steam:authTicket`
 * call stuck on `no-steam` for the lifetime of the process. `force` bypasses
 * STEAM_RETRY_COOLDOWN_MS for callers that already waited past it (or are about
 * to hand Steam a deliberate, user-initiated retry).
 */
export async function getSteamAuthTicketAsync(opts?: { force?: boolean }): Promise<SteamTicketResult> {
  try {
    if (isHelperMode()) {
      const { steamHelperHost } = await import('./steamHelper/helperHost')
      await steamHelperHost.call('init').catch(() => null)
      return (
        (await steamHelperHost.call<SteamTicketResult>('getTicket')) ?? {
          ok: false,
          reason: 'no-steam',
        }
      )
    }
    if (!hasSteamLaunchContext()) return { ok: false, reason: 'no-steam' }
    retrySteamInitIfFailed(opts?.force ? { force: true } : undefined)
    const client = getSteamClient()
    if (!client) return { ok: false, reason: 'no-steam' }
    return await readSteamAuthTicket(client as unknown as SteamProfileClient)
  } catch {
    return { ok: false, reason: 'error' }
  }
}
