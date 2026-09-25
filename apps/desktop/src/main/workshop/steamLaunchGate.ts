/**
 * Steam launch gate — startup policy for packaged builds (product decision
 * 2026-09-24).
 *
 * Rules:
 *  - Packaged build launched directly (exe / .app) with Steam installed →
 *    start Steam, wait for sign-in, verify the account can run Fatiao, then
 *    hand off to `steam://rungameid/<appid>` so the real app runs inside a
 *    Steam launch context (overlay / cloud / playtime).
 *  - Steam not installed, unreachable, not signed in, or without a Fatiao
 *    licence → append a line to <dataRoot>/logs/steam-launch.log and show a
 *    native dialog explaining why, then exit.
 *  - Dev builds (!app.isPackaged) and FATIAO_SKIP_STEAM_RELAUNCH=1 skip the
 *    whole gate (the existing test-only escape hatch).
 *
 * Everything decision-shaped is pure + exported (app-id parsing, install
 * candidates, licence/preferred-appid logic, failure classification, message
 * and log formatting) and the orchestration takes injected probe/start/relaunch
 * functions, so steamLaunchGate.selfcheck.mjs can drive every branch with plain
 * node and no Steam. electron / steamworks / helper imports are dynamic for the
 * same reason.
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { shouldSkipSteamRelaunch } from './steamClient'

// createRequire from this module so resolution follows the main bundle tree
// (electron stays external); the selfcheck imports this file without electron.
const _require = createRequire(import.meta.url)

/** Official Fatiao app id (the paid SKU). */
export const STEAM_GATE_OFFICIAL_APP_ID = 1416190
/** Steam demo / free app id. Same binaries, different licence. */
export const STEAM_GATE_DEMO_APP_ID = 1416500
/** Any of these licences means "this Steam account can run Fatiao". */
export const STEAM_GATE_APP_IDS: readonly number[] = [STEAM_GATE_OFFICIAL_APP_ID, STEAM_GATE_DEMO_APP_ID]

export const STEAM_GATE_POLL_MS = 2000
/** Budget while a known Steam install is starting up / waiting for sign-in. */
export const STEAM_GATE_TIMEOUT_MS = 60_000
/** Budget when no Steam install was found (protocol-handler long shot only). */
export const STEAM_GATE_QUICK_TIMEOUT_MS = 12_000
/** Probe budget when Steam itself launched us (retries for a transient pipe). */
export const STEAM_GATE_LAUNCHED_MS = 20_000
/** Per-RPC budget for ARM64 helper probes (default 30s is far too long here). */
export const STEAM_GATE_HELPER_TIMEOUT_MS = 8_000

export type SteamGateResult = 'continue' | 'relaunching' | 'failed'

export type SteamGateFailureReason =
  | 'no-steam-install'
  | 'not-logged-in'
  | 'steam-unreachable'
  | 'not-owned'
  | 'error'

export interface SteamGateProbe {
  available: boolean
  steamId64?: string | null
  ownedAppIds?: readonly number[]
  initError?: string | null
}

export interface SteamGateDeps {
  isPackaged: boolean
  env: NodeJS.ProcessEnv | undefined
  platform: NodeJS.Platform
  home: string
  /** Resolve a probe attempt (init + sign-in + owned app ids). Never throws. */
  probe: () => Promise<SteamGateProbe>
  /** Best-effort Steam start; true when an install candidate was found. */
  startSteam: () => boolean
  /** Hand off to Steam so it launches the app (steam://rungameid). */
  relaunchViaSteam: (appId: number) => boolean
  sleep: (ms: number) => Promise<void>
  now: () => number
  exists: (path: string) => boolean
  showErrorBox: (title: string, body: string) => void
  logLine: (line: string) => void
  pollMs?: number
  timeoutMs?: number
  quickTimeoutMs?: number
  /** Probe deadline when Steam launched us. */
  launchedTimeoutMs?: number
  /** Probe attempts when Steam itself launched us (transient pipe races). */
  attemptsForSteamLaunched?: number
}

// ── Pure helpers ───────────────────────────────────────────────────────────

/** `SteamAppId` / `SteamGameId` env → positive integer, else null. */
export function parseSteamAppIdEnv(env: NodeJS.ProcessEnv | undefined): number | null {
  for (const key of ['SteamAppId', 'SteamGameId']) {
    const raw = env?.[key]
    if (raw === undefined || raw === null || String(raw).trim() === '') continue
    const n = Number(String(raw).trim())
    if (Number.isInteger(n) && n > 0) return n
  }
  return null
}

