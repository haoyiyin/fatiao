#!/usr/bin/env node
// fetch-crawl4ai-chromium.mjs — vendor/ is gitignored (zips >100MB). After a
// clone/pull, run this once so crawl4ai has the Playwright 1.63 Chromium pair.
//
//   node apps/desktop/scripts/fetch-crawl4ai-chromium.mjs

import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'

const HERE = dirname(fileURLToPath(import.meta.url))
const VENDOR = join(HERE, '..', 'resources', 'plugins', 'crawl4ai', 'vendor')
const VER = '153.0.8010.12'
const BASE = `https://storage.googleapis.com/chrome-for-testing-public/${VER}`

const FILES = [
  { rel: 'win32-x64/chromium-1243.zip', url: `${BASE}/win64/chrome-win64.zip`, min: 50e6 },
  { rel: 'win32-x64/chromium-headless-shell-1243.zip', url: `${BASE}/win64/chrome-headless-shell-win64.zip`, min: 50e6 },
  { rel: 'darwin-arm64/chromium-1243.zip', url: `${BASE}/mac-arm64/chrome-mac-arm64.zip`, min: 50e6 },
  { rel: 'darwin-arm64/chromium-headless-shell-1243.zip', url: `${BASE}/mac-arm64/chrome-headless-shell-mac-arm64.zip`, min: 50e6 },
]

async function get(url, dest) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  mkdirSync(dirname(dest), { recursive: true })
  await pipeline(res.body, createWriteStream(dest))
}

let fail = 0
for (const f of FILES) {
  const dest = join(VENDOR, f.rel)
  if (existsSync(dest) && statSync(dest).size > f.min) {
    console.log('have', f.rel, (statSync(dest).size / 1e6).toFixed(1) + 'MB')
    continue
  }
  process.stdout.write('get  ' + f.rel + ' ... ')
  try {
    await get(f.url, dest)
    const n = statSync(dest).size
    if (n < f.min) throw new Error('too small: ' + n)
    console.log((n / 1e6).toFixed(1) + 'MB')
  } catch (e) {
    fail++
    console.log('FAIL ' + (e && e.message ? e.message : e))
  }
}
process.exit(fail ? 1 : 0)
