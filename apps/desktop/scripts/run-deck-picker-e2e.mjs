#!/usr/bin/env node
/**
 * Launcher for the slides theme-picker reproduction (`src/main/deckPickerE2e.ts`).
 *
 * Builds that ONE main-process entry with esbuild (electron + all node_modules
 * external, the workspace `@fatiao/shared` bundled), then runs it as a REAL
 * Electron main process (cwd = apps/desktop, so the bundled packs resolve).
 * One command for the parent:
 *
 *   node apps/desktop/scripts/run-deck-picker-e2e.mjs
 *
 * Throwaway profile: when FATIAO_DATA_ROOT is unset this creates a fresh root
 * under the scratch dir (never the user's real dataRoot).
 *
 * Env: E2E_PROVIDER (default plugin_fatiao-ai), E2E_MODEL (default grok-4.7),
 *      E2E_SEED_MEMORY=1|0 (default 1), E2E_GOAL, E2E_TIMEOUT_MS,
 *      E2E_REPEAT (independent attended turns, default 1, cap 6),
 *      RUNNER_TIMEOUT_MS (hard kill, default 11 min × repeat), FATIAO_DATA_ROOT.
 *
 * Exit code = the harness's (0 pass, non-zero fail). A killed run prints a
 * failing DECKPICKER_E2E line before exiting non-zero.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')
const SCRATCH = process.env['E2E_SCRATCH_DIR'] || process.env['E2E_SCRATCH'] || '/home/user/.hermes/cache/scratch/slides-bug/laneH2'
const ENTRY_NAME = 'deckPickerE2e'

/**
 * This worktree's `node_modules/electron` has no downloaded `dist` (the binary
 * lives in the MAIN repo). Try the resolved package first, then the main repo
 * derived from the worktree's `.git` file, then a couple of env overrides.
 */
function findElectronBin(require) {
  const candidates = []
  const p = process.env['E2E_ELECTRON_BIN']
  if (p) candidates.push(p)
  try {
    const pkg = require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] })
    const dir = dirname(pkg)
    try {
      candidates.push(join(dir, 'dist', readFileSync(join(dir, 'path.txt'), 'utf8').trim() || 'electron'))
    } catch {
      candidates.push(join(dir, 'dist', 'electron'))
    }
  } catch {
    /* electron package not resolvable here */
  }
  try {
    const gitFile = readFileSync(join(repoRoot, '.git'), 'utf8')
    const m = /gitdir:\s*(.+)/.exec(gitFile)
    if (m) {
      const mainRepo = dirname(dirname(dirname(m[1].trim())))
      candidates.push(join(mainRepo, 'node_modules', 'electron', 'dist', 'electron'))
    }
  } catch {
    /* not a linked worktree */
  }
  candidates.push('/home/user/fatiao/node_modules/electron/dist/electron')
  return candidates.find((c) => c && existsSync(c))
}

async function main() {
  const seedMemory = (process.env['E2E_SEED_MEMORY'] ?? '1') !== '0'
  const dataRoot =
    process.env['FATIAO_DATA_ROOT']?.trim() ||
    join(SCRATCH, `data-${seedMemory ? 'mem' : 'empty'}-${Date.now().toString(36)}`)
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(join(dataRoot, 'logs'), { recursive: true })
  console.log(`[run-deck-picker-e2e] dataRoot ${dataRoot}`)

  const entry = join(desktopRoot, `out/main/${ENTRY_NAME}.js`)
  rmSync(entry, { force: true })
  console.log('[run-deck-picker-e2e] bundling', ENTRY_NAME, '…')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [join(desktopRoot, `src/main/${ENTRY_NAME}.ts`)],
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    // Keep every bare import external (electron + node_modules resolve at
    // runtime) but bundle the workspace TS package.
    packages: 'external',
    alias: { '@fatiao/shared': join(repoRoot, 'packages/shared/src/index.ts') },
    // Preserve real dynamic import() in the CJS output — pi is ESM-only and is
    // loaded with `await import(...)`.
    supported: { 'dynamic-import': true },
    define: { 'import.meta.url': 'import_meta_url' },
    banner: { js: 'const import_meta_url = require("url").pathToFileURL(__filename).href;' },
    logLevel: 'warning',
  })
  if (!existsSync(entry)) {
    console.error('[run-deck-picker-e2e] esbuild produced no output')
    process.exit(1)
  }

  const require = createRequire(import.meta.url)
  const electronBin = findElectronBin(require)
  if (!electronBin) {
    console.error('[run-deck-picker-e2e] electron binary not found — set E2E_ELECTRON_BIN')
    process.exit(1)
  }

  const repeat = Math.min(6, Math.max(1, Math.floor(Number(process.env['E2E_REPEAT'] ?? '') || 1)))
  const runnerTimeoutMs = Number(process.env['RUNNER_TIMEOUT_MS'] ?? '') || 11 * 60 * 1000 * repeat
  const env = {
    ...process.env,
    FATIAO_DATA_ROOT: dataRoot,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    E2E_PROVIDER: process.env['E2E_PROVIDER'] || 'plugin_fatiao-ai',
    E2E_MODEL: process.env['E2E_MODEL'] || 'grok-4.7',
    E2E_SEED_MEMORY: seedMemory ? '1' : '0',
    E2E_REPEAT: String(repeat),
  }
  console.log('[run-deck-picker-e2e] launching', electronBin, entry)
  const code = await new Promise((res) => {
    const child = spawn(electronBin, [entry], { stdio: 'inherit', cwd: desktopRoot, env })
    const kill = setTimeout(() => {
      console.error(`\nDECKPICKER_E2E ${JSON.stringify({ exit: 'fail', scaffoldTheme: null, previewThemes: [], asked: false, f5Refused: false, coversShown: false, assertions: [{ name: 'runner timeout', pass: false, detail: `killed after ${runnerTimeoutMs}ms` }], seedMemory, repeat })}`)
      child.kill('SIGKILL')
    }, runnerTimeoutMs)
    child.on('exit', (c, signal) => {
      clearTimeout(kill)
      res(signal ? 1 : c ?? 1)
    })
  })
  process.exit(code)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
