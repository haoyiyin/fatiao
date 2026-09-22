#!/usr/bin/env node
// packChromium.selfcheck — crawl4ai must ship + prefer a pack Chromium.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0
function ok(cond, label) {
  if (cond) { console.log('  pass: ' + label); pass++ }
  else { console.error('  FAIL: ' + label); fail++ }
}

const backend = readFileSync(join(here, 'backend.js'), 'utf8')
const worker = readFileSync(join(here, 'worker.py'), 'utf8')
const manifest = JSON.parse(readFileSync(join(here, 'plugin.json'), 'utf8'))
ok(backend.includes('function vendorChromiumZip('), 'vendorChromiumZip defined')
ok(backend.includes('PLAYWRIGHT_BROWSERS_PATH'), 'worker env sets PLAYWRIGHT_BROWSERS_PATH')
ok(backend.includes("chrome-win64"), 'extract remaps chrome-win64 → chrome-win')
ok(backend.includes('chromium_headless_shell-1243'), 'extracts playwright headless-shell dir')
ok(worker.includes('def _pack_chromium_ready('), 'worker prefers pack Chromium')
ok(worker.includes('order = [None]'), 'pack Chromium is channel=None first')
ok(!worker.includes('browser_executable_path'), 'no fake executable_path (crawl4ai 0.9.3 has none)')
ok(manifest.version !== '0.1.0', 'plugin.json bumped')
ok(manifest.description.length <= 400 && manifest.descriptionEn.length <= 400, 'manifest descriptions ≤400')
for (const rel of [
  'vendor/win32-x64/chromium-1243.zip',
  'vendor/win32-x64/chromium-headless-shell-1243.zip',
  'vendor/darwin-arm64/chromium-1243.zip',
  'vendor/darwin-arm64/chromium-headless-shell-1243.zip',
]) {
  const p = join(here, rel)
  ok(existsSync(p) && statSync(p).size > 50 * 1024 * 1024, rel + ' present and >50MB')
}
console.log(`packChromium.selfcheck: ${pass} pass / ${fail} fail`)
process.exit(fail ? 1 : 0)
