/**
 * workspaceDeckExport.probe.ts — REAL capture → measure → PPTX run for the slides-workspace export.
 *
 * This is not a selfcheck: `measureDeck` needs an Electron `BrowserWindow`, so the plain-node
 * suite can only assert structure. Run it under Electron (bundled with esbuild — Electron's node
 * cannot import `.ts`):
 *
 *   cd apps/desktop
 *   ../../node_modules/.bin/esbuild scripts/workspaceDeckExport.probe.ts \
 *     --bundle --platform=node --format=cjs --outfile=/tmp/wsprobe.cjs --external:electron
 *   timeout 180 ../../node_modules/.bin/electron --no-sandbox --disable-gpu /tmp/wsprobe.cjs
 *
 *   # live editor path (needs a running `open-slide dev`):
 *   FATIAO_WS_PROBE_URL=http://localhost:5322/s/fatiao-desktop-ai \
 *     timeout 180 ../../node_modules/.bin/electron --no-sandbox --disable-gpu /tmp/wsprobe.cjs
 *
 * Asserts:
 *   A fixture (.os-page[data-idx] standalone export): capture w/h == canvas, measure == N>1 pages
 *     each with a text block, deckToPptx produces EDITABLE text (a:t present, not image-only).
 *   B live editor ([data-osd-canvas]) when FATIAO_WS_PROBE_URL is set: same shape assertions.
 *   C legacy `.deck > section.slide` still measures (regression guard).
 *   D empty page: capture null, exportWorkspacePptx throws NO_SLIDES_MESSAGE, no file written.
 */
import { app, BrowserWindow } from 'electron'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  NO_SLIDES_MESSAGE,
  buildCapturedDeckDocument,
  buildWorkspaceCaptureScript,
  exportWorkspacePptx,
  waitForWorkspaceDeck,
  workspacePickFonts,
} from '../src/main/artifact/workspaceExport'
import { measureDeck } from '../src/main/artifact/deckMeasure'
import { inspectPptxBuffer } from '../src/main/artifact/export'

// Bundled to a temp CJS file, so `import.meta.url` no longer points at this source tree: resolve the
// fixture from the documented cwd (`apps/desktop`) or an explicit env override.
const FIXTURE = resolve(
  process.env.FATIAO_WS_PROBE_FIXTURE || join(process.cwd(), 'src', 'main', 'artifact', '__fixtures__', 'open-slide-export', 'fatiao-desktop-ai.html'),
)
const LIVE_URL = process.env.FATIAO_WS_PROBE_URL || ''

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

type DeckSource = { html: string; canvas: { w: number; h: number } }

async function captureFromUrl(url: string, loadSel: 'file' | 'url'): Promise<DeckSource | null> {
  const wc = new BrowserWindow({
    show: false,
    width: 1600,
    height: 1000,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, backgroundThrottling: false, partition: `wsprobe:${Date.now()}` },
  })
  try {
    if (loadSel === 'file') await wc.loadFile(url)
    else await wc.loadURL(url)
    // Live pages render React after load; wait for the deck DOM to settle.
    await new Promise((r) => setTimeout(r, loadSel === 'file' ? 400 : 7000))
    const raw = await wc.webContents.executeJavaScript(buildWorkspaceCaptureScript(), true)
    return buildCapturedDeckDocument(raw)
  } finally {
    wc.destroy()
  }
}

