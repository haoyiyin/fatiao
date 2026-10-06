#!/usr/bin/env node
/**
 * workspaceExport.selfcheck.mjs — Lane L6b gate.
 *
 * Run:
 *   node apps/desktop/src/main/artifact/workspaceExport.selfcheck.mjs
 *   FATIAO_L6B_NEGCTL=1 node apps/desktop/src/main/artifact/workspaceExport.selfcheck.mjs   # must exit 1
 *
 * Plain node + typeless ESM. `workspaceExport.ts` imports only node builtins + types at module
 * scope (every Electron-heavy module is a dynamic import INSIDE a function), so the pure half is
 * provable here with an injected FAKE `webContents`:
 *   - the in-page capture script asks for `document.styleSheets` (`cssRules`) — the Vite-dev CSS
 *     trap (dev styles are JS-injected, `outerHTML` alone carries none of them);
 *   - the capture result really inlines that CSS into the snapshot the measurer receives;
 *   - "no page / no slide" ⇒ `null` AND `exportWorkspacePptx` REJECTS (never a blank pptx);
 *   - `collectDataUrlMedia` rewrites image refs to the writer's `<sha1>.<ext>` shape.
 *
 * NOT covered here (needs Electron): `measureDeck` / `deckToPptx` / the PDF path. Those run in
 * `apps/desktop/scripts/workspaceDeckExport.probe.ts` against a real open-slide HTML fixture
 * (`__fixtures__/open-slide-export/`), which asserts the capture returns 1920x1080, the measure
 * yields N>1 pages with text, and the pptx is editable (not image-only).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const mod = await import('./workspaceExport.ts')
const {
  NO_SLIDES_MESSAGE,
  WORKSPACE_CAPTURE_JS,
  buildCapturedDeckDocument,
  buildWorkspaceCaptureScript,
  captureWorkspaceDeckHtml,
  collectDataUrlMedia,
  decodeDataUrlMedia,
  exportWorkspacePdf,
  exportWorkspacePptx,
  workspacePickFonts,
} = mod

const NEG = process.env.FATIAO_L6B_NEGCTL ?? ''
let failed = 0
let checks = 0
function check(label, cond) {
  checks++
  const ok = NEG === '1' ? !cond : cond
  if (ok) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const DECK_HTML = '<div class="deck"><section class="slide"><h1>Hi</h1></section></div>'
const LIVE_CSS = '.deck{width:1920px;background:#111}.slide h1{font-size:96px;color:#eee}'

/** Fake `webContents`: the page returns whatever the test hands it. */
function fakeWc(raw) {
  return {
    calls: [],
    async executeJavaScript(code) {
      this.calls.push(code)
      if (raw instanceof Error) throw raw
      return raw
    },
  }
}

function fakeWcJson(over) {
  return fakeWc(JSON.stringify({ html: DECK_HTML, css: LIVE_CSS, w: 1920, h: 1080, ...over }))
}

