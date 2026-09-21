// pythonenv.mjs — on-demand CPython + per-pack venv + JSONL python worker.
//
// Pack-local by design: every pack that needs Python carries its own copy, so a
// pack stays self-contained (delete the pack = delete its code). Shared *data*
// lives under the app data root:
//   <dataRoot>/pyruntime/pbs/…    interpreter tarball + extracted CPython (shared by packs)
//   <dataRoot>/<slug>/venv/…      that pack's venv (ready marker: .fatiao-deps-ok)
//   <dataRoot>/agent/plugins-cache/<slug>/{status,control}.json   UI channel
//
// No host imports: pure node builtins, loadable from any harness. The host
// allowlist does NOT cover this file — it is imported by backend.js relatively.

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { get as httpsGet } from 'node:https'

// ── python-build-standalone pins (same release the knowledge pack uses) ──

const PBS_RELEASE = '20260825'
const PY_VER = '3.12.14'
const PBS_BASE = `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}`
const PBS_HASHES = {
  'cpython-3.12.14+20260825-aarch64-pc-windows-msvc-install_only.tar.gz':
    '57dd692b459609127d1b2d448e2033606da7089b9c5d3f9868a54899a87fad26',
  'cpython-3.12.14+20260825-x86_64-pc-windows-msvc-install_only.tar.gz':
    '15d25c455ea25d6b24d7e58eabdf744fd0db3cfb977934ae08fd2237acd8ccc1',
  'cpython-3.12.14+20260825-aarch64-apple-darwin-install_only.tar.gz':
    '62eef3fcf48fa4f792d0d6d267c140b81aaea0edca4ae0641d8021854314f966',
  'cpython-3.12.14+20260825-x86_64-apple-darwin-install_only.tar.gz':
    '65da7bc373ea36cb7e413f2a20bcced9eeb7e5a83fa554ce9f6ec79abb8d7e31',
}

export function venvPython(venvDir) {
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python3')
}

export function venvDirFor(dataRoot, slug) {
  return join(dataRoot, slug, 'venv')
}

export function isVenvReady(dataRoot, slug, deps) {
  const venvDir = venvDirFor(dataRoot, slug)
  const marker = join(venvDir, '.fatiao-deps-ok')
  if (!existsSync(venvPython(venvDir)) || !existsSync(marker)) return false
  try {
    const got = JSON.parse(readFileSync(marker, 'utf-8'))
    return JSON.stringify(got.deps) === JSON.stringify(deps)
  } catch {
    return false
  }
}

function pbsAsset() {
  const p = process.platform
  const a = process.arch
  let asset = null
  if (p === 'win32' && (a === 'x64' || a === 'arm64')) asset = `cpython-${PY_VER}+${PBS_RELEASE}-x86_64-pc-windows-msvc-install_only.tar.gz`
  else if (p === 'darwin' && a === 'x64') asset = `cpython-${PY_VER}+${PBS_RELEASE}-x86_64-apple-darwin-install_only.tar.gz`
  else if (p === 'darwin' && a === 'arm64') asset = `cpython-${PY_VER}+${PBS_RELEASE}-aarch64-apple-darwin-install_only.tar.gz`
  else return null
  const sha256 = PBS_HASHES[asset] ?? null
  const base = process.env['FATIAO_PYTHON_SRC'] || PBS_BASE
  return { asset, url: `${base.replace(/\/+$/, '')}/${asset.replace('+', '%2B')}`, sha256 }
}