async function assertDeckSource(label: string, src: DeckSource | null, minPages: number): Promise<void> {
  check(`${label}: capture returns a source`, !!src)
  if (!src) return
  check(`${label}: canvas is 1920x1080 (${src.canvas.w}x${src.canvas.h})`, src.canvas.w === 1920 && src.canvas.h === 1080)
  const model = await measureDeck(src.html, src.canvas, workspacePickFonts, null)
  check(`${label}: measureDeck returns a model`, !!model)
  if (!model) return
  check(`${label}: model has >1 page (${model.slides.length})`, model.slides.length > 1)
  check(`${label}: expected at least ${minPages} pages`, model.slides.length >= minPages)
  const everyHasText = model.slides.every((s) => s.blocks.some((b) => b.kind !== 'image' && (b.lines?.length ?? 0) > 0))
  check(`${label}: every page carries a text block`, everyHasText)
  const pptx = await (await import('../src/main/artifact/pptxOoxml')).deckToPptx(model)
  const insp = await inspectPptxBuffer(pptx)
  check(`${label}: pptx is non-empty (${pptx.length} bytes)`, pptx.length > 0)
  check(`${label}: pptx has real text runs (texts=${insp.texts})`, insp.texts > 0)
  check(`${label}: pptx is NOT image-only`, insp.imageOnly === false)
}

