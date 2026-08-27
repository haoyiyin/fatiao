/**
 * Build a portable Python runtime for the KB sidecar and bundle it into the
 * installer (extraResources → resources/kb-runtime).
 *
 * Platform (--platform win|mac|linux, default win):
 *   win        Copy a local system Python 3.12 (python.exe + stdlib + Lib),
 *              then pip-install the KB deps into a clean venv and merge its
 *              site-packages into the bundle. Default behaviour, unchanged.
 *   mac/linux  Download the python-build-standalone `install_only` tarball
 *              (layout: kb-runtime/python/bin/python3.12) and pip-install the KB
 *              deps directly into it (no venv needed).
 *
 * Bundle layout produced (→ resources/kb-runtime):
 *   win:       kb-runtime/python/python.exe
 *   mac/linux: kb-runtime/python/bin/python3.12
 *
 * Failure semantics: win exits 0 with a warning when no usable Python is found
 * (installer falls back to first-use pip); mac/linux exits 1 on any build failure.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
  readFileSync,
  createWriteStream,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import os from 'node:os'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const desktop = join(root, 'apps', 'desktop')
const bundle = join(desktop, 'kb-runtime')

const CPU_INDEX = 'https://abetlen.github.io/llama-cpp-python/whl/cpu'

// ---- python-build-standalone (mac/linux) ----------------------------------
// Pinned to a known-good release. Asset naming (verified against the release API):
//   cpython-<pyver>+<release>-<target>-install_only.tar.gz  (extracts to python/)
const PBS_RELEASE = '20260825'
const PY_VER = '3.12.14'
const PBS_BASE = `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}`
// PBS asset arch must match the host running the build (process.arch) so the
// downloaded python matches what electron-builder bundles. GitHub macos runners
// are arm64, ubuntu runners are x64; local Intel macs are x64.
function pbsAsset(platform) {
  const arch = process.arch === 'x64' ? 'x86_64' : 'aarch64'
  const target = platform === 'mac' ? `${arch}-apple-darwin` : `${arch}-unknown-linux-gnu`
  return `cpython-${PY_VER}+${PBS_RELEASE}-${target}-install_only.tar.gz`
}

// Default dep list — only used when requirements.txt is absent.
const DEFAULT_DEPS = [
  'fastapi', 'uvicorn', 'python-multipart', 'numpy', 'huggingface_hub',
  'pypdf', 'pymupdf', 'python-docx', 'python-pptx', 'openpyxl', 'beautifulsoup4',
  'pyyaml', 'ebooklib', 'striprtf', 'Pillow', 'pytesseract', 'chromadb',
  'extract-msg', 'llama-cpp-python',
]

// Reproducibility pins. Chroma is pinned; llama-cpp-python ships py3-none wheels
// (mac arm64 + manylinux x86_64) from the CPU index, so it stays unpinned.
const PIN = { chromadb: 'chromadb==1.5.9' }

// ---- arg parsing -----------------------------------------------------------
function parseArgs() {
  const argv = process.argv.slice(2)
  let platform = 'win'
  let requirements = join(desktop, 'kb-service', 'requirements.txt')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--platform') platform = argv[++i] ?? 'win'
    else if (argv[i] === '--requirements') requirements = argv[++i] ?? requirements
  }
  if (!['win', 'mac', 'linux'].includes(platform)) {
    console.error(`[build-kb-runtime] unknown --platform "${platform}" (expected win|mac|linux)`)
    process.exit(1)
  }
  return { platform, requirements }
}

function loadDeps(requirements) {
  if (existsSync(requirements)) {
    return readFileSync(requirements, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
  }
  console.warn(`[build-kb-runtime] requirements.txt not found (${requirements}) — using built-in default dep list`)
  return DEFAULT_DEPS
}

function applyPins(deps) {
  return deps.map((d) => {
    const name = d.split(/[<>=~!]/)[0]
    return PIN[name] ? PIN[name] : d
  })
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

async function download(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(600_000) })
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`)
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
}

// ---- win (unchanged behaviour) ---------------------------------------------
function buildWin(requirements) {
  const bundlePython = join(bundle, 'python')
  const localAppData = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local')
  const candidates = [
    // setup-python exports pythonLocation (Windows CI); absent on dev machines.
    process.env.pythonLocation && join(process.env.pythonLocation, 'python.exe'),
    join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
    join(localAppData, 'Programs', 'Python', 'Python312-arm64', 'python.exe'),
  ].filter(Boolean)
  const pythonExe = candidates.find((p) => existsSync(p))
  if (!pythonExe) {
    mkdirSync(bundle, { recursive: true })
    console.warn('[build-kb-runtime] no system Python 3.12 found — installer falls back to first-use pip install')
    return 0
  }
  console.log(`[build-kb-runtime] python: ${pythonExe}`)

  // 1. Copy the full Python install into the bundle.
  const pythonRoot = dirname(pythonExe)
  console.log(`[build-kb-runtime] copying ${pythonRoot} -> ${bundlePython}`)
  copyDir(pythonRoot, bundlePython)
  const bundledExe = join(bundlePython, 'python.exe')
  if (!existsSync(bundledExe)) {
    console.error('[build-kb-runtime] copy failed: bundled python.exe missing')
    return 1
  }

  // 2. Build a clean venv and install only KB core deps.
  const venvDir = join(bundle, '.venv-build')
  rmSync(venvDir, { recursive: true, force: true })
  console.log('[build-kb-runtime] creating clean venv')
  const venvCreate = run(pythonExe, ['-m', 'venv', venvDir])
  if (venvCreate.status !== 0) {
    console.error(`[build-kb-runtime] venv create failed: ${venvCreate.stderr}`)
    return 1
  }
  const venvPython = join(venvDir, 'Scripts', 'python.exe')

  const deps = loadDeps(requirements)
  const pipArgs = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--extra-index-url', CPU_INDEX]
  if (existsSync(requirements)) pipArgs.push('-r', requirements)
  else pipArgs.push(...deps)

  console.log('[build-kb-runtime] pip installing KB core deps (llama-cpp-python from abetlen CPU index)')
  const pip = run(venvPython, pipArgs, { env: { ...process.env, PYTHONUTF8: '1' } })
  if (pip.status !== 0) {
    console.error(`[build-kb-runtime] pip install failed:\n${pip.stdout}\n${pip.stderr}`)
    return 1
  }

  // 3. Merge the clean venv's site-packages into the bundle python.
  const venvSp = join(venvDir, 'Lib', 'site-packages')
  const bundleSp = join(bundlePython, 'Lib', 'site-packages')
  if (!existsSync(bundleSp)) {
    console.error('[build-kb-runtime] bundle site-packages missing after copy')
    return 1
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
    return 1
  }

  rmSync(venvDir, { recursive: true, force: true })
  console.log(`[build-kb-runtime] done: ${bundlePython}`)
  return 0
}

// ---- mac/linux (python-build-standalone) -----------------------------------
async function buildUnix(platform, requirements) {
  const asset = pbsAsset(platform)
  const url = `${PBS_BASE}/${asset.replace('+', '%2B')}`
  const tmpTar = join(bundle, `.python-${platform}.tar.gz`)
  const bundlePython = join(bundle, 'python')

  rmSync(bundlePython, { recursive: true, force: true })
  mkdirSync(bundle, { recursive: true })

  console.log(`[build-kb-runtime] downloading python-build-standalone ${asset}`)
  await download(url, tmpTar)

  try {
    console.log(`[build-kb-runtime] extracting to ${bundle}`)
    const tar = run('tar', ['-xzf', tmpTar, '-C', bundle])
    if (tar.status !== 0) {
      console.error(`[build-kb-runtime] tar extract failed:\n${tar.stderr}`)
      return 1
    }

    const bundledExe = join(bundlePython, 'bin', 'python3.12')
    if (!existsSync(bundledExe)) {
      console.error(`[build-kb-runtime] extract failed: bundled python3.12 missing (expected ${bundledExe})`)
      return 1
    }

    // Install deps directly into the standalone python (it ships pip).
    console.log('[build-kb-runtime] pip installing KB core deps (llama-cpp-python from abetlen CPU index)')
    const pipArgs = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--extra-index-url', CPU_INDEX, ...applyPins(loadDeps(requirements))]
    const pip = run(bundledExe, pipArgs, { env: { ...process.env, PYTHONUTF8: '1' } })
    if (pip.status !== 0) {
      console.error(`[build-kb-runtime] pip install failed:\n${pip.stdout}\n${pip.stderr}`)
      return 1
    }

    console.log('[build-kb-runtime] verifying bundled python imports')
    const verify = run(bundledExe, ['-c', 'import fastapi, uvicorn, chromadb, llama_cpp, pymupdf, pypdf, ebooklib; print("imports-ok")'], {
      env: { ...process.env, PYTHONUTF8: '1' },
    })
    if (verify.status !== 0 || !verify.stdout.includes('imports-ok')) {
      console.error(`[build-kb-runtime] verify failed:\n${verify.stdout}\n${verify.stderr}`)
      return 1
    }

    console.log(`[build-kb-runtime] done: ${bundlePython}`)
    return 0
  } finally {
    // remove the tarball on both success and failure
    rmSync(tmpTar, { force: true })
  }
}

// ---- main ------------------------------------------------------------------
const { platform, requirements } = parseArgs()
let code = 0
try {
  code = platform === 'win' ? buildWin(requirements) : await buildUnix(platform, requirements)
} catch (err) {
  console.error(`[build-kb-runtime] ${platform} build failed: ${err?.message || err}`)
  code = 1
}
process.exit(code)