/** Candidate Steam install paths (existence check only; protocol fallback exists too). */
export function steamInstallCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
  home: string,
): string[] {
  if (platform === 'win32') {
    const out: string[] = []
    const pf86 = env?.['ProgramFiles(x86)']
    const pf = env?.['ProgramFiles']
    const local = env?.['LOCALAPPDATA']
    if (pf86) out.push(join(pf86, 'Steam', 'steam.exe'))
    if (pf) out.push(join(pf, 'Steam', 'steam.exe'))
    if (local) out.push(join(local, 'Steam', 'steam.exe'))
    return out
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Steam.app',
      join(home, 'Applications', 'Steam.app'),
      join(home, 'Library', 'Application Support', 'Steam', 'steamapps'),
    ]
  }
  return []
}

/** True when the account holds any Fatiao-family licence. */
export function ownsFatiao(ownedAppIds: readonly number[] | undefined | null): boolean {
  if (!Array.isArray(ownedAppIds)) return false
  return ownedAppIds.some((id) => STEAM_GATE_APP_IDS.includes(id))
}

/** Prefer the paid SKU; the demo id keeps demo-only accounts runnable. */
export function preferredLaunchAppId(ownedAppIds: readonly number[] | undefined | null): number {
  if (Array.isArray(ownedAppIds) && ownedAppIds.includes(STEAM_GATE_OFFICIAL_APP_ID)) {
    return STEAM_GATE_OFFICIAL_APP_ID
  }
  return STEAM_GATE_DEMO_APP_ID
}

/**
 * App ids the gate may init with, in order: the id Steam launched us with (when
 * it is a Fatiao-family id), then the official SKU, then the demo.
 *
 * SteamAPI_Init(appId) requires OWNERSHIP of that app id (verified against a live
 * client: unowned paid ids throw "ConnectToGlobalUser failed"), so a demo-only
 * account must be probed with 1416500 - initializing 1416190 alone would wedge
 * every probe and fail the gate as not-logged-in.
 */
export function steamGateAppIdOrder(envAppId: number | null): number[] {
  const out: number[] = []
  if (envAppId !== null && STEAM_GATE_APP_IDS.includes(envAppId)) out.push(envAppId)
  for (const id of STEAM_GATE_APP_IDS) {
    if (!out.includes(id)) out.push(id)
  }
  return out
}

export interface SteamGateMessage {
  title: string
  body: string
}

/** Bilingual (zh primary) dialog copy — the i18n runtime does not exist yet. */
export function steamGateMessage(reason: SteamGateFailureReason): SteamGateMessage {
  const title = '无法启动 Fatiao'
  switch (reason) {
    case 'no-steam-install':
      return {
        title,
        body:
          '未检测到 Steam。请先安装并登录 Steam，再重新启动 Fatiao。\n\n' +
          'Steam was not found on this computer. Install and sign in to Steam, then start Fatiao again.',
      }
    case 'not-logged-in':
      return {
        title,
        body:
          '无法连接 Steam：账号未登录或登录状态已失效。请在 Steam 中登录后重试。\n\n' +
          'Could not connect to Steam: the account is not signed in. Sign in to Steam and try again.',
      }
    case 'steam-unreachable':
      return {
        title,
        body:
          '无法连接 Steam（可能未登录或 Steam 启动失败）。请在 Steam 中登录后重试。\n\n' +
          'Could not reach Steam (not signed in, or Steam failed to start). Sign in to Steam and try again.',
      }
    case 'not-owned':
      return {
        title,
        body:
          '当前 Steam 账号未拥有 Fatiao。请使用已拥有 Fatiao 的账号登录 Steam。\n\n' +
          'The current Steam account does not own Fatiao. Sign in with an account that owns it.',
      }
    default:
      return {
        title,
        body:
          '启动检查失败，请稍后重试。详情见日志 logs/steam-launch.log。\n\n' +
          'Startup check failed. See logs/steam-launch.log for details.',
      }
  }
}

export interface SteamGateLogInput {
  ts: string
  outcome: 'skip' | 'continue' | 'relaunching' | 'failed'
  reason?: SteamGateFailureReason | null
  envAppId?: number | null
  platform?: string
  installed?: boolean
  initError?: string | null
  steamId64?: string | null
  ownedAppIds?: readonly number[]
  detail?: string
}