function download(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    let resumeFrom = 0
    try {
      if (existsSync(dest)) resumeFrom = statSync(dest).size
    } catch {
      /* ignore */
    }
    const headers = resumeFrom > 0 ? { Range: `bytes=${resumeFrom}-` } : {}
    const req = httpsGet(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        download(res.headers.location, dest, onProgress).then(resolve, reject)
        return
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume()
        reject(new Error(`HTTP ${res.statusCode} for ${url}`))
        return
      }
      const total = Number(res.headers['content-length'] || 0) + (res.statusCode === 206 ? resumeFrom : 0)
      let got = res.statusCode === 206 ? resumeFrom : 0
      if (res.statusCode !== 206 && onProgress) onProgress(0, total)
      res.on('data', (chunk) => {
        got += chunk.length
        if (onProgress) onProgress(got, total)
      })
      const ws = createWriteStream(dest, { flags: res.statusCode === 206 ? 'a' : 'w' })
      pipeline(res, ws).then(() => resolve(), reject)
    })
    req.on('error', reject)
  })
}

async function sha256File(file) {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', ...(opts.env || {}) },
      windowsHide: true,
    })
    let out = ''
    let err = ''
    const onChunk = (buf, isErr) => {
      const s = buf.toString('utf-8')
      if (isErr) err = (err + s).slice(-4000)
      else out = (out + s).slice(-4000)
      if (opts.onLine) for (const line of s.split('\n')) if (line.trim()) opts.onLine(line.trim(), isErr)
    }
    child.stdout.on('data', (b) => onChunk(b, false))
    child.stderr.on('data', (b) => onChunk(b, true))
    child.on('error', (e) => resolve({ code: -1, out, err: String(e && e.message) }))
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }))
  })
}

/**
 * Ensure `<dataRoot>/<slug>/venv` exists with `deps` installed.
 * Throws Error with `.fatiaoCode` on failure. Idempotent; safe to re-enter.
 */
