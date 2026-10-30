#!/usr/bin/env node
/**
 * Launcher for the idle pre-emptive compaction e2e
 * (`src/main/idleCompactionE2e.ts`, issue #202 rung 1+2).
 *
 * Build sequence (order matters — `electron-vite build` empties `out/main` without
 * touching `out/renderer`, which assertion 4 greps):
 *   1. `electron-vite build` — the product main/preload/renderer bundles. The
 *      renderer bundle is the artifact assertion 4 scans, so it must be a real
 *      production build, not a source-tree grep.
 *   2. the sandbox worker bundle (`agentWorker.js`) via vite +
 *      `electron.vite.worker.config.ts` — rebuilt AFTER step 1 because step 1
 *      wipes `out/main` (same reason `run-stop-queue-e2e.mjs` rebuilds it). The
 *      sandbox seat cannot run without it. Failure here does not fail the lane:
 *      the sandbox seat then SKIPS with the build error printed.
 *   3. the e2e entry itself — bundled by esbuild to `out/main/idleCompactionE2e.cjs`.
 *      This entry is deliberately NOT in `electron.vite.config.ts`'s `main.input`
 *      list (that file is outside this lane's file set), so it is built the way
 *      `run-agent-transport-e2e.mjs` builds its entry: esbuild, CJS, electron and
 *      the pi packages external (pi is ESM-only and stays a runtime `await import`).
 *
 * Then it launches the REAL Electron binary on that entry as the Electron MAIN
 * process (cwd = apps/desktop so the bundled plugin packs resolve).
 *
 * Throwaway profile: unless the caller already set `FATIAO_DATA_ROOT`, this
 * launcher allocates one under the OS temp dir and prints it. It never points at
 * the user's real profile; the harness itself seeds the bundled packs into
 * `<dataRoot>/agent/plugins/` (`seedBundledPlugins`) and starts the fatiao-ai
 * pack server in-process, so no copy of user data and no `auth.json` is ever
 * reused.
 *
 * Env:
 *   FATIAO_DATA_ROOT              throwaway profile (default: a fresh temp dir)
 *   FATIAO_IDLE_COMPACT_MS        in-process arming delay        (default 1500)
 *   FATIAO_IDLE_COMPACT_THRESHOLD in-process threshold fraction  (default 0.02)
 *   E2E_PROVIDER / E2E_MODEL      bundled pack provider + model  (default plugin_fatiao-ai/auto)
 *   FATIAO_E2E_ALLOW_POSIX=1      run the sandbox seat on a POSIX host anyway
 *   FATIAO_E2E_REQUIRE_SANDBOX=1  exit 2 when the sandbox seat was skipped
 *
 * Exit codes: 0 = every asserted check passed, 1 = a check failed (or the harness
 * crashed), 2 = SKIPPED (the sandbox seat could not be asserted and
 * FATIAO_E2E_REQUIRE_SANDBOX=1). A skip is never reported as a pass.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')
const ENTRY_NAME = 'idleCompactionE2e'
const BUNDLE = join(desktopRoot, `out/main/${ENTRY_NAME}.cjs`)

function run(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      cwd: opts.cwd ?? desktopRoot,
      env: { ...process.env, ...(opts.env || {}) },
      shell: process.platform === 'win32' && opts.shell !== false,
    })
    child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${args.join(' ')} exited ${code}`))))
    child.on('error', rej)
  })
}

/** Throwaway profile under the OS temp dir — never the user's real one. */
function throwawayDataRoot() {
  const base = join(tmpdir(), `fatiao-idle-compaction-e2e-${Date.now()}`)
  const dr = mkdtempSync(base)
  return dr
}

