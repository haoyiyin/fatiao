import { join, resolve, dirname } from 'path'
import { readFileSync, existsSync, mkdirSync, rmSync } from 'fs'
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
