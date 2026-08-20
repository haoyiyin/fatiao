// Resolves @earendil-works/pi-coding-agent paths for rpcHost:
// - resolvePiEntry() → dist/rpc-entry.js (legacy hand-written client fallback)
// - resolvePiCliPath() → dist/cli.js (official RpcClient `cliPath` option)
// pi-coding-agent is ESM-only and its exports map has no `require` condition
// and no ./dist/* subpath export, so require.resolve() cannot reach either
// entry in dev — fall back to walking module.paths. module.paths covers dev
// layouts (node_modules under app root) and pnpm (symlink in
// apps/desktop/node_modules → .pnpm store).
//
// asar: a packaged Electron app runs inside app.asar. When app.getAppPath()
// is asar-internal, prefer app.asar.unpacked/node_modules so dist/cli.js is
// a real disk path spawn can exec (existsSync lies inside asar).
// Packaged smoke test still required.
import { createRequire } from 'module'
import { join, dirname } from 'path'
import { existsSync, readFileSync } from 'fs'
import { app } from 'electron'

const require = createRequire(__filename)

const PI_PKG = '@earendil-works/pi-coding-agent'

function isAsarInternal(p: string): boolean {
  return p.includes('.asar') && !p.includes('.asar.unpacked')
}

function findPiPackageDir(): string | null {
  // 1) Dev / pnpm: module.paths walk (node_modules under app root + symlink
  //    in apps/desktop/node_modules → .pnpm store).
  for (const base of module.paths) {
    const dir = join(base, PI_PKG)
    if (isAsarInternal(dir)) continue
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  // 2) Packaged Electron: app.asar + unpacked node_modules / extraResources.
  //    module.paths never reaches these, so probe app paths explicitly.
  //    Keep best-effort and non-fatal — reviewer R3.
  try {
    const appPath = app?.getAppPath?.()
    if (appPath) {
      const candidates = isAsarInternal(appPath)
        ? [
            // omit the appPath join — existsSync lies inside asar and
            // spawn cannot exec such a path
            join(process.resourcesPath ?? '', 'app.asar.unpacked', 'node_modules', PI_PKG),
            join(process.resourcesPath ?? '', 'node_modules', PI_PKG),
            join(dirname(appPath), 'node_modules', PI_PKG),
          ]
        : [
            join(appPath, 'node_modules', PI_PKG),
            join(dirname(appPath), 'node_modules', PI_PKG),
            join(process.resourcesPath ?? '', 'app.asar.unpacked', 'node_modules', PI_PKG),
            join(process.resourcesPath ?? '', 'node_modules', PI_PKG),
          ]
      for (const dir of candidates) {
        if (dir && existsSync(join(dir, 'package.json'))) return dir
      }
    }
  } catch {
    // app not ready or resourcesPath unavailable — fall through
  }
  return null
}

export function resolvePiEntry(): string | null {
  try {
    const resolved = require.resolve(`${PI_PKG}/dist/rpc-entry.js`)
    if (!isAsarInternal(resolved)) return resolved
  } catch {
    /* fall through */
  }
  const dir = findPiPackageDir()
  return dir ? join(dir, 'dist', 'rpc-entry.js') : null
}

/**
 * Absolute path to dist/cli.js for RpcClient({ cliPath }). RpcClient spawns
 * `node <cliPath> --mode rpc <args...>` — cli.js is the canonical entry
 * (rpc-entry.js only wraps main(["--mode","rpc",...argv]) and would
 * duplicate the flag).
 */
export function resolvePiCliPath(): string | null {
  try {
    const resolved = require.resolve(`${PI_PKG}/dist/cli.js`)
    if (!isAsarInternal(resolved)) return resolved
  } catch {
    /* fall through */
  }
  const dir = findPiPackageDir()
  if (!dir) return null
  const cli = join(dir, 'dist', 'cli.js')
  return existsSync(cli) ? cli : null
}

export function getPiPackageVersion(): string | null {
  const dir = findPiPackageDir()
  if (!dir) return null
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
}