function q(v: string | null | undefined): string {
  return v == null ? 'null' : JSON.stringify(v)
}

/** Single-line, greppable log record. */
export function formatGateLogLine(input: SteamGateLogInput): string {
  const parts = [`[${input.ts}]`, 'steam-launch-gate', `outcome=${input.outcome}`]
  if (input.reason) parts.push(`reason=${input.reason}`)
  if (input.envAppId !== undefined) parts.push(`envAppId=${input.envAppId ?? 'null'}`)
  if (input.platform) parts.push(`platform=${input.platform}`)
  if (input.installed !== undefined) parts.push(`installed=${input.installed}`)
  if (input.initError !== undefined) parts.push(`initError=${q(input.initError)}`)
  if (input.steamId64 !== undefined) parts.push(`steamId64=${q(input.steamId64)}`)
  if (input.ownedAppIds !== undefined) parts.push(`owned=[${input.ownedAppIds.join(',')}]`)
  if (input.detail) parts.push(`detail=${q(input.detail)}`)
  return parts.join(' ')
}

// ── Orchestration ──────────────────────────────────────────────────────────

async function probeSafe(deps: SteamGateDeps): Promise<SteamGateProbe> {
  try {
    const probe = await deps.probe()
    if (probe && typeof probe === 'object') return probe
    return { available: false, initError: 'probe returned no result' }
  } catch (err) {
    return { available: false, initError: err instanceof Error ? err.message : String(err) }
  }
}

function gateFail(
  deps: SteamGateDeps,
  reason: SteamGateFailureReason,
  ctx: { envAppId: number | null; installed: boolean; probe: SteamGateProbe; detail?: string },
): SteamGateResult {
  const msg = steamGateMessage(reason)
  deps.logLine(
    formatGateLogLine({
      ts: new Date(deps.now()).toISOString(),
      outcome: 'failed',
      reason,
      envAppId: ctx.envAppId,
      platform: deps.platform,
      installed: ctx.installed,
      initError: ctx.probe.initError ?? null,
      steamId64: ctx.probe.steamId64 ?? null,
      // Only report owned ids when the probe actually connected; a failed probe
      // logging owned=[] reads like "owns nothing" in the log.
      ...(ctx.probe.available ? { ownedAppIds: ctx.probe.ownedAppIds ?? [] } : {}),
      detail: ctx.detail,
    }),
  )
  try {
    deps.showErrorBox(msg.title, msg.body)
  } catch {
    /* dialog failure must not block the exit */
  }
  return 'failed'
}

/**
 * Run the gate. Returns:
 *  - 'continue'   → caller may take the single-instance lock and boot
 *  - 'relaunching'→ Steam was asked to launch the app; caller must quit
 *  - 'failed'     → log + dialog already emitted; caller must quit
 */
