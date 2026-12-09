#!/usr/bin/env node
/**
 * Single entry point for the app-level Electron E2E harnesses.
 *
 * Builds the desktop bundles once (main + renderer + sandboxed worker), then runs
 * every harness as its own Electron process with cwd=apps/desktop. The cwd matters:
 * registerFamilyToolsForTest() / seedBundledPlugins() resolve the bundled plugin
 * pack root relative to cwd, so running from the repo root produces the spurious
 * "cannot locate bundled plugin packs" failure.
 *
 * Every entry declares its requirements up front and is SKIPPED with a printed
 * reason instead of crashing mysteriously. Exit code 2 from an entry means SKIP
 * (the documented convention) — never a pass, never a failure.
 *
 * Usage (repo root or apps/desktop):
 *   node apps/desktop/scripts/run-e2e-all.mjs
 *
 * Env:
 *   FATIAO_E2E_ONLY=a,b           run only these entries (an unknown name exits 1)
 *   FATIAO_E2E_TIMEOUT_MS=600000  per-entry timeout (default 10 min)
 *   FATIAO_E2E_ALLOW_POSIX=1      force the win32-only entries to run on posix
 *   E2E_PROVIDER / E2E_MODEL      model credentials for the LLM-backed entries
 *
 * Reports: tmp_stubs/e2e-reports/<timestamp>/<entry>.log (gitignored).
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')

/**
 * One row per harness. `note` = what it exercises; `why` = the platform reason.
 * needsModel / needsDisplay gate entries that crash without credentials/display.
 * win32Only entries drive the koffi tool family or the restricted-token worker,
 * which do not exist off Windows, so they are skipped instead of crashing.
 */
const ENTRIES = [
  { name: 'agentFaceE2e', win32Only: true, needsModel: false, needsDisplay: false, why: 'the Win32 koffi tool face + restricted-token worker spawn', note: 'registry/schema/bash/skills/extension surface' },
  { name: 'bashEscapeE2e', win32Only: true, needsModel: false, needsDisplay: false, why: 'the Win32 restricted-token worker write probes', note: 'sandbox escape + workspace-write probes' },
  { name: 'browserFetchE2e', win32Only: false, needsModel: false, needsDisplay: false, why: '', note: 'hidden BrowserWindow fetch + web.fetch (needs network)' },
  { name: 'guiToolsE2e', win32Only: false, needsModel: false, needsDisplay: true, why: '', note: 'browser.dom on a real Chromium fixture' },
  { name: 'pluginStressE2e', win32Only: true, needsModel: false, needsDisplay: false, why: 'the Win32 koffi plugin tool families', note: 'stress over all plugin tool families' },
  { name: 'rendererClicksE2e', win32Only: false, needsModel: false, needsDisplay: true, why: '', note: 'real renderer DOM clicks (md/csv/webdeck/pdf)' },
  { name: 'reproEconnE2e', win32Only: false, needsModel: false, needsDisplay: false, why: '', note: 'ECONNRESET/uncaughtException repro' },
  { name: 'runAgentE2e', win32Only: true, needsModel: true, needsDisplay: false, why: 'the Win32 sandboxed-worker run path', note: 'real LLM run (in-process + sandboxed)' },
  { name: 'approvalAskGateE2e', win32Only: false, needsModel: true, needsDisplay: false, why: '', note: 'attended unclassified call: ask-pending → agent asks the user → exact re-issue allowed' },
  { name: 'sandboxQuickE2e', win32Only: true, needsModel: true, needsDisplay: false, why: 'the Win32 restricted-token worker', note: 'sandboxed-worker end-to-end probe' },
  { name: 'stopQueueE2e', win32Only: true, needsModel: true, needsDisplay: false, why: 'the Win32 sandboxed-worker stop/queue path', note: 'stop must keep the queue' },
  { name: 'toolsE2e', win32Only: true, needsModel: false, needsDisplay: false, why: 'the Win32 koffi tool families', note: 'invoke every registered tool once' },
]

