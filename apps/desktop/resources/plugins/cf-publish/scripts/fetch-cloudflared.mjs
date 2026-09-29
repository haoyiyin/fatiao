#!/usr/bin/env node
// cf-publish/scripts/fetch-cloudflared.mjs — (re)vendor the bundled cloudflared
// binaries into <pack>/bin/. Run from anywhere; paths resolve from import.meta.url.
//
//   node apps/desktop/resources/plugins/cf-publish/scripts/fetch-cloudflared.mjs [platform-arch ...]
//
// Default targets: darwin-arm64, darwin-x64, win32-x64, linux-x64.
// Binaries land next to the pack so the installer ships them (extraResources
// copies resources/plugins verbatim; nothing here is asar-packed).
//
// Sizes matter: ~35-40MB per platform, so a full refresh adds ~150MB to the pack.

import { createWriteStream, existsSync, mkdirSync, chmodSync, rmSync, statSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACK_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const BIN_DIR = join(PACK_DIR, 'bin')
const BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download'

// asset = release asset name; tgz = true when the asset is an archive holding `cloudflared`
const TARGETS = {
  'darwin-arm64': { asset: 'cloudflared-darwin-arm64.tgz', tgz: true, out: 'cloudflared' },
  'darwin-x64': { asset: 'cloudflared-darwin-amd64.tgz', tgz: true, out: 'cloudflared' },
  'win32-x64': { asset: 'cloudflared-windows-amd64.exe', tgz: false, out: 'cloudflared.exe' },
  'linux-x64': { asset: 'cloudflared-linux-amd64', tgz: false, out: 'cloudflared' },
  'linux-arm64': { asset: 'cloudflared-linux-arm64', tgz: false, out: 'cloudflared' },
}

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const keys = wanted.length ? wanted : Object.keys(TARGETS)

for (const key of keys) {
  const target = TARGETS[key]
  if (!target) {
    console.error(`unknown target ${key} (known: ${Object.keys(TARGETS).join(', ')})`)
    process.exitCode = 1
    continue
  }
  const dir = join(BIN_DIR, key)
  const finalPath = join(dir, target.out)
  mkdirSync(dir, { recursive: true })

  const url = `${BASE}/${target.asset}`
  const tmp = target.tgz ? join(dir, `${target.asset}.download`) : `${finalPath}.download`
  process.stdout.write(`${key}: ${url}\n`)

  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || !res.body) {
    console.error(`  FAILED ${res.status} ${res.statusText}`)
    process.exitCode = 1
    continue
  }
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp))

  if (target.tgz) {
    // The macOS assets are tarballs containing a bare `cloudflared`.
    execFileSync('tar', ['-xzf', tmp, '-C', dir, 'cloudflared'], { stdio: 'inherit' })
    rmSync(tmp, { force: true })
  } else {
    if (existsSync(finalPath)) rmSync(finalPath, { force: true })
    execFileSync('mv', [tmp, finalPath])
  }

  if (process.platform !== 'win32' && !target.out.endsWith('.exe')) chmodSync(finalPath, 0o755)
  const size = statSync(finalPath).size
  process.stdout.write(`  ${finalPath}  ${(size / 1024 / 1024).toFixed(1)}MB\n`)
  if (size < 1024 * 1024) {
    console.error(`  suspiciously small — check the release asset name`)
    process.exitCode = 1
  }
}
