// Resolves @earendil-works/pi-coding-agent's rpc-entry path for rpcHost.
// pi-coding-agent is ESM-only and its exports map has no `require` condition,
// so require.resolve() cannot reach dist/rpc-entry.js in dev — fall back to
// walking module.paths. module.paths covers dev layouts (node_modules under
// app root) and pnpm (symlink in apps/desktop/node_modules → .pnpm store).
//
// asar caveat: a packaged Electron app runs inside app.asar, where
// module.paths does NOT reach node_modules. The packaged layout (unpacked
// node_modules / extraResources) is unverified — re-check resolvePiEntry
// against a packaged build before shipping.
import { createRequire } from 'module'
import { join, dirname } from 'path'
import { existsSync, readFileSync } from 'fs'
import { app } from 'electron'

const require = createRequire(__filename)

const PI_PKG = '@earendil-works/pi-coding-agent'

function findPiPackageDir(): string | null {
  // 1) Dev / pnpm: module.paths walk (node_modules under app root + symlink
  //    in apps/desktop/node_modules → .pnpm store).
  for (const base of module.paths) {
    const dir = join(base, PI_PKG)
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  // 2) Packaged Electron: app.asar + unpacked node_modules / extraResources.
  //    module.paths never reaches these, so probe app paths explicitly.
  //    Keep best-effort and non-fatal — reviewer R3.
  try {
    const appPath = app?.getAppPath?.()
    if (appPath) {
      const candidates = [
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
    return require.resolve(`${PI_PKG}/dist/rpc-entry.js`)
  } catch {
    const dir = findPiPackageDir()
    return dir ? join(dir, 'dist', 'rpc-entry.js') : null
  }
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
