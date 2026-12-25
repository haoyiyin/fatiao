import { join, resolve, dirname } from 'path'
import { readFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(here, '..', '..', '..', '..')

// ── Verify electron.vite.worker.config.ts sets minify: "esbuild" ──

const configPath = join(desktopDir, 'electron.vite.worker.config.ts')
const configContent = readFileSync(configPath, 'utf8')
if (!configContent.includes('minify: "esbuild"') && !configContent.includes('minify: esbuild')) {
  throw new Error(`electron.vite.worker.config.ts must set minify: "esbuild" or minify: esbuild (found: ${configContent.match(/minify:[^\n]+/)?.[0] ?? 'none'})`)
}

// ── Verify built agentWorker.js exists and is <10 MB ──

const workerPath = join(desktopDir, 'out', 'main', 'agentWorker.js')
if (!existsSync(workerPath)) {
  throw new Error(`built agentWorker.js not found at ${workerPath}`)
}

const workerSize = readFileSync(workerPath).length
if (workerSize >= 10 * 1024 * 1024) {
  throw new Error(`agentWorker.js too large: ${workerSize} bytes (>= 10 MB)`)
}

// ── Verify no require("electron") in built worker ──

const workerContent = readFileSync(workerPath, 'utf8')
if (workerContent.includes('require("electron")') || workerContent.includes("require('electron')")) {
  throw new Error(`agentWorker.js contains raw require("electron") or require('electron')`)
}

// ── Spawn test with NODE_COMPILE_CACHE ──

const tempDataRoot = join(tmpdir(), `fatiao-worker-perf-${Date.now()}`)
mkdirSync(tempDataRoot, { recursive: true })

const compileCacheDir = join(tempDataRoot, 'cache', 'v8-compile-cache')
mkdirSync(compileCacheDir, { recursive: true })

const READY_TIMEOUT_MS = 10000

function runWorker(env, { closeStdinOnReady }) {
  return new Promise((res, rej) => {
    const cp = spawn(process.execPath, [workerPath], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const started = Date.now()
    let out = ''
    let err = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try {
        cp.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      rej(new Error(`worker did not emit ready within ${READY_TIMEOUT_MS}ms\nstderr: ${err}`))
    }, READY_TIMEOUT_MS)

    const finish = (code, signal) => {
      if (done) return
      done = true
      clearTimeout(timer)
      res({ ms: Date.now() - started, out, err, code, signal })
    }

    cp.stdout.on('data', (chunk) => {
      out += chunk.toString()
      if (!out.includes('"type":"ready"')) return
      if (closeStdinOnReady) {
        // closing stdin lets the worker drain and exit, which flushes the V8 compile cache
        cp.stdin.end()
      } else {
        try {
          cp.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }
    })
    cp.stderr.on('data', (chunk) => {
      err += chunk.toString()
    })
    cp.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      rej(e)
    })
    cp.on('exit', (code, signal) => finish(code, signal))
  })
}

function assertReady(out, label) {
  const line = out
    .split('\n')
    .filter(Boolean)
    .find((l) => l.trim().startsWith('{') && l.includes('"type":"ready"'))
  if (!line) throw new Error(`no {"type":"ready"} message in ${label} stdout: ${out}`)
  const msg = JSON.parse(line.trim())
  if (msg.type !== 'ready') throw new Error(`${label} ready message has wrong type: ${JSON.stringify(msg)}`)
}

