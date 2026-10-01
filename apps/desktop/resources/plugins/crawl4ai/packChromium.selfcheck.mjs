#!/usr/bin/env node
// packChromium.selfcheck — crawl4ai must ship + prefer a pack Chromium.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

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
// ── issue #7 F03/N5 + F15: screenshot paths and the parameter receipt ─────────
// The naming / receipt logic sits in worker.py, which imports crawl4ai at module
// level; tests/test_worker_paths.py stubs those imports and exec's the shipped
// file, so it exercises the real bytes. Skipped (not failed) when the machine has
// no python3 — this selfcheck must stay runnable without one.
const py = spawnSync('python3', [join(here, 'tests', 'test_worker_paths.py')], { encoding: 'utf8' })
if (py.error || py.status === null) {
  console.log('  skip: tests/test_worker_paths.py (no python3 on PATH)')
} else {
  if (py.status !== 0) console.error((py.stdout || '') + (py.stderr || ''))
  ok(py.status === 0, 'tests/test_worker_paths.py passes (screenshot collisions + F15 receipt)')
}
ok(worker.includes('def _url_token('), 'screenshot names carry a whole-URL token (F03/N5)')
ok(
  !/folder \/ \(_slug\(parsed\.path, "index"\) \+ "\.png"\)/.test(worker),
  'no path-only screenshot name left (fragment/query slices must not collide)',
)
ok(worker.includes('payload["effective"] = {'), 'fetch echoes the effective params (F15)')
ok(worker.includes('raise EmptyContent('), 'an empty body is a hard error, not a silent success (F15)')

console.log(`packChromium.selfcheck: ${pass} pass / ${fail} fail`)
process.exit(fail ? 1 : 0)