export async function ensureVenv({ dataRoot, slug, deps, onProgress, log, localTarball = null, bundledWheels = null }) {
  const say = (phase, message, pct) => {
    try {
      onProgress?.(phase, message, pct ?? null)
    } catch {
      /* never let progress reporting break the install */
    }
  }
  const progress = (phase) => (got, total) => {
    const pct = total > 0 ? Math.round((got / total) * 100) : null
    say(phase, `${phase} ${pct == null ? '' : pct + '%'}`, pct)
  }

  if (isVenvReady(dataRoot, slug, deps)) return venvPython(venvDirFor(dataRoot, slug))

  // 1) interpreter (shared across packs)
  const info = pbsAsset()
  if (!info || !info.sha256) {
    throw Object.assign(new Error(`no pinned Python runtime for ${process.platform}/${process.arch}`), {
      fatiaoCode: 'E_PYRUNTIME_PLATFORM',
    })
  }
  const pbsRoot = join(dataRoot, 'pyruntime', 'pbs')
  const tarball = join(pbsRoot, info.asset)
  const extracted = join(pbsRoot, 'extracted')
  mkdirSync(pbsRoot, { recursive: true })

  // A tarball shipped inside the pack keeps the first run offline (the download below
  // is the fallback). Verified against the same pinned sha256.
  if (!existsSync(tarball) && localTarball && existsSync(localTarball)) {
    try {
      say('python-verify', 'verifying the bundled python runtime…')
      if ((await sha256File(localTarball)).toLowerCase() === info.sha256.toLowerCase()) {
        copyFileSync(localTarball, tarball)
        log?.('using bundled python runtime ' + localTarball)
      } else {
        log?.('bundled python runtime checksum mismatch, ignoring: ' + localTarball)
      }
    } catch (e) {
      log?.('bundled python runtime unusable: ' + (e && e.message ? e.message : String(e)))
    }
  }

  let haveTarball = false
  if (existsSync(tarball)) {
    say('python-verify', 'verifying python runtime…')
    haveTarball = (await sha256File(tarball)).toLowerCase() === info.sha256.toLowerCase()
    if (!haveTarball) rmSync(tarball, { force: true })
  }
  if (!haveTarball) {
    say('python-download', 'downloading python runtime…', 0)
    let lastErr = null
    for (let attempt = 0; attempt < 3 && !haveTarball; attempt++) {
      try {
        await download(info.url, tarball, progress('python-download'))
        if ((await sha256File(tarball)).toLowerCase() !== info.sha256.toLowerCase()) {
          rmSync(tarball, { force: true })
          throw Object.assign(new Error('python runtime checksum mismatch'), { fatiaoCode: 'E_PYRUNTIME_HASH' })
        }
        haveTarball = true
      } catch (e) {
        lastErr = e
        if (e && e.fatiaoCode === 'E_PYRUNTIME_HASH') throw e
        await new Promise((r) => setTimeout(r, [2000, 5000, 10000][attempt] ?? 5000))
      }
    }
    if (!haveTarball) {
      throw Object.assign(new Error(`python runtime download failed: ${lastErr && lastErr.message}`), {
        fatiaoCode: 'E_PYRUNTIME_DOWNLOAD',
      })
    }
  }

  let pyExe = findExtractedPython(extracted)
  if (!pyExe) {
    say('python-extract', 'extracting python runtime…')
    mkdirSync(extracted, { recursive: true })
    const tarBin = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : '/usr/bin/tar'
    const res = await run(tarBin, ['-xzf', tarball, '-C', extracted])
    if (res.code !== 0) {
      throw Object.assign(new Error(`extract failed: ${res.err || res.out}`), { fatiaoCode: 'E_PYRUNTIME_EXTRACT' })
    }
    pyExe = findExtractedPython(extracted)
    if (!pyExe) {
      throw Object.assign(new Error('python runtime not found after extract'), { fatiaoCode: 'E_PYRUNTIME_EXTRACT' })
    }
    // The extracted tree is what we run from; the ~30MB tarball is re-downloadable.
    rmSync(tarball, { force: true })
  }

  // 2) venv + deps (per pack)
  const venvDir = venvDirFor(dataRoot, slug)
  mkdirSync(dirname(venvDir), { recursive: true })
  if (!existsSync(venvPython(venvDir))) {
    say('venv', 'creating virtualenv…')
    const res = await run(pyExe, ['-m', 'venv', venvDir])
    if (res.code !== 0) {
      rmSync(venvDir, { recursive: true, force: true })
      throw Object.assign(new Error(`venv creation failed: ${res.err || res.out}`), { fatiaoCode: 'E_PYRUNTIME_VENV' })
    }
  }
  const vpy = venvPython(venvDir)
  const offline = !!(bundledWheels && existsSync(bundledWheels))
  if (!offline) {
    say('pip-upgrade', 'upgrading pip…')
    await run(vpy, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--quiet', '--upgrade', 'pip'])
  }

  say('pip-install', `installing ${deps.join(', ')}${offline ? ' from the bundled wheels' : ''}…`)
  const pip = await run(vpy, [
    '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--no-warn-script-location',
    ...(offline ? ['--no-index', '--find-links', bundledWheels, 'setuptools', 'wheel'] : []),
    ...deps,
  ])
  if (pip.code !== 0) {
    const blob = `${pip.err}\n${pip.out}`
    // KB lesson: a corrupted wheel cache makes every retry fail identically.
    if (/Bad CRC|BadZipFile|hash mismatch|corrupt/i.test(blob)) {
      await run(vpy, ['-m', 'pip', 'cache', 'purge'])
    }
    rmSync(venvDir, { recursive: true, force: true })
    log?.(`pip install failed:\n${blob.slice(-1500)}`)
    throw Object.assign(new Error(`pip install failed: ${(pip.err || pip.out).slice(-300)}`), {
      fatiaoCode: 'E_PYRUNTIME_DEPS',
    })
  }
  writeFileSync(join(venvDir, '.fatiao-deps-ok'), JSON.stringify({ deps, at: new Date().toISOString() }) + '\n')
  say('ready', 'ready')
  return vpy
}

/**
 * Payload helpers: the interpreter tarball and the wheel set ship inside the pack.
 * On Windows always the x64 build (no win-arm64 wheels for the heavy deps; x64 runs
 * under emulation on ARM64 devices).
 */
export function bundledRuntimeTarball(packDir) {
  const dir = join(packDir, 'runtime')
  if (!existsSync(dir)) return null
  const want =
    process.platform === 'win32' ? 'x86_64-pc-windows-msvc' : process.platform === 'darwin' ? 'aarch64-apple-darwin' : 'linux'
  const hit = readdirSync(dir).filter((f) => f.endsWith('.tar.gz') && f.includes(want))
  return hit.length ? join(dir, hit[0]) : null
}

export function bundledWheelDir(packDir) {
  const base = join(packDir, 'wheels')
  if (!existsSync(base)) return null
  const key = process.platform === 'win32' ? 'win32-x64' : process.platform === 'darwin' ? 'darwin-arm64' : 'linux'
  const dir = join(base, key)
  if (!existsSync(dir)) return null
  return readdirSync(dir).some((f) => f.toLowerCase().endsWith('.whl')) ? dir : null
}

function findExtractedPython(extracted) {
  const cands = [
    join(extracted, 'python', 'python.exe'),
    join(extracted, 'python', 'bin', 'python3'),
    join(extracted, 'python', 'bin', 'python3.12'),
  ]
  for (const c of cands) if (existsSync(c)) return c
  try {
    for (const entry of readdirSync(extracted)) {
      for (const c of [join(extracted, entry, 'python.exe'), join(extracted, entry, 'bin', 'python3')]) {
        if (existsSync(c)) return c
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

// ── pack config / status / control (UI channel via plugins-cache) ──

export function packCacheDir(dataRoot, slug) {
  return join(dataRoot, 'agent', 'plugins-cache', slug)
}

export function readPackConfig(dataRoot, slug, defaults) {
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, 'agent', 'plugins', slug, 'config.json'), 'utf-8'))
    const out = { ...defaults }
    for (const k of Object.keys(defaults)) if (raw[k] !== undefined) out[k] = raw[k]
    return out
  } catch {
    return { ...defaults }
  }
}

export function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'))
  } catch {
    return null
  }
}

