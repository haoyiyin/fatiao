#!/usr/bin/env node
/**
 * Download the pinned OfficeCLI win-x64 binary into
 * apps/desktop/resources/officecli/ and write a VERSION/SHA256 manifest.
 *
 * Tag + sha256 are both pinned here. Re-running is safe: if the on-disk
 * binary already matches the pinned sha256, the download is skipped.
 *
 * Usage (repo root):
 *   node ./scripts/fetch-officecli.mjs
 */

import { createHash } from 'node:crypto'
import { mkdir, rename, writeFile, readFile, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TAG = 'v1.0.144'
const ASSET = 'officecli-win-x64.exe'
const SHA256 = 'e780cc6a5385f84b4d54d71b0c179904ed534125ec33fe39b1a8711fa80e387e'
const DOWNLOAD_URL = `https://github.com/iOfficeAI/OfficeCLI/releases/download/${TAG}/${ASSET}`

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const destDir = join(scriptsDir, '..', 'apps', 'desktop', 'resources', 'officecli')
const exePath = join(destDir, 'officecli.exe')
const versionPath = join(destDir, 'VERSION')
const sha256Path = join(destDir, 'SHA256')

function fail(msg, code = 1) {
  console.error('fetch-officecli:', msg)
  process.exit(code)
}

async function sha256File(path) {
  const hash = createHash('sha256')
  hash.update(await readFile(path))
  return hash.digest('hex')
}

async function currentSha256() {
  try {
    return await sha256File(exePath)
  } catch {
    return null
  }
}

async function download() {
  const res = await fetch(DOWNLOAD_URL, { redirect: 'follow' })
  if (!res.ok) fail(`download failed: HTTP ${res.status} ${res.statusText}`)
  const partPath = `${exePath}.part`
  const buf = Buffer.from(await res.arrayBuffer())
  await mkdir(destDir, { recursive: true })
  await writeFile(partPath, buf)
  return partPath
}

async function main() {
  const existing = await currentSha256()
  if (existing === SHA256) {
    console.log(`fetch-officecli: up to date (${TAG}, sha256 ${SHA256.slice(0, 12)}…)`)
    return
  }

  console.log(`fetch-officecli: downloading ${DOWNLOAD_URL}`)
  const partPath = await download()
  const got = await sha256File(partPath)
  if (got !== SHA256) {
    fail(`sha256 mismatch: expected ${SHA256}, got ${got}`)
  }

  // Windows: rename onto an existing target (upgrade path) throws EPERM/EEXIST.
  try {
    await unlink(exePath)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  await rename(partPath, exePath)
  await writeFile(versionPath, `${TAG}\n`)
  await writeFile(sha256Path, `${SHA256}  ${ASSET}\n`)

  const { size } = await stat(exePath)
  console.log(`fetch-officecli: wrote ${exePath} (${size} bytes, sha256 ${SHA256.slice(0, 12)}…)`)
}

await main()
