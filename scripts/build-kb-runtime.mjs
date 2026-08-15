/**
 * Build a portable Python runtime for the KB sidecar and bundle it into the
 * installer (extraResources → resources/kb-runtime).
 *
 * Layout produced:
 *   apps/desktop/kb-runtime/python/            (full Python 3.12 copy)
 *     python.exe
 *     Lib/site-packages/...                   (KB core deps merged from a clean venv)
 *
 * Strategy:
 *   1. Locate a system Python 3.12 x64 (same one discoverPython() uses).
 *   2. Copy the whole install to the bundle (python.exe + stdlib + Lib).
 *   3. Create a temp venv from that python, pip-install only the KB core deps
 *      (llama-cpp-python from the abetlen CPU wheel index), then merge its
 *      site-packages into the bundle. A fresh venv keeps stdlib clean and
 *      avoids dragging the dev machine's other packages along.
 *   4. Verify the bundled python imports the KB runtime deps.
 *
 * If no Python 3.12 is found, exit 0 with a warning — the installer then falls
 * back to the old ensureVenv() (discover + pip on first use).
 */
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import os from 'node:os'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const desktop = join(root, 'apps', 'desktop')
const bundle = join(desktop, 'kb-runtime')
const bundlePython = join(bundle, 'python')

const localAppData = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local')
const candidates = [
  join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
  join(localAppData, 'Programs', 'Python', 'Python312-arm64', 'python.exe'),
]

function pickPython() {
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

function run(exe, args, opts = {}) {
  const res = spawnSync(exe, args, { encoding: 'utf-8', ...opts })
  if (res.error) throw res.error
  return res
}

function copyDir(src, dest) {
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  cpSync(src, dest, { recursive: true })
}

const pythonExe = pickPython()
if (!pythonExe) {
  console.warn('[build-kb-runtime] no system Python 3.12 found — installer falls back to first-use pip install')
  process.exit(0)
}

console.log(`[build-kb-runtime] python: ${pythonExe}`)

// 1. Copy the full Python install into the bundle.
const pythonRoot = dirname(pythonExe)
console.log(`[build-kb-runtime] copying ${pythonRoot} -> ${bundlePython}`)
copyDir(pythonRoot, bundlePython)
const bundledExe = join(bundlePython, 'python.exe')
if (!existsSync(bundledExe)) {
  console.error('[build-kb-runtime] copy failed: bundled python.exe missing')
  process.exit(1)
}

// 2. Build a clean venv and install only KB core deps.
const venvDir = join(bundle, '.venv-build')
rmSync(venvDir, { recursive: true, force: true })
console.log('[build-kb-runtime] creating clean venv')
const venvCreate = run(pythonExe, ['-m', 'venv', venvDir])
if (venvCreate.status !== 0) {
  console.error(`[build-kb-runtime] venv create failed: ${venvCreate.stderr}`)
  process.exit(1)
}
const venvPython = join(venvDir, 'Scripts', 'python.exe')

console.log('[build-kb-runtime] pip installing KB core deps (llama-cpp-python from abetlen CPU index)')
const pip = run(venvPython, [
  '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input',
  '--extra-index-url', 'https://abetlen.github.io/llama-cpp-python/whl/cpu',
  '-r', join(desktop, 'kb-service', 'requirements.txt'),
], { env: { ...process.env, PYTHONUTF8: '1' } })
if (pip.status !== 0) {
  console.error(`[build-kb-runtime] pip install failed:\n${pip.stdout}\n${pip.stderr}`)
  process.exit(1)
}

// 3. Merge the clean venv's site-packages into the bundle python.
const venvSp = join(venvDir, 'Lib', 'site-packages')
const bundleSp = join(bundlePython, 'Lib', 'site-packages')
if (!existsSync(bundleSp)) {
  console.error('[build-kb-runtime] bundle site-packages missing after copy')
  process.exit(1)
}
console.log('[build-kb-runtime] merging site-packages')
cpSync(venvSp, bundleSp, { recursive: true, force: true })

// 4. Verify the bundled python can import the KB runtime deps.
console.log('[build-kb-runtime] verifying bundled python imports')
const verify = run(bundledExe, ['-c', 'import fastapi, uvicorn, chromadb, llama_cpp, pymupdf, pypdf, ebooklib; print("imports-ok")'], {
  env: { ...process.env, PYTHONUTF8: '1' },
})
if (verify.status !== 0 || !verify.stdout.includes('imports-ok')) {
  console.error(`[build-kb-runtime] verify failed:\n${verify.stdout}\n${verify.stderr}`)
  process.exit(1)
}

// Clean the temp venv (no longer needed; keeps the bundle lean).
rmSync(venvDir, { recursive: true, force: true })

console.log(`[build-kb-runtime] done: ${bundlePython}`)