export async function runSteamLaunchGate(deps: SteamGateDeps): Promise<SteamGateResult> {
  if (!deps.isPackaged) return 'continue'
  // Steam is the shipping channel on Windows/macOS only. Other packaged
  // targets (electron-builder linux targets exist) must not be bricked by a
  // probe that can never succeed.
  if (deps.platform !== 'win32' && deps.platform !== 'darwin') {
    deps.logLine(
      formatGateLogLine({
        ts: new Date(deps.now()).toISOString(),
        outcome: 'skip',
        platform: deps.platform,
        detail: 'unsupported platform',
      }),
    )
    return 'continue'
  }
  if (shouldSkipSteamRelaunch(deps.env, deps.isPackaged)) {
    deps.logLine(
      formatGateLogLine({
        ts: new Date(deps.now()).toISOString(),
        outcome: 'skip',
        envAppId: parseSteamAppIdEnv(deps.env),
        platform: deps.platform,
        detail: 'FATIAO_SKIP_STEAM_RELAUNCH=1',
      }),
    )
    return 'continue'
  }

  const pollMs = deps.pollMs ?? STEAM_GATE_POLL_MS
  const envAppId = parseSteamAppIdEnv(deps.env)
  const installed = steamInstallCandidates(deps.platform, deps.env, deps.home).some((p) => deps.exists(p))

  // ── Steam launched us: probe only, no starting Steam ──
  if (envAppId !== null) {
    let probe = await probeSafe(deps)
    const attempts = Math.max(1, deps.attemptsForSteamLaunched ?? 3)
    const deadline = deps.now() + (deps.launchedTimeoutMs ?? STEAM_GATE_LAUNCHED_MS)
    for (let i = 1; i < attempts && !probe.available && deps.now() < deadline; i++) {
      await deps.sleep(pollMs)
      probe = await probeSafe(deps)
    }
    if (!probe.available) return gateFail(deps, 'not-logged-in', { envAppId, installed, probe })
    if (!ownsFatiao(probe.ownedAppIds)) return gateFail(deps, 'not-owned', { envAppId, installed, probe })
    deps.logLine(
      formatGateLogLine({
        ts: new Date(deps.now()).toISOString(),
        outcome: 'continue',
        envAppId,
        platform: deps.platform,
        installed,
        steamId64: probe.steamId64 ?? null,
        ownedAppIds: probe.ownedAppIds ?? [],
      }),
    )
    return 'continue'
  }

  // ── Direct launch: start Steam if needed, then verify ──
  let probe = await probeSafe(deps)
  if (!probe.available) {
    deps.startSteam()
    const budget = installed ? (deps.timeoutMs ?? STEAM_GATE_TIMEOUT_MS) : (deps.quickTimeoutMs ?? STEAM_GATE_QUICK_TIMEOUT_MS)
    const deadline = deps.now() + budget
    while (!probe.available && deps.now() < deadline) {
      await deps.sleep(pollMs)
      probe = await probeSafe(deps)
    }
  }
  if (!probe.available) {
    return gateFail(deps, installed ? 'steam-unreachable' : 'no-steam-install', {
      envAppId,
      installed,
      probe,
    })
  }
  if (!ownsFatiao(probe.ownedAppIds)) return gateFail(deps, 'not-owned', { envAppId, installed, probe })

  const launchAppId = preferredLaunchAppId(probe.ownedAppIds)
  if (!deps.relaunchViaSteam(launchAppId)) {
    return gateFail(deps, 'error', { envAppId, installed, probe, detail: 'steam:// handoff failed' })
  }
  deps.logLine(
    formatGateLogLine({
      ts: new Date(deps.now()).toISOString(),
      outcome: 'relaunching',
      envAppId,
      platform: deps.platform,
      installed,
      steamId64: probe.steamId64 ?? null,
      ownedAppIds: probe.ownedAppIds ?? [],
      detail: `steam://rungameid/${launchAppId}`,
    }),
  )
  return 'relaunching'
}

// ── Electron / OS wiring ───────────────────────────────────────────────────

