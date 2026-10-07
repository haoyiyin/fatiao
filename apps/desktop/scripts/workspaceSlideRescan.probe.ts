/**
 * workspaceSlideRescan.probe.ts — REAL Electron check for bug F5: a running
 * open-slide dev server must pick up a slide imported into `slides/<id>/`
 * WITHOUT restarting the app (only the dev child is restarted by the fix).
 *
 * Not a selfcheck: it starts a real `open-slide dev` child and a real
 * BrowserWindow. Run under Electron:
 *
 *   cd apps/desktop
 *   ../../node_modules/.bin/esbuild scripts/workspaceSlideRescan.probe.ts \
 *     --bundle --platform=node --format=cjs --outfile=/tmp/wsrescan.cjs --external:electron
 *   xvfb-run -a ../../node_modules/.bin/electron --no-sandbox --disable-gpu /tmp/wsrescan.cjs
 *
 * The probe copies the recon's real open-slide project
 * (FATIAO_WS_PROBE_SRC, default ~/.hermes/cache/scratch/ostest/demo-deck) into a
 * temp dir, symlinks its node_modules, then:
 *   A. diagnostic: a server with NO slide watcher — log whether open-slide's OWN
 *      watcher happened to catch the new folder (it is timing/inotify-budget
 *      dependent, so this is reported, not asserted; see the report).
 *   B. fix: a server WITH the watcher restarts itself after the set changes and
 *      `/s/<id>` renders the new slide. Numbers: detection + refresh ms.
 * Negative control (proves B is not vacuous): FATIAO_WSRESCAN_NEGCTL=1 disables
 * the watcher for step B — B's "restarted itself" assertion must then fail and
 * the probe exits 1.
 * If the real project is absent the probe exits 2 (SKIP), never a false pass.
 */
import { app, BrowserWindow } from 'electron'
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceDevServer, defaultDevServerDeps } from '../src/main/workspace/devServer'

const SRC = process.env.FATIAO_WS_PROBE_SRC || join(process.env.HOME || '', '.hermes/cache/scratch/ostest/demo-deck')
const NEG = process.env.FATIAO_WSRESCAN_NEGCTL === '1'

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
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function makeProject(): string {
  const root = join(tmpdir(), `fatiao-wsrescan-${process.pid}-${Date.now().toString(36)}`)
  mkdirSync(root, { recursive: true })
  cpSync(join(SRC, 'package.json'), join(root, 'package.json'))
  cpSync(join(SRC, 'open-slide.config.ts'), join(root, 'open-slide.config.ts'))
  cpSync(join(SRC, 'tsconfig.json'), join(root, 'tsconfig.json'))
  cpSync(join(SRC, 'themes'), join(root, 'themes'), { recursive: true })
  cpSync(join(SRC, 'slides', 'getting-started'), join(root, 'slides', 'getting-started'), { recursive: true })
  symlinkSync(join(SRC, 'node_modules'), join(root, 'node_modules'), 'dir')
  return root
}

function writeSlide(root: string, id: string, marker: string): void {
  const dir = join(root, 'slides', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'index.tsx'),
    `export const meta = { title: ${JSON.stringify(id)} };\n` +
      `function A(){return <div><h1>${marker}</h1></div>}\n` +
      `export default [A]\n`,
  )
}

async function virtualModuleHas(port: number, id: string): Promise<boolean> {
  const url = `http://localhost:${port}/@id/__x00__virtual:open-slide/slides`
  const res = await fetch(url)
  const text = await res.text()
  return text.includes(JSON.stringify(id)) || text.includes(`case "${id}"`)
}

/** Load a route and poll body.innerText until `needle` shows up. */
async function renderCheck(win: BrowserWindow, url: string, needle: string, timeoutMs: number): Promise<{ ok: boolean; text: string }> {
  await win.loadURL(url)
  const deadline = Date.now() + timeoutMs
  let text = ''
  while (Date.now() < deadline) {
    try {
      text = (await win.webContents.executeJavaScript('document.body ? document.body.innerText : ""', true)) as string
    } catch {
      text = ''
    }
    if (text.includes(needle)) return { ok: true, text }
    await sleep(250)
  }
  return { ok: false, text }
}