async function main() {
  const dr = process.env['FATIAO_DATA_ROOT']?.trim() || throwawayDataRoot()
  process.env['FATIAO_DATA_ROOT'] = dr
  if (process.env['FATIAO_IDLE_COMPACT_MS'] === undefined) process.env['FATIAO_IDLE_COMPACT_MS'] = '1500'
  if (process.env['FATIAO_IDLE_COMPACT_THRESHOLD'] === undefined) process.env['FATIAO_IDLE_COMPACT_THRESHOLD'] = '0.02'
  if (process.env['E2E_PROVIDER'] === undefined) process.env['E2E_PROVIDER'] = 'plugin_fatiao-ai'
  if (process.env['E2E_MODEL'] === undefined) process.env['E2E_MODEL'] = 'auto'

  console.log(`[idle-e2e] dataRoot: ${dr}`)
  console.log(
    `[idle-e2e] FATIAO_IDLE_COMPACT_MS=${process.env['FATIAO_IDLE_COMPACT_MS']}`
      + ` FATIAO_IDLE_COMPACT_THRESHOLD=${process.env['FATIAO_IDLE_COMPACT_THRESHOLD']}`
      + ` E2E_PROVIDER=${process.env['E2E_PROVIDER']} E2E_MODEL=${process.env['E2E_MODEL']}`,
  )

  // One instance per box: the fatiao-ai pack proxies on a FIXED local port, and a
  // leftover instance from an earlier run would keep the bind and serve stale
  // state. Remove stale Electron processes that are OUR harness (matched by the
  // bundle name), never the user's app.
  if (process.platform !== 'win32') {
    try {
      const { execSync } = await import('node:child_process')
      const out = execSync(`ps -eo pid=,args= 2>/dev/null || true`, { encoding: 'utf8' })
      const stale = out
        .split('\n')
        .filter((l) => l.includes(`${ENTRY_NAME}.cjs`))
        .map((l) => Number(l.trim().split(/\s+/)[0]))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
      for (const pid of stale) {
        console.log(`[idle-e2e] killing leftover harness pid ${pid}`)
        try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
      }
    } catch {
      /* ps unavailable — nothing to clean */
    }
  }

  const ev = join(repoRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const evLocal = join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const electronVite = existsSync(ev) ? ev : evLocal
  if (!existsSync(electronVite)) {
    console.error('[idle-e2e] electron-vite not found')
    process.exit(1)
  }
  console.log('[idle-e2e] building desktop main + renderer (electron-vite)…')
  await run(process.execPath, [electronVite, 'build'], { cwd: desktopRoot })

  // The sandbox seat needs out/main/agentWorker.js. A failure is reported and the
  // seat is skipped by the harness (sandboxSupported()/worker-missing reason),
  // never silently ignored.
  const viteCli = join(repoRoot, 'node_modules/vite/bin/vite.js')
  const workerCfg = join(desktopRoot, 'electron.vite.worker.config.ts')
  const workerOut = join(desktopRoot, 'out/main/agentWorker.js')
  console.log('[idle-e2e] building sandbox agentWorker…')
  let workerBuilt = false
  try {
    await run(process.execPath, [viteCli, 'build', '-c', workerCfg], { cwd: desktopRoot })
    workerBuilt = existsSync(workerOut)
  } catch (e) {
    console.warn(`[idle-e2e] agentWorker build FAILED — the sandbox seat will be skipped: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!workerBuilt) console.warn(`[idle-e2e] missing ${workerOut} — the sandbox seat will be skipped`)

  // ── entry bundle (esbuild, out of tree from electron.vite.config.ts) ──
  // Via esbuild's JS API, NOT `node_modules/.bin/esbuild`: that path is a shell
  // script on POSIX and a `.cmd` shim on Windows, so spawning it with
  // `shell: false` works on neither (it worked only because the ELF/Linux one
  // happens to be there). The API is the same bundler on every host.
  const esbuildPkg = join(repoRoot, 'node_modules/esbuild/package.json')
  if (!existsSync(esbuildPkg)) {
    console.error('[idle-e2e] esbuild not installed at', esbuildPkg)
    process.exit(1)
  }
  rmSync(BUNDLE, { force: true })
  console.log('[idle-e2e] bundling the e2e entry (esbuild, CJS)…')
  // Same externalization policy as the product main build (electron-vite's
  // externalizeDepsPlugin + the explicit pi list): native/`.node`-bearing and
  // ESM-only packages stay runtime requires, everything else in the entry's own
  // module graph is bundled. Listed explicitly because this entry reaches
  // `workerHost` → the sandbox spawn path, i.e. far more of the main bundle than
  // `agentTransportE2e` does; a missed `.node` package is a bundling error, not a
  // test failure.
  // `createRequire` (not dynamic `import()`): a bare Windows path is not a valid
  // ESM specifier (`ERR_UNSUPPORTED_ESM_URL_SCHEME` for `c:\…`), and esbuild's
  // entry is CJS anyway.
  const esbuild = createRequire(import.meta.url)(join(repoRoot, 'node_modules/esbuild')).default
  await esbuild.build({
    absWorkingDir: desktopRoot,
    entryPoints: [`src/main/${ENTRY_NAME}.ts`],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: BUNDLE,
    logLevel: 'warning',
    external: [
      'electron',
      '@earendil-works/*',
      'koffi',
      'better-sqlite3',
      'ffi-rs',
      '@yuuang/*',
      '@ff-labs/*',
      'steamworks.js',
      '@silvia-odwyer/photon-node',
      'onnxruntime-node',
      '@deepseek-ai/*',
      '@mixmark-io/domino',
    ],
  })
  if (!existsSync(BUNDLE)) {
    console.error('[idle-e2e] missing bundle', BUNDLE)
    process.exit(1)
  }

  // The renderer bundle is assertion 4's subject: refuse to "pass" it by scanning
  // a directory that a failed build left empty/stale.
  const rendererIndex = join(desktopRoot, 'out/renderer/index.html')
  if (!existsSync(rendererIndex)) {
    console.error('[idle-e2e] missing renderer bundle', rendererIndex, '— assertion 4 would be vacuous')
    process.exit(1)
  }

  const require = createRequire(import.meta.url)
  const electronPkg = require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] })
  const electronDir = dirname(electronPkg)
  const electronBin = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim())
  if (!existsSync(electronBin)) {
    console.error('[idle-e2e] electron binary missing', electronBin)
    process.exit(1)
  }

  console.log('[idle-e2e] launching Electron main:', BUNDLE)
  const code = await new Promise((res) => {
    const child = spawn(electronBin, [BUNDLE], {
      stdio: 'inherit',
      cwd: desktopRoot,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
    })
    child.on('exit', (c, signal) => res(signal ? 1 : (c ?? 1)))
    child.on('error', (e) => {
      console.error('[idle-e2e] electron spawn error:', e)
      res(1)
    })
  })
  console.log(`[idle-e2e] exit ${code}${code === 2 ? ' (SKIPPED — not a pass)' : ''}`)
  process.exit(code)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