export function writeJsonFile(path, obj) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(obj, null, 2))
  } catch {
    /* status files are diagnostics — never fatal */
  }
}

export function writePackStatus(dataRoot, slug, status) {
  const dir = packCacheDir(dataRoot, slug)
  writeJsonFile(join(dir, 'status.json'), { ...status, updatedAt: new Date().toISOString() })
}

/** Poll `control.json` written by the pack UI; auto-delete after handling. */
export function watchControl(dataRoot, slug, onAction) {
  const dir = packCacheDir(dataRoot, slug)
  const file = join(dir, 'control.json')
  let last = ''
  const timer = setInterval(() => {
    let txt = null
    try {
      txt = readFileSync(file, 'utf-8')
    } catch {
      return
    }
    if (!txt || txt === last) return
    last = txt
    try {
      const cmd = JSON.parse(txt)
      rmSync(file, { force: true })
      last = ''
      Promise.resolve(onAction(cmd)).catch(() => {})
    } catch {
      rmSync(file, { force: true })
      last = ''
    }
  }, 2000)
  timer.unref?.()
  return () => clearInterval(timer)
}

// ── JSONL worker (one request per line, one response per line) ──

export class PyWorker {
  constructor({ python, script, cwd, env, log }) {
    this.python = python
    this.script = script
    this.cwd = cwd
    this.env = env || {}
    this.log = log || (() => {})
    this.proc = null
    this.pending = new Map()
    this.seq = 0
    this.buf = ''
    this.stderrTail = ''
    this.chain = Promise.resolve()
  }

  get alive() {
    return !!this.proc && this.proc.exitCode === null
  }