async function main(): Promise<void> {
  // A) real standalone export fixture
  check('fixture exists', existsSync(FIXTURE) && statSync(FIXTURE).size > 1000)
  const fixtureSrc = await captureFromUrl(FIXTURE, 'file')
  await assertDeckSource('fixture', fixtureSrc, 3)

  // B) live open-slide editor (optional)
  if (LIVE_URL) await assertDeckSource('live', await captureFromUrl(LIVE_URL, 'url'), 1)

  // C) legacy .deck regression (inline HTML, no BrowserWindow page needed for the capture step)
  {
    const legacyHtml =
      '<!doctype html><html><head><style>.deck{width:1280px;height:720px}.slide{width:1280px;height:720px;opacity:1}</style></head>' +
      '<body><div class="deck"><section class="slide"><h1 id="t" style="font-size:72px">Legacy title</h1></section></div></body></html>'
    const model = await measureDeck(legacyHtml, { w: 1280, h: 720 }, workspacePickFonts, null)
    check('legacy: measureDeck returns a model', !!model)
    check('legacy: exactly one page', model?.slides.length === 1)
    check('legacy: page carries the title text', !!(model && model.slides[0].blocks.some((b) => (b.lines ?? []).some((l) => l.includes('Legacy title')))))
  }

  // D) empty page: capture null + export rejects (never a blank pptx). The export now WAITS for
  //    the mount first, so a page that never mounts fails with the bounded wait copy.
  {
    const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, javascript: true, partition: `wsprobe-empty:${Date.now()}` } })
    try {
      await win.loadURL('about:blank')
      const raw = await win.webContents.executeJavaScript(buildWorkspaceCaptureScript(), true)
      check('empty: capture returns null', buildCapturedDeckDocument(raw) === null)
    } finally {
      win.destroy()
    }
    let message = ''
    const wc = { executeJavaScript: async () => null }
    try {
      await exportWorkspacePptx(wc, { waitMs: 120, pollMs: 20 })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    check('empty: exportWorkspacePptx rejects', message !== '')
    check('empty: rejection is the bounded WAIT copy (not an instant "nothing to export")', /等待 \d+ 秒/.test(message) && message.includes('幻灯片容器'))
    check('empty: the old NO_SLIDES_MESSAGE is not used for a mounted-less page', message !== NO_SLIDES_MESSAGE)
  }

  // E) FIRST-EXPORT RACE (real Electron): a workspace page whose `.os-stage`/`.os-page` mount only
  //    AFTER a 1200 ms delay. Navigate → click Export immediately: the fix must WAIT for the
  //    container and still produce an editable 3-page pptx on the FIRST attempt (the packaged-app
  //    bug was an immediate capture that found no page and reported "nothing to export").
  {
    const delayedHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
.os-stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}
.os-frame{width:1920px;height:1080px;flex-shrink:0;background:#101418;color:#f5f3ec;position:relative;overflow:hidden}
.os-page{position:absolute;inset:0;padding:80px}
.os-page[hidden]{display:none!important}
</style></head><body><div id="root"></div><script>
setTimeout(function(){
  document.getElementById('root').innerHTML =
    "<div class='os-stage'><div class='os-frame' data-osd-canvas>" +
    "<div class='os-page' data-idx='0'><h1 style='font-size:120px'>Race page one</h1></div>" +
    "<div class='os-page' data-idx='1' hidden><h1 style='font-size:120px'>Race page two</h1></div>" +
    "<div class='os-page' data-idx='2' hidden><h1 style='font-size:120px'>Race page three</h1></div>" +
    "</div></div>";
}, 1200);
</script></body></html>`
    const htmlPath = join(tmpdir(), `ws-race-${process.pid}.html`)
    writeFileSync(htmlPath, delayedHtml, 'utf-8')
    const loadDelayed = async (): Promise<BrowserWindow> => {
      const w = new BrowserWindow({ show: false, offscreen: true, webPreferences: { sandbox: true, contextIsolation: true, javascript: true, backgroundThrottling: false, partition: `wsprobe-race:${Date.now()}:${Math.round(Math.random() * 1e6)}` } })
      await w.loadFile(htmlPath)
      return w
    }

    // E1) the EXPORT itself must wait (no pre-wait in the probe): it is called 0 ms after load.
    const w1 = await loadDelayed()
    try {
      const early = await w1.webContents.executeJavaScript(buildWorkspaceCaptureScript(), true)
      check('race: immediate capture is unavailable before the mount (the reported bug)', buildCapturedDeckDocument(early) === null)
      const t0 = Date.now()
      const pptx = await exportWorkspacePptx(w1.webContents, { waitMs: 8000, pollMs: 100 })
      const exportElapsed = Date.now() - t0
      const insp = await inspectPptxBuffer(pptx)
      console.log(`[race] FIRST export: exportElapsed=${exportElapsed}ms bytes=${pptx.length} pages=${insp.pages} texts=${insp.texts} imageOnly=${insp.imageOnly}`)
      check(`race: export itself waited at least the mount delay (got ${exportElapsed}ms)`, exportElapsed >= 900)
      check('race: first export produced bytes', pptx.length > 0)
      check(`race: first export has 3 pages (got ${insp.pages})`, insp.pages === 3)
      check('race: first export is editable text (not image-only)', insp.texts > 0 && insp.imageOnly === false)
    } finally {
      w1.destroy()
    }

    // E2) the readiness wait, for the real numbers (waitedMs / first / final / samples).
    const w2 = await loadDelayed()
    try {
      const stats = await waitForWorkspaceDeck(w2.webContents, { timeoutMs: 8000, pollMs: 100 })
      console.log(`[race] wait: waitedMs=${stats.waitedMs} firstPages=${stats.firstPages} finalPages=${stats.pages} samples=${stats.samples}`)
      check(`race: wait saw 0 pages first (got ${stats.firstPages})`, stats.firstPages === 0)
      check(`race: wait resolved with 3 pages (got ${stats.pages})`, stats.pages === 3)
      check(`race: waited at least the mount delay (got ${stats.waitedMs}ms)`, stats.waitedMs >= 900)
    } finally {
      w2.destroy()
    }
  }

  console.log(`\nworkspaceDeckExport.probe: ${checks - failed}/${checks} passed`)
  if (failed > 0) console.log(`workspaceDeckExport.probe: ${failed} FAILED`)
  else console.log('workspaceDeckExport.probe: ALL PASSED')
  // Electron does not honour `process.exitCode` on quit; exit explicitly so a red probe is a
  // non-zero exit for whoever runs it.
  process.exit(failed > 0 ? 1 : 0)
}

app.whenReady().then(async () => {
  try {
    await main()
  } catch (err) {
    console.error('PROBE THREW', err)
    // Electron does not honour `process.exitCode` on quit; a thrown probe must be non-zero.
    process.exit(1)
  }
  app.quit()
})
app.on('window-all-closed', () => {})
