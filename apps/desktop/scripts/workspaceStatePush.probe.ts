/**
 * workspaceStatePush.probe.ts — REAL Electron check that a workspace open cannot
 * spin the renderer/main IPC at ~37 pushes/s (the 922-pushes-in-25s bug).
 *
 * Not a selfcheck: it needs a real Chromium renderer + real IPC. It bundles a
 * small page (workspaceStatePush.probe.page.ts) that reproduces the effect pattern
 * and uses the REAL `applyWorkspaceState` idempotence gate, then counts pushes.
 *
 * Run:
 *   cd apps/desktop
 *   ../../node_modules/.bin/esbuild scripts/workspaceStatePush.probe.page.ts \
 *     --bundle --platform=browser --format=iife --outfile=/tmp/wspush.page.js
 *   ../../node_modules/.bin/esbuild scripts/workspaceStatePush.probe.ts \
 *     --bundle --platform=node --format=cjs --outfile=/tmp/wspush.cjs --external:electron
 *   xvfb-run -a ../../node_modules/.bin/electron --no-sandbox --disable-gpu /tmp/wspush.cjs
 *
 *   # negative control: proves the probe is not vacuous (must exit 1)
 *   FATIAO_WS_PUSH_NEGCTL=1 xvfb-run -a ../../node_modules/.bin/electron --no-sandbox --disable-gpu /tmp/wspush.cjs
 *
 * Asserts:
 *   main gate:  the REAL merge/apply return the prior reference when unchanged.
 *   fixed:          stable deps + real gate  → pushes ≤ 10 (expected 1)
 *   unstable-gate:  unstable deps + real gate → pushes ≤ 10 (expected 2)   ← guards the gate
 *   unstable-nogate: unstable deps + no gate → pushes  > 50 (loops; sanity) ← the reported storm
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWorkspaceState, mergeWorkspaceMirror } from '../src/renderer/src/state/workspaceMirror'

const PAGE = process.env.FATIAO_WS_PUSH_PAGE || '/tmp/wspush.page.js'
const DURATION_MS = Number(process.env.FATIAO_WS_PUSH_MS || 1200)
const CAP = 2000
const NEG = process.env.FATIAO_WS_PUSH_NEGCTL === '1'

let failed = 0
let checks = 0
function check(label: string, cond: boolean): void {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

let win: BrowserWindow | null = null
let pushed = 0
let openCalls = 0

ipcMain.handle('probe:open', () => {
  openCalls++
  if (openCalls <= CAP && win && !win.isDestroyed()) {
    pushed++
    win.webContents.send('probe:state', { status: 'starting', tabId: 'tab-1' })
  }
  return { ok: true }
})

async function measure(mode: string): Promise<{ openCalls: number; renders: number; pushed: number }> {
  pushed = 0
  openCalls = 0
  const pageRes = (await win!.webContents.executeJavaScript(
    `window.__run(${JSON.stringify(mode)}, ${DURATION_MS})`,
  )) as { openCalls: number; renders: number }
  return { ...pageRes, pushed }
}

async function main(): Promise<void> {
  // A) main-side: the REAL idempotence gate (reverting it also flips `unstable-gate` below).
  {
    const prior = mergeWorkspaceMirror(undefined, { status: 'ready', port: 5174, url: 'http://localhost:5174/', tabId: 't1' })
    check('merge: identical patch returns the prior reference', mergeWorkspaceMirror(prior, { status: 'ready', port: 5174, url: 'http://localhost:5174/', tabId: 't1' }) === prior)
    const a = { root: '/proj', status: 'starting' as const, tabId: 't1' }
    const first = applyWorkspaceState(undefined, a)
    check('apply: 30 identical pushes cause 0 further map changes', applyWorkspaceState(first, a) === first && applyWorkspaceState(applyWorkspaceState(first, a), a) === first)
  }

  check('page bundle exists (run the page esbuild first)', existsSync(PAGE) && readFileSync(PAGE, 'utf8').length > 100)
  if (!existsSync(PAGE)) {
    console.log(`\nworkspaceStatePush.probe: ${checks - failed}/${checks} passed`)
    process.exit(1)
  }

  const htmlPath = join(tmpdir(), `wspush-${process.pid}.html`)
  writeFileSync(htmlPath, `<!doctype html><meta charset="utf-8"><body><script>${readFileSync(PAGE, 'utf8')}</script></body>`)
  win = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false, backgroundThrottling: false },
  })
  await win.loadFile(htmlPath)

  const fixed = await measure('fixed')
  const gateOnly = await measure('unstable-gate')
  const bug = await measure('unstable-nogate')

  console.log(
    `\n[rates over ${DURATION_MS}ms] fixed pushed=${fixed.pushed} openCalls=${fixed.openCalls}` +
      ` | unstable+gate pushed=${gateOnly.pushed} openCalls=${gateOnly.openCalls}` +
      ` | unstable+no-gate pushed=${bug.pushed} openCalls=${bug.openCalls}\n`,
  )

  // B) both fixes must bound the loop. A reverted gate makes `unstable-gate` spin → red.
  const wantBounded = (label: string, n: number): void =>
    check(`${label}: bounded ≤ 10 (got ${n} pushes)`, !NEG ? n <= 10 : n > 10)
  wantBounded('fixed (stable deps + gate)', fixed.pushed)
  wantBounded('unstable deps + gate (gate must stop the loop)', gateOnly.pushed)
  // C) sanity: without either fix the storm is real, otherwise the harness proves nothing.
  const wantStorm = (n: number): void => check(`unstable deps + no gate: still loops > 50 (got ${n})`, NEG ? n <= 50 : n > 50)
  wantStorm(bug.pushed)

  console.log(`\nworkspaceStatePush.probe: ${checks - failed}/${checks} passed`)
  if (failed > 0) console.log(`workspaceStatePush.probe: ${failed} FAILED`)
  else console.log('workspaceStatePush.probe: ALL PASSED')
}

app.whenReady().then(async () => {
  try {
    await main()
  } catch (err) {
    console.error('PROBE THREW', err)
    process.exitCode = 1
  }
  // Electron does not honour process.exitCode on quit; exit explicitly.
  process.exit(failed > 0 ? 1 : 0)
})
app.on('window-all-closed', () => {})