async function runDiagnostic(root: string, win: BrowserWindow): Promise<void> {
  const srv = new WorkspaceDevServer({ deps: { ...defaultDevServerDeps(), createSlideWatcher: undefined }, sessionId: 'control' })
  const started = await srv.start(root)
  check('A: diagnostic server started', started.ok)
  if (!started.ok) return
  const port = srv.getState().port as number
  const id = `ctrl-${Date.now().toString(36)}`
  writeSlide(root, id, 'CONTROL-MARKER')
  await sleep(2500) // long past open-slide's own 100/150 ms watchers
  const ownWatcherCaughtIt = await virtualModuleHas(port, id)
  console.log(
    `[rescan] diagnostic (no fatiao watcher): open-slide's own watcher caught the new slide = ${ownWatcherCaughtIt}`,
  )
  if (!ownWatcherCaughtIt) {
    const body = await renderCheck(win, `http://localhost:${port}/s/${id}`, 'CONTROL-MARKER', 2500)
    console.log(`[rescan] diagnostic: /s/<id> rendered = ${body.ok} (reported F5 shape reproduced)`)
  }
  await srv.dispose()
}

async function runFix(root: string, win: BrowserWindow): Promise<void> {
  const deps = NEG
    ? { ...defaultDevServerDeps(), createSlideWatcher: undefined }
    : defaultDevServerDeps()
  if (NEG) console.log('[rescan] NEGCTL: fix watcher disabled — B must fail')
  const srv = new WorkspaceDevServer({ deps, sessionId: 'fix' })
  const started = await srv.start(root)
  check('B: fix server started', started.ok)
  if (!started.ok) return
  const port = srv.getState().port as number
  const id = `fix-${Date.now().toString(36)}`

  let leftReadyAt = 0
  let readyAgainAt = 0
  let sawReady = srv.getState().status === 'ready'
  srv.onState((s) => {
    if (s.status !== 'ready' && sawReady && leftReadyAt === 0) leftReadyAt = Date.now()
    if (s.status === 'ready' && leftReadyAt !== 0 && readyAgainAt === 0) readyAgainAt = Date.now()
    if (s.status === 'ready') sawReady = true
  })

  const writeAt = Date.now()
  writeSlide(root, id, 'FIXED-MARKER')
  const deadline = Date.now() + 20_000
  while (readyAgainAt === 0 && Date.now() < deadline) await sleep(50)

  check('B: running server restarted itself (ready → … → ready) without an app restart', readyAgainAt !== 0)
  if (readyAgainAt === 0) {
    await srv.dispose()
    return
  }
  const detectMs = leftReadyAt - writeAt
  const refreshMs = readyAgainAt - leftReadyAt
  console.log(`[rescan] detect=${detectMs}ms refresh=${refreshMs}ms total=${readyAgainAt - writeAt}ms`)

  check('B: virtual index lists the new slide after refresh', await virtualModuleHas(port, id))
  const t0 = Date.now()
  const body = await renderCheck(win, `http://localhost:${port}/s/${id}`, 'FIXED-MARKER', 15_000)
  console.log(`[rescan] render=${Date.now() - t0}ms`)
  check('B: /s/<id> renders the imported slide on the SAME app run', body.ok)
  if (!body.ok) console.log('[rescan] body was:', JSON.stringify(body.text.slice(0, 300)))
  await srv.dispose()
}

async function main(): Promise<void> {
  const { existsSync } = await import('node:fs')
  if (!existsSync(join(SRC, 'node_modules', '@open-slide', 'core', 'bin.js'))) {
    console.log(`workspaceSlideRescan.probe: SKIP — no real open-slide project at ${SRC}`)
    process.exit(2)
  }
  const root = makeProject()
  const win = new BrowserWindow({
    show: false,
    width: 1400,
    height: 900,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, backgroundThrottling: false, partition: `wsrescan:${Date.now()}` },
  })
  try {
    await runDiagnostic(root, win)
    await runFix(root, win)
  } finally {
    win.destroy()
    rmSync(root, { recursive: true, force: true })
  }
  console.log(`\nworkspaceSlideRescan.probe: ${checks - failed}/${checks} passed`)
  if (failed > 0) console.log(`workspaceSlideRescan.probe: ${failed} FAILED`)
}

app.whenReady().then(async () => {
  try {
    await main()
  } catch (err) {
    console.error('PROBE THREW', err)
    process.exit(1)
  }
  process.exit(failed > 0 ? 1 : 0)
})
app.on('window-all-closed', () => {})