const defaultTimeoutMs = 10 * 60 * 1000

function realDataRoot() {
  if (process.env.FATIAO_DATA_ROOT) return process.env.FATIAO_DATA_ROOT
  if (process.platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  return join(homedir(), '.fatiao')
}

/**
 * Mirror the gate runAgentE2e/stopQueueE2e use: E2E_PROVIDER wins, otherwise the
 * resolved provider+model must both come out of settings.json. A missing model is
 * a skip, not a crash.
 */
function hasModelCredentials() {
  let settings = null
  try {
    settings = JSON.parse(readFileSync(join(realDataRoot(), 'settings.json'), 'utf8'))
  } catch {
    settings = null
  }
  const customs = Array.isArray(settings?.customModels) ? settings.customModels : []
  const meta = customs.find((m) => m.id === settings?.llmProvider) ?? (customs.length === 1 ? customs[0] : undefined)
  if (process.env.E2E_PROVIDER) {
    return Boolean(process.env.E2E_MODEL || meta?.modelId)
  }
  const providerId = settings?.llmProvider ?? meta?.id
  const modelId = meta?.modelId || settings?.llmModel
  return Boolean(providerId && modelId)
}

/** Non-linux platforms always have a display; headless linux must declare one. */
function hasDisplay() {
  if (process.platform !== 'linux') return true
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
}

function skipReason(entry) {
  if (entry.win32Only && process.platform !== 'win32' && process.env.FATIAO_E2E_ALLOW_POSIX !== '1') {
    return `requires win32 (drives ${entry.why}); on ${process.platform}. FATIAO_E2E_ALLOW_POSIX=1 forces a run.`
  }
  if (entry.needsModel && !hasModelCredentials()) {
    return `needs model credentials: set E2E_PROVIDER/E2E_MODEL or configure a model in ${join(realDataRoot(), 'settings.json')}`
  }
  if (entry.needsDisplay && !hasDisplay()) {
    return `needs an interactive display (opens a BrowserWindow); no DISPLAY/WAYLAND_DISPLAY on ${process.platform}`
  }
  return null
}

function runSync(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      cwd: opts.cwd ?? desktopRoot,
      env: { ...process.env, ...(opts.env || {}) },
      shell: process.platform === 'win32',
    })
    child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${args.join(' ')} exited ${code}`))))
    child.on('error', rej)
  })
}

function findElectron() {
  const require = createRequire(import.meta.url)
  let electronPkg
  try {
    electronPkg = require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] })
  } catch {
    return null
  }
  const electronDir = dirname(electronPkg)
  const rel = readFileSync(join(electronDir, 'path.txt'), 'utf8').trim()
  const bin = join(electronDir, 'dist', rel)
  return existsSync(bin) ? bin : null
}

async function buildOnce() {
  const ev = join(repoRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const evLocal = join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const electronVite = existsSync(ev) ? ev : evLocal
  if (!existsSync(electronVite)) throw new Error('electron-vite not found')

  console.log('[e2e-all] building desktop (main + renderer)…')
  await runSync(process.execPath, [electronVite, 'build'], { env: { FATIAO_BUILD_E2E: '1' } })

  // electron-vite build empties out/main, so the sandboxed worker bundle must be
  // rebuilt after it (agentFaceE2e/runAgentE2e/sandboxQuickE2e/stopQueueE2e need it).
  const vite = [join(repoRoot, 'node_modules/vite/bin/vite.js'), join(desktopRoot, 'node_modules/vite/bin/vite.js')].find(existsSync)
  if (!vite) throw new Error('vite not found (needed for the agentWorker build)')
  console.log('[e2e-all] building agentWorker…')
  await runSync(process.execPath, [vite, 'build', '-c', join(desktopRoot, 'electron.vite.worker.config.ts')])
}

async function runEntry(entry, electronBin, reportDir, timeoutMs) {
  const entryPath = join(desktopRoot, 'out', 'main', `${entry.name}.js`)
  if (!existsSync(entryPath)) {
    return { status: 'fail', exit: null, reason: `missing ${entryPath} — register it in electron.vite.config.ts main input` }
  }
  const logPath = join(reportDir, `${entry.name}.log`)
  writeFileSync(logPath, '', 'utf8')
  console.log(`\n[e2e-all] ── ${entry.name} — ${entry.note}`)
  return await new Promise((res) => {
    let settled = false
    let timedOut = false
    let timer = null
    const settle = (r) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      res(r)
    }
    const child = spawn(electronBin, [entryPath], {
      cwd: desktopRoot,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const tee = (stream, out) => {
      stream.on('data', (d) => {
        appendFileSync(logPath, d)
        out.write(d)
      })
    }
    tee(child.stdout, process.stdout)
    tee(child.stderr, process.stderr)
    timer = setTimeout(() => {
      timedOut = true
      console.error(`\n[e2e-all] TIMEOUT ${entry.name} after ${timeoutMs}ms — killing`)
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    child.on('error', (e) => settle({ status: 'fail', exit: null, reason: `spawn error: ${e.message}` }))
    child.on('exit', (code, signal) => {
      if (timedOut) settle({ status: 'fail', exit: code, reason: `timeout after ${timeoutMs}ms` })
      else if (signal) settle({ status: 'fail', exit: null, reason: `killed by ${signal}` })
      else if (code === 2) settle({ status: 'skip', exit: 2, reason: 'entry self-skipped (exit 2)' })
      else if (code === 0) settle({ status: 'pass', exit: 0, reason: '' })
      else settle({ status: 'fail', exit: code, reason: `exit ${code}` })
    })
  })
}

async function main() {
  const t0 = Date.now()
  const timeoutMs = Number(process.env.FATIAO_E2E_TIMEOUT_MS) || defaultTimeoutMs
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const reportDir = join(repoRoot, 'tmp_stubs', 'e2e-reports', timestamp)
  mkdirSync(reportDir, { recursive: true })
  console.log(`[e2e-all] reports: ${reportDir}`)

  const only = (process.env.FATIAO_E2E_ONLY || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const unknown = only.filter((n) => !ENTRIES.some((e) => e.name === n))
  if (unknown.length) {
    console.error(`[e2e-all] FAIL: unknown entry ${unknown.join(', ')} in FATIAO_E2E_ONLY. Known: ${ENTRIES.map((e) => e.name).join(', ')}`)
    process.exit(1)
  }
  const selected = only.length ? ENTRIES.filter((e) => only.includes(e.name)) : ENTRIES
  if (!selected.length) {
    console.error('[e2e-all] FAIL: no entries selected')
    process.exit(1)
  }

  await buildOnce()

  const electronBin = findElectron()
  if (!electronBin) {
    console.error('[e2e-all] FAIL: electron binary not found')
    process.exit(1)
  }

  const results = []
  for (const entry of selected) {
    const skip = skipReason(entry)
    if (skip) {
      console.log(`\n[e2e-all] SKIP ${entry.name}: ${skip}`)
      results.push({ name: entry.name, status: 'skip', exit: 2, reason: skip })
      continue
    }
    results.push({ name: entry.name, ...(await runEntry(entry, electronBin, reportDir, timeoutMs)) })
  }

  const pass = results.filter((r) => r.status === 'pass').length
  const fail = results.filter((r) => r.status === 'fail').length
  const skip = results.filter((r) => r.status === 'skip').length

  const pad = (s, n) => String(s).padEnd(n)
  console.log('\nE2E SUMMARY: pass=%d fail=%d skip=%d', pass, fail, skip)
  console.log(pad('ENTRY', 22) + pad('RESULT', 8) + pad('EXIT', 7) + 'REASON')
  for (const r of results) {
    console.log(pad(r.name, 22) + pad(r.status.toUpperCase(), 8) + pad(r.exit == null ? '-' : String(r.exit), 7) + r.reason)
  }
  console.log(`\n[e2e-all] reports: ${reportDir} (elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s)`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('[e2e-all] FAIL:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