// ── 1) capture script recognises every page shape ──────────────────────────
{
  check('capture script reads document.styleSheets', WORKSPACE_CAPTURE_JS.includes('document.styleSheets'))
  check('capture script reads cssRules', WORKSPACE_CAPTURE_JS.includes('cssRules'))
  check('capture script reads the legacy .deck root', WORKSPACE_CAPTURE_JS.includes("document.querySelector('.deck')"))
  check('capture script reads legacy section.slide pages', WORKSPACE_CAPTURE_JS.includes('section.slide'))
  check('capture script reads open-slide .os-stage', WORKSPACE_CAPTURE_JS.includes("document.querySelector('.os-stage')"))
  check('capture script reads open-slide .os-page[data-idx]', WORKSPACE_CAPTURE_JS.includes('.os-page[data-idx]'))
  check('capture script reads live [data-osd-canvas]', WORKSPACE_CAPTURE_JS.includes('[data-osd-canvas]'))
  check('capture script uses unscaled offset sizes', WORKSPACE_CAPTURE_JS.includes('offsetWidth'))
  check('capture script reports the canvas box', /w=Math\.round\(r\.width/.test(WORKSPACE_CAPTURE_JS))
  check(
    'capture script does NOT blindly dump document.documentElement.outerHTML',
    !WORKSPACE_CAPTURE_JS.includes('documentElement.outerHTML'),
  )
  const s2 = buildWorkspaceCaptureScript(2)
  check('slideIndex=2 script binds IDX=2', s2.includes('var IDX=2'))
  check('slideIndex script indexes section.slide by IDX', s2.includes('sections[IDX]'))
  check('whole-deck script has no index slice (IDX=null)', WORKSPACE_CAPTURE_JS.includes('var IDX=null'))
  check('negative: index -1 falls back to whole deck (IDX=null)', buildWorkspaceCaptureScript(-1).includes('var IDX=null'))
}

// ── 2) capture: CSS from the live page IS inlined ───────────────────────────
{
  const wc = fakeWcJson()
  const src = await captureWorkspaceDeckHtml(wc)
  check('capture returns a source', src !== null)
  check('capture canvas = measured box', JSON.stringify(src?.canvas) === JSON.stringify({ w: 1920, h: 1080 }))
  check('capture html inlines the live CSS', !!src && src.html.includes(LIVE_CSS))
  check('capture html carries the deck markup', !!src && src.html.includes('<section class="slide">'))
  check('capture wraps CSS in a dedicated style tag', !!src && src.html.includes('<style data-fatiao-workspace-capture>'))
  check('capture ran the capture script in the page', wc.calls.length === 1 && wc.calls[0] === WORKSPACE_CAPTURE_JS)
  check('negative: a capture without the CSS would NOT contain it', !DECK_HTML.includes(LIVE_CSS))
  // `</style>` in captured CSS must not close the injected tag early.
  const evil = buildCapturedDeckDocument(JSON.stringify({ html: DECK_HTML, css: '</style><script>x</script>', w: 10, h: 10 }))
  check('captured CSS cannot close the injected style tag', !!evil && !evil.html.includes('</style><script>'))
}

// ── 3) "nothing to export" ⇒ null + REJECT (never a blank pptx) ─────────────
{
  check('null page ⇒ capture null', (await captureWorkspaceDeckHtml(fakeWc(null))) === null)
  check('empty string ⇒ capture null', (await captureWorkspaceDeckHtml(fakeWc(''))) === null)
  check('non-JSON ⇒ capture null', (await captureWorkspaceDeckHtml(fakeWc('<<not json>>'))) === null)
  check('no html field ⇒ capture null', (await captureWorkspaceDeckHtml(fakeWcJson({ html: '' }))) === null)
  check('zero canvas ⇒ capture null', (await captureWorkspaceDeckHtml(fakeWcJson({ w: 0 }))) === null)
  check('executeJavaScript throw ⇒ capture null', (await captureWorkspaceDeckHtml(fakeWc(new Error('gone')))) === null)
  check('missing wc ⇒ capture null', (await captureWorkspaceDeckHtml(null)) === null)
  check('negative: a valid capture is NOT null', (await captureWorkspaceDeckHtml(fakeWcJson())) !== null)

  check('buildCapturedDeckDocument(null) ⇒ null', buildCapturedDeckDocument(null) === null)
  check('buildCapturedDeckDocument(42) ⇒ null', buildCapturedDeckDocument(42) === null)

  for (const [label, wc] of [
    ['null wc', null],
    ['no-slide page', fakeWc(null)],
    ['throwing page', fakeWc(new Error('gone'))],
  ]) {
    let message = ''
    try {
      await exportWorkspacePptx(wc)
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    check(`exportWorkspacePptx REJECTS on ${label}`, message !== '')
    check(`exportWorkspacePptx rejection names the reason (${label})`, /nothing to export/i.test(message))
  }
  let pdfMessage = ''
  try {
    await exportWorkspacePdf(fakeWc(null))
  } catch (err) {
    pdfMessage = err instanceof Error ? err.message : String(err)
  }
  check('exportWorkspacePdf REJECTS on a no-slide page', pdfMessage !== '')
  check('NO_SLIDES_MESSAGE is the thrown reason', pdfMessage === NO_SLIDES_MESSAGE)
}

// ── 4) fonts + media rewrites (pure) ───────────────────────────────────────
{
  check('font stack first family wins', workspacePickFonts('"Inter", sans-serif').latin === 'Inter')
  check('font stack CJK fallback pinned', workspacePickFonts('"Inter", sans-serif').ea === 'Microsoft YaHei')
  check('empty font stack ⇒ Segoe UI', workspacePickFonts('').latin === 'Segoe UI')
  check('negative: font mapper does not echo the whole stack', workspacePickFonts('A, B').latin !== 'A, B')

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf-8')
  const model = {
    version: 2,
    width: 1280,
    height: 720,
    slides: [
      {
        bg: '#111111',
        fg: '#ffffff',
        blocks: [
          {
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            lines: [],
            kind: 'image',
            mediaRef: `data:image/png;base64,${png.toString('base64')}`,
          },
          {
            x: 10,
            y: 0,
            w: 10,
            h: 10,
            lines: [],
            kind: 'image',
            mediaRef: 'graphic-0-0',
          },
          {
            x: 20,
            y: 0,
            w: 10,
            h: 10,
            lines: [],
            kind: 'image',
            mediaRef: `data:image/svg+xml,${encodeURIComponent(svg.toString('utf-8'))}`,
          },
          { x: 30, y: 0, w: 10, h: 10, lines: ['hello'], kind: 'text' },
        ],
      },
    ],
  }
  const media = collectDataUrlMedia(model)
  const blocks = model.slides[0].blocks
  check('data-URL image ref rewritten to <sha1>.png', /^[0-9a-f]{40}\.png$/.test(blocks[0].mediaRef))
  check('rewritten ref is registered in the media map', media.has(blocks[0].mediaRef))
  check('registered bytes round-trip', Buffer.compare(media.get(blocks[0].mediaRef), png) === 0)
  check('non-data ref (vector graphic) left untouched', blocks[1].mediaRef === 'graphic-0-0')
  check('svg data URL ⇒ .svg ref', /^[0-9a-f]{40}\.svg$/.test(blocks[2].mediaRef))
  check('text block untouched', blocks[3].mediaRef === undefined)
  check('percent-encoded data URL decodes', decodeDataUrlMedia('data:text/plain,hello%20world')?.toString('utf-8') === 'hello world')
  check('decodeDataUrlMedia rejects non-data refs', decodeDataUrlMedia('graphic-0-0') === null)
  const plain = collectDataUrlMedia({
    version: 2,
    width: 10,
    height: 10,
    slides: [
      { bg: '#000000', fg: '#ffffff', blocks: [{ x: 0, y: 0, w: 1, h: 1, lines: [], kind: 'image', mediaRef: 'data:text/plain,x' }] },
    ],
  })
  check('non-image mime falls back to .png ref (still rewritten, never dropped)', plain.size === 1 && /^[0-9a-f]{40}\.png$/.test([...plain.keys()][0]))
}

// ── 5) the channel name is spelled out in TWO places (protocol.ts is frozen) ──
// `workspace:export` is not in the frozen `WORKSPACE_CHANNELS` table, so main + preload carry the
// literal. This guard is the only thing stopping the two sides from drifting apart.
{
  const read = (rel) => {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8')
    } catch {
      return ''
    }
  }
  const mainSrc = read('../workspace/ipc.ts')
  const preloadSrc = read('../../preload/index.ts')
  const envSrc = read('../../renderer/src/env.d.ts')
  check('main registers the workspace:export channel', mainSrc.includes("'workspace:export'"))
  check('preload invokes the same literal channel', preloadSrc.includes("'workspace:export'"))
  check(
    'preload exposes workspace.export',
    /export:\s*\(p:\s*\{ sessionId: string; root: string; format/.test(preloadSrc),
  )
  check(
    'env.d.ts types workspace.export',
    /export:\s*\(p:\s*\{ sessionId: string; root: string; format/.test(envSrc),
  )
  check('negative: neither side uses a second spelling', !preloadSrc.includes('"workspace:export"'))
}

// ── 6) the real open-slide export fixture is what the selectors expect ──────
// Fixture provenance: `__fixtures__/open-slide-export/SOURCE.md` (a real standalone HTML export of
// the 3-page deck the packaged-app E2E produced). The plain-node half can only assert its shape;
// the real capture→measure→pptx run needs Electron (see the probe note below).
{
  const fixture = readFileSync(new URL('./__fixtures__/open-slide-export/fatiao-desktop-ai.html', import.meta.url), 'utf8')
  check('fixture is a real open-slide standalone export (.os-stage)', fixture.includes('class="os-stage"'))
  check('fixture has an .os-frame canvas', fixture.includes('class="os-frame"') && fixture.includes('data-osd-canvas'))
  const pages = fixture.match(/class="os-page" data-idx="\d+"/g) || []
  check('fixture carries >1 open-slide pages', pages.length > 1)
  check(
    'fixture pages are ordered by data-idx',
    pages.slice(0, 3).join('|') ===
      'class="os-page" data-idx="0"|class="os-page" data-idx="1"|class="os-page" data-idx="2"',
  )
  check('fixture has NO legacy .deck/section.slide markup', !fixture.includes('class="deck"') && !fixture.includes('class="slide"'))
  check('fixture CSS declares the 1920x1080 frame', /\.os-frame\s*\{[^}]*width:\s*1920px/.test(fixture) && /\.os-frame\s*\{[^}]*height:\s*1080px/.test(fixture))
}

if (process.versions.electron) {
  // Only reachable when this file is run by Electron; the default run is plain node.
  console.log('NOTE: running under Electron — the browser end-to-end is asserted by workspaceDeckExport.probe.ts.')
} else {
  console.log('SKIP: capture/measure/pptx end-to-end on the fixture needs Electron (see scripts/workspaceDeckExport.probe.ts)')
}

console.log(`\nworkspaceExport.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`workspaceExport.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('workspaceExport.selfcheck: ALL PASSED')