try {
  const env = {
    ...process.env,
    FATIAO_DATA_ROOT: tempDataRoot,
    NODE_COMPILE_CACHE: compileCacheDir,
    FATIAO_DISABLE_COMPILE_CACHE: '0',
  }

  const cold = await runWorker(env, { closeStdinOnReady: true })
  assertReady(cold.out, 'cold')
  if (cold.code !== 0) throw new Error(`cold worker exited ${cold.code}: ${cold.err}`)

  const warm = await runWorker(env, { closeStdinOnReady: false })
  assertReady(warm.out, 'warm')

  if (warm.ms > cold.ms) {
    console.log(`note: warm run (${warm.ms}ms) was not faster than cold (${cold.ms}ms) — timing is advisory only`)
  }
  console.log(
    `✓ workerPerf.selfcheck.mjs passed: cold=${cold.ms}ms warm=${warm.ms}ms bundle=${workerSize}B cacheDir=${compileCacheDir}`,
  )
} finally {
  try {
    rmSync(tempDataRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

// ── Verify spawnSandboxedWorker.ts passes NODE_COMPILE_CACHE when FATIAO_DATA_ROOT is provided ──

const spawnPath = join(desktopDir, 'src', 'main', 'agent', 'sandbox', 'spawnSandboxedWorker.ts')
const spawnContent = readFileSync(spawnPath, 'utf8')
if (!spawnContent.includes('NODE_COMPILE_CACHE')) {
  throw new Error(`spawnSandboxedWorker.ts must reference NODE_COMPILE_CACHE`)
}
// #318: FATIAO_DISABLE_COMPILE_CACHE must be ON THE PASS LIST, otherwise the
// documented kill switch only works for the inproc seat: the sandboxed worker is
// the default seat and never sees the host's env var.
if (!/\n\s*'FATIAO_DISABLE_COMPILE_CACHE',/.test(spawnContent)) {
  throw new Error(`spawnSandboxedWorker.ts must pass FATIAO_DISABLE_COMPILE_CACHE to the worker`)
}
if (!spawnContent.includes('\r\n')) {
  throw new Error(`spawnSandboxedWorker.ts must keep CRLF line endings`)
}

// Behavioral: with the kill switch set, the REAL worker must not create a V8
// compile cache under its dataRoot (agentWorker.ts:1608 gates the enable call).
{
  const disabledRoot = join(tmpdir(), `fatiao-worker-nocache-${process.pid}-${Date.now()}`)
  mkdirSync(disabledRoot, { recursive: true })
  try {
    const env = { ...process.env, FATIAO_DATA_ROOT: disabledRoot, FATIAO_DISABLE_COMPILE_CACHE: '1' }
    delete env.NODE_COMPILE_CACHE
    const run = await runWorker(env, { closeStdinOnReady: true })
    assertReady(run.out, 'nocache')
    const cacheDir = join(disabledRoot, 'cache', 'v8-compile-cache')
    const files = existsSync(cacheDir) ? readdirSync(cacheDir) : []
    if (files.length > 0) {
      throw new Error(`FATIAO_DISABLE_COMPILE_CACHE=1 still produced cache files: ${files.join(',')}`)
    }
  } finally {
    rmSync(disabledRoot, { recursive: true, force: true })
  }
}

// #318: Low-IL workers need write permission on the compile-cache dir, so it
// must be part of the win32 global icacls stamp (workerHost.ts spawnFreshWorker).
const workerHostPath = join(desktopDir, 'src', 'main', 'agent', 'sandbox', 'workerHost.ts')
const workerHostContent = readFileSync(workerHostPath, 'utf8')
const stampStart = workerHostContent.indexOf('const globalStampDirs = [')
const stampEnd = stampStart >= 0 ? workerHostContent.indexOf(']', stampStart) : -1
const stampBlock = stampStart >= 0 && stampEnd > stampStart ? workerHostContent.slice(stampStart, stampEnd) : ''
const compileCacheDeclared = /\bconst\s+v8CompileCacheDir\s*=\s*join\(\s*dr\s*,\s*'cache'\s*,\s*'v8-compile-cache'\s*\)/.test(workerHostContent)
const directCompileCacheDir = stampBlock.includes("join(dr, 'cache', 'v8-compile-cache')")
const indirectCompileCacheDir = /\bv8CompileCacheDir\b/.test(stampBlock) && compileCacheDeclared
if (!directCompileCacheDir && !indirectCompileCacheDir) {
  throw new Error(
    `workerHost.ts win32 globalStampDirs must include the V8 compile cache dir directly or via v8CompileCacheDir = join(dr, 'cache', 'v8-compile-cache') (got: ${stampBlock.slice(0, 200)})`,
  )
}
if (!/process\.platform === 'win32'[\s\S]{0,6000}?const globalStampDirs = \[/.test(workerHostContent)) {
  throw new Error(`globalStampDirs must live inside the win32 branch`)
}