  start() {
    if (this.alive) return
    const proc = spawn(this.python, [this.script], {
      cwd: this.cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', ...this.env },
      windowsHide: true,
    })
    this.proc = proc
    proc.stdout.on('data', (b) => this._onData(b))
    proc.stderr.on('data', (b) => {
      const s = b.toString('utf-8')
      this.stderrTail = (this.stderrTail + s).slice(-2000)
      this.log(s.trim().split('\n').slice(-3).join(' | '))
    })
    proc.on('close', () => {
      this.proc = null
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('python worker exited'))
      }
      this.pending.clear()
    })
  }

  _onData(buf) {
    this.buf += buf.toString('utf-8')
    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg = null
      try {
        msg = JSON.parse(line)
      } catch {
        this.log(`non-json from worker: ${line.slice(0, 200)}`)
        continue
      }
      const p = this.pending.get(msg.id)
      if (!p) continue
      clearTimeout(p.timer)
      this.pending.delete(msg.id)
      if (msg.ok) p.resolve(msg.value)
      else p.reject(new Error(msg.error || 'worker error'))
    }
  }

  /** Serialized request; kills the worker on timeout so the next call restarts clean. */
  call(op, args, timeoutMs = 60_000) {
    const run = () => this._call(op, args, timeoutMs)
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => {})
    return next
  }

  _call(op, args, timeoutMs) {
    this.start()
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.dispose()
        reject(new Error(`python worker timed out after ${Math.round(timeoutMs / 1000)}s (${op})`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.proc.stdin.write(JSON.stringify({ id, op, args }) + '\n')
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  dispose() {
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {
        /* ignore */
      }
      this.proc = null
    }
  }
}

// ── S8: bundled-runtime + relocate-safe libs (laya) ─────────────────────────
// Two additions on top of the venv path above. They are additive: ensureVenv is
// untouched so the three packs that already ship it keep byte-identical
// behaviour. ponytail: the interpreter resolution is duplicated from
// ensureVenv (~40 lines) instead of refactoring a shipped shared file; unify
// when a fifth pack needs it.

const PBS_STRIPPED_HASHES = {
  'cpython-3.12.14+20260825-aarch64-pc-windows-msvc-install_only_stripped.tar.gz':
    'PENDING',
}

/**
 * Interpreter only, preferring a tarball shipped inside the pack.
 *
 * A pack may carry the PBS tarball for its platforms under `runtime/` so the
 * first run needs no download. The file is verified against the same pinned
 * sha256 as the download path and is never deleted. Returns the python
 * executable path.
 */
export async function ensurePythonRuntime({ dataRoot, localTarball, onProgress, log }) {
  const say = (phase, message, pct) => {
    try {
      onProgress?.(phase, message, pct ?? null)
    } catch {
      /* progress reporting must never break the install */
    }
  }
  const info = pbsAsset()
  if (!info || !info.sha256) {
    throw Object.assign(new Error(`no pinned Python runtime for ${process.platform}/${process.arch}`), {
      fatiaoCode: 'E_PYRUNTIME_PLATFORM',
    })
  }
  const pbsRoot = join(dataRoot, 'pyruntime', 'pbs')
  const extracted = join(pbsRoot, 'extracted')
  const existing = findExtractedPython(extracted)
  if (existing) return existing
  mkdirSync(pbsRoot, { recursive: true })
  const cached = join(pbsRoot, info.asset)
  const bundled = localTarball && existsSync(localTarball) ? localTarball : null
  let tarball = cached
  let removeAfter = false
  if (bundled) {
    say('python-verify', 'verifying the local runtime…')
    if ((await sha256File(bundled)).toLowerCase() !== info.sha256.toLowerCase()) {
      throw Object.assign(new Error(`bundled python runtime checksum mismatch: ${bundled}`), {
        fatiaoCode: 'E_PYRUNTIME_HASH',
      })
    }
    tarball = bundled
    log?.(`using bundled python runtime ${bundled}`)
  } else if (existsSync(cached) && (await sha256File(cached)).toLowerCase() === info.sha256.toLowerCase()) {
    tarball = cached
    removeAfter = true
  } else {
    rmSync(cached, { force: true })
    say('python-download', `downloading python runtime…`, 0)
    let ok = false
    let lastErr = null
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      try {
        await download(info.url, cached, (got, total) => {
          const pct = total > 0 ? Math.round((got / total) * 100) : null
          say('python-download', `python-download ${pct == null ? '' : pct + '%'}`, pct)
        })
        if ((await sha256File(cached)).toLowerCase() !== info.sha256.toLowerCase()) {
          rmSync(cached, { force: true })
          throw Object.assign(new Error('python runtime checksum mismatch'), { fatiaoCode: 'E_PYRUNTIME_HASH' })
        }
        ok = true
      } catch (e) {
        lastErr = e
        if (e && e.fatiaoCode === 'E_PYRUNTIME_HASH') throw e
        await new Promise((r) => setTimeout(r, [2000, 5000, 10000][attempt] ?? 5000))
      }
    }
    if (!ok) {
      throw Object.assign(new Error(`python runtime download failed: ${lastErr && lastErr.message}`), {
        fatiaoCode: 'E_PYRUNTIME_DOWNLOAD',
      })
    }
    tarball = cached
    removeAfter = true
  }
  say('python-extract', 'extracting python runtime…')
  mkdirSync(extracted, { recursive: true })
  const tarBin = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : '/usr/bin/tar'
  const res = await run(tarBin, ['-xzf', tarball, '-C', extracted])
  if (res.code !== 0) {
    throw Object.assign(new Error(`extract failed: ${res.err || res.out}`), { fatiaoCode: 'E_PYRUNTIME_EXTRACT' })
  }
  if (removeAfter) rmSync(tarball, { force: true })
  const pyExe = findExtractedPython(extracted)
  if (!pyExe) {
    throw Object.assign(new Error('python runtime not found after extract'), { fatiaoCode: 'E_PYRUNTIME_EXTRACT' })
  }
  return pyExe
}

