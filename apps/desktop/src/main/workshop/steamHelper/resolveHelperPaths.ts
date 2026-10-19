/**
 * Resolve the x64 Steam helper runtime paths for the arm64 main process.
 *
 * The Windows-arm64 main cannot load steamworks.js (win32-x64 native only),
 * so it spawns a separate x64 Electron child running steamHelper.js under
 * ELECTRON_RUN_AS_NODE=1. This module computes where that child + the x64
 * electron.exe live in both dev (STEAM_HELPER_ELECTRON env, set on arm64 dev
 * by dev.mjs) and packaged (extraResources under resources/steam-helper-x64)
 * layouts, plus existence checks for the native bits the child needs.
 *
 * Pure + sync so it is unit-testable; pass resourcesPath/execPath/env to
 * override the live process values.
 */
import { join, dirname } from 'path'
import { existsSync } from 'fs'

/** extraResources subdir housing the x64 electron dist (layout decided in Step 7). */
export const STEAM_HELPER_RESOURCE_DIR = 'steam-helper-x64'

export type SteamHelperMode = 'dev' | 'packaged' | 'x64host' | 'unsupported'

export interface SteamHelperPaths {
  mode: SteamHelperMode
  helperScript: string | null
  electronExe: string | null
  dllOk: boolean
  appidOk: boolean
  reason?: string
}

export interface ResolveHelperOpts {
  resourcesPath?: string
  execPath?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
}

const HELPER_SCRIPT_NAME = 'steamHelper.js'

/**
 * Find the helper entry script. Mirrors resolveWorkerScriptPath: packaged
 * looks under app.asar.unpacked (never app.asar); dev checks __dirname which
 * may be out/main or a nested chunk dir depending on the bundler layout.
 */
function resolveHelperScript(resourcesPath: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = []
  if (resourcesPath) {
    candidates.push(
      join(resourcesPath, 'app.asar.unpacked', 'out', 'main', HELPER_SCRIPT_NAME),
      join(resourcesPath, 'app.asar.unpacked', HELPER_SCRIPT_NAME)
    )
  }
  candidates.push(
    join(__dirname, HELPER_SCRIPT_NAME),
    join(__dirname, '..', HELPER_SCRIPT_NAME),
    join(__dirname, '..', '..', HELPER_SCRIPT_NAME)
  )
  for (const p of candidates) {
    // Never resolve a path that lives inside app.asar (read-only, no child can run there).
    if (p.includes('.asar') && !p.includes('app.asar.unpacked')) continue
    if (existsSync(p)) return p
  }
  return null
}

export function resolveSteamHelperPaths(opts: ResolveHelperOpts = {}): SteamHelperPaths {
  const env = opts.env ?? process.env
  const resourcesPath = opts.resourcesPath ?? process.resourcesPath
  const execPath = opts.execPath ?? process.execPath
  const arch = opts.arch ?? process.arch
  const platform = opts.platform ?? process.platform

  // Non-Windows: caller uses local steamworks.js directly (later). Helper is
  // a Windows-arm64-only mechanism.
  if (platform !== 'win32') {
    return { mode: 'unsupported', helperScript: null, electronExe: null, dllOk: false, appidOk: false }
  }

  let mode: SteamHelperMode
  let electronDir: string
  if (env.STEAM_HELPER_ELECTRON) {
    // arm64 dev: dev.mjs points this at the win32-x64 electron dist dir.
    mode = 'dev'
    electronDir = env.STEAM_HELPER_ELECTRON
  } else if (arch === 'x64') {
    // win32-x64 host: main could load steamworks in-process later; report paths now.
    mode = 'x64host'
    electronDir = dirname(execPath)
  } else {
    // win32-arm64 packaged: x64 helper shipped via extraResources.
    mode = 'packaged'
    electronDir = join(execPath, '..', 'resources', STEAM_HELPER_RESOURCE_DIR)
  }

  const electronExe = join(electronDir, 'electron.exe')
  const helperScript = resolveHelperScript(resourcesPath, env)
  const dllOk = existsSync(join(electronDir, 'steam_api64.dll'))
  const appidOk = existsSync(join(electronDir, 'steam_appid.txt'))

  if ((mode === 'packaged' || mode === 'dev') && (!existsSync(electronExe) || !helperScript)) {
    return {
      mode: 'unsupported',
      helperScript,
      electronExe: existsSync(electronExe) ? electronExe : null,
      dllOk,
      appidOk,
      reason: mode === 'dev'
        ? 'Steam workshop helper is unavailable in this development environment.'
        : 'Steam workshop helper is unavailable on this build; reinstall or update the app.',
    }
  }

  return { mode, helperScript, electronExe, dllOk, appidOk }
}