function spawnDetached(command: string, args: string[]): boolean {
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {
      /* best-effort: a missing launcher is reported by the probe timeout */
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

/** Start Steam (exe candidate first, protocol handler as fallback). */
export function startSteamNative(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
  home: string,
): boolean {
  const candidates = steamInstallCandidates(platform, env, home)
  const exe = candidates.find((p) => p.endsWith('steam.exe') && existsSync(p))
  if (platform === 'win32') {
    if (exe) {
      spawnDetached(exe, [])
      return true
    }
    spawnDetached('cmd.exe', ['/d', '/s', '/c', 'start', '', 'steam://open/main'])
    return false
  }
  if (platform === 'darwin') {
    const app = candidates.find((p) => p.endsWith('Steam.app') && existsSync(p))
    if (app) {
      spawnDetached('/usr/bin/open', ['-a', app])
      return true
    }
    spawnDetached('/usr/bin/open', ['steam://open/main'])
    return false
  }
  return false
}

/** Ask Steam to launch Fatiao (same effect as SteamAPI_RestartAppIfNecessary). */
export function relaunchSteamNative(platform: NodeJS.Platform, appId: number): boolean {
  const uri = `steam://rungameid/${appId}`
  if (platform === 'win32') return spawnDetached('cmd.exe', ['/d', '/s', '/c', 'start', '', uri])
  if (platform === 'darwin') return spawnDetached('/usr/bin/open', [uri])
  return false
}

/** Probe the live Steam client (in-process, or the x64 helper on ARM64 Windows). */
export async function probeSteamForGate(): Promise<SteamGateProbe> {
  try {
    const { getSteamClient, getSteamInitError, isHelperMode, retrySteamInitIfFailed } = await import(
      './steamClient'
    )
    const appIdOrder = steamGateAppIdOrder(parseSteamAppIdEnv(process.env))
    if (isHelperMode()) {
      try {
        const { steamHelperHost } = await import('./steamHelper/helperHost')
        // SteamAPI_Init requires ownership of the app id; try the launch id
        // first, then official/demo so demo-only accounts can still connect.
        let initOk = false
        let initError: string | null = null
        for (const appId of appIdOrder) {
          const init = await steamHelperHost.call<{ ok?: boolean }>(
            'init',
            { appId },
            STEAM_GATE_HELPER_TIMEOUT_MS,
          )
          if (init && init.ok !== false) {
            initOk = true
            break
          }
          const err = await steamHelperHost
            .call<{ initError?: string | null }>('getInitError', {}, STEAM_GATE_HELPER_TIMEOUT_MS)
            .catch(() => null)
          initError = err?.initError ?? initError
        }
        if (!initOk) return { available: false, initError: initError ?? 'Steam helper init failed' }
        let steamId64: string | null = null
        try {
          const lp = await steamHelperHost.call<{ steamId64?: bigint | string } | null>(
            'getSteamId',
            {},
            STEAM_GATE_HELPER_TIMEOUT_MS,
          )
          steamId64 = lp?.steamId64 != null ? String(lp.steamId64) : null
        } catch {
          steamId64 = null
        }
        const owned: number[] = []
        for (const id of STEAM_GATE_APP_IDS) {
          try {
            if (
              await steamHelperHost.call<boolean>(
                'isSubscribedApp',
                { appId: id },
                STEAM_GATE_HELPER_TIMEOUT_MS,
              )
            ) {
              owned.push(id)
            }
          } catch {
            /* treat an unreadable licence flag as not owned */
          }
        }
        return { available: true, steamId64, ownedAppIds: owned }
      } catch (err) {
        return { available: false, initError: err instanceof Error ? err.message : String(err) }
      }
    }
    type GateProbeClient = {
      localplayer?: { getSteamId?: () => { steamId64?: bigint } | null | undefined }
      apps?: { isSubscribedApp?: (appId: number) => boolean }
    }
    let client: GateProbeClient | null = null
    for (const appId of appIdOrder) {
      retrySteamInitIfFailed()
      client = getSteamClient(appId) as GateProbeClient | null
      if (client) break
    }
    if (!client) return { available: false, initError: getSteamInitError() }
    let steamId64: string | null = null
    try {
      const lp = client.localplayer?.getSteamId?.()
      steamId64 = lp?.steamId64 != null ? String(lp.steamId64) : null
    } catch {
      steamId64 = null
    }
    const owned: number[] = []
    for (const id of STEAM_GATE_APP_IDS) {
      try {
        if (client.apps?.isSubscribedApp?.(id)) owned.push(id)
      } catch {
        /* not owned */
      }
    }
    return { available: true, steamId64, ownedAppIds: owned }
  } catch (err) {
    return { available: false, initError: err instanceof Error ? err.message : String(err) }
  }
}

export function appendSteamGateLog(dataRoot: string, line: string): void {
  try {
    const dir = join(dataRoot, 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'steam-launch.log'), line + '\n', 'utf-8')
  } catch {
    /* never block startup on logging */
  }
}

/**
 * App-startup entry: wire the real Electron dialog + OS launchers into the
 * pure orchestrator. Called BEFORE requestSingleInstanceLock: a successful
 * handoff quits this process, and the Steam-launched process must be able to
 * take the lock.
 */
export async function runSteamLaunchGateForAppStartup(opts: { dataRoot: string }): Promise<SteamGateResult> {
  const { app, dialog } = _require('electron') as {
    app: { isPackaged: boolean }
    dialog: { showErrorBox: (title: string, body: string) => void }
  }
  return runSteamLaunchGate({
    isPackaged: app.isPackaged,
    env: process.env,
    platform: process.platform,
    home: homedir(),
    probe: probeSteamForGate,
    startSteam: () => startSteamNative(process.platform, process.env, homedir()),
    relaunchViaSteam: (appId) => relaunchSteamNative(process.platform, appId),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    exists: existsSync,
    showErrorBox: (title, body) => dialog.showErrorBox(title, body),
    logLine: (line) => {
      appendSteamGateLog(opts.dataRoot, line)
      console.error(line)
    },
  })
}