/**
 * Install deps into a plain directory with `pip install --target` and run the
 * worker with PYTHONPATH pointing at it. No venv: nothing carries an absolute
 * interpreter path, so the directory survives a pack upgrade that swaps the
 * directory wholesale, and lives inside the pack (uninstall takes it along).
 *
 * `wheelDir` keeps the install fully offline (`--no-index --find-links`).
 */
export async function ensureTargetLibs({ pythonPath, libsDir, wheelDir, deps, noDeps = true, onProgress, log }) {
  const say = (phase, message, pct) => {
    try {
      onProgress?.(phase, message, pct ?? null)
    } catch {
      /* ignore */
    }
  }
  const marker = join(libsDir, '.fatiao-libs-ok')
  if (existsSync(marker)) {
    try {
      const got = JSON.parse(readFileSync(marker, 'utf-8'))
      const same = Array.isArray(got.deps) && got.deps.join('|') === deps.join('|')
      if (same && deps.every((d) => existsSync(join(libsDir, d.split(/[=<>]/)[0])))) return libsDir
    } catch {
      /* fall through to reinstall */
    }
  }
  mkdirSync(libsDir, { recursive: true })
  const args = [
    '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--no-warn-script-location',
    '--target', libsDir,
  ]
  if (noDeps) args.push('--no-deps')
  if (wheelDir && existsSync(wheelDir)) {
    args.push('--no-index', '--find-links', wheelDir)
    say('deps-install', `installing from bundled wheels…`)
  } else {
    say('deps-install', `installing ${deps.join(', ')}…`)
  }
  args.push(...deps)
  const res = await run(pythonPath, args)
  if (res.code !== 0) {
    const blob = `${res.err}\n${res.out}`
    if (/Bad CRC|BadZipFile|hash mismatch|corrupt/i.test(blob)) {
      await run(pythonPath, ['-m', 'pip', 'cache', 'purge'])
    }
    rmSync(libsDir, { recursive: true, force: true })
    log?.(`pip --target failed:\n${blob.slice(-1500)}`)
    throw Object.assign(new Error(`pip install failed: ${blob.slice(-300)}`), { fatiaoCode: 'E_PYRUNTIME_DEPS' })
  }
  writeFileSync(marker, JSON.stringify({ deps, offline: !!wheelDir, at: new Date().toISOString() }) + '\n')
  return libsDir
}
