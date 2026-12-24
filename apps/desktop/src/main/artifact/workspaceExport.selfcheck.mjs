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
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'
installTsHooks()

const mod = await import('./workspaceExport.ts')
const {
  NO_SLIDES_MESSAGE,
  DECK_WAIT_MS,
  WORKSPACE_CAPTURE_JS,
  WORKSPACE_READY_JS,
  WORKSPACE_LOADING_PROBE_JS,
  WORKSPACE_WAKE_JS,
  LOADING_ASSETS_DIAG_THRESHOLD_MS,
  buildWorkspaceLoadingProbeScript,
  buildWorkspaceWakeScript,
  deckLoadingTimeoutMessage,
  buildCapturedDeckDocument,
  buildWorkspaceCaptureScript,
  buildWorkspaceReadyScript,
  captureWorkspaceDeckHtml,
  collectDataUrlMedia,
  decodeDataUrlMedia,
  deckWaitTimeoutMessage,
  exportWorkspacePdf,
  exportWorkspacePptx,
  resolveDeckWaitMs,
  waitForWorkspaceDeck,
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

  // `null wc` has nothing to wait for → immediate NO_SLIDES_MESSAGE.
  {
    let message = ''
    try {
      await exportWorkspacePptx(null, { waitMs: 40, pollMs: 10 })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    check('exportWorkspacePptx REJECTS on null wc', message === NO_SLIDES_MESSAGE)
  }

  // A page that stays empty/throwing is now a bounded WAIT, not an instant "nothing to export":
  // the copy must say how long we waited (the first-export race fix).
  for (const [label, wc] of [
    ['no-slide page', fakeWc(null)],
    ['throwing page', fakeWc(new Error('gone'))],
  ]) {
    let message = ''
    const t0 = Date.now()
    try {
      await exportWorkspacePptx(wc, { waitMs: 40, pollMs: 10 })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    check(`exportWorkspacePptx REJECTS on ${label}`, message !== '')
    check(`exportWorkspacePptx wait timeout names the reason (${label})`, /等待 \d+ 秒/.test(message) && message.includes('幻灯片容器'))
    check(`exportWorkspacePptx actually waited before giving up (${label})`, Date.now() - t0 >= 30)
  }
  let pdfMessage = ''
  try {
    await exportWorkspacePdf(fakeWc(null), { waitMs: 40, pollMs: 10 })
  } catch (err) {
    pdfMessage = err instanceof Error ? err.message : String(err)
  }
  check('exportWorkspacePdf REJECTS on a no-slide page', pdfMessage !== '')
  check('exportWorkspacePdf wait timeout names the reason', /等待 \d+ 秒/.test(pdfMessage) && pdfMessage.includes('幻灯片容器'))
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

// ── 4b) bounded wait for the SPA mount (the first-export race) ───────────────
// The workspace tab navigates to /s/<id>; open-slide compiles + mounts its React route AFTER
// the navigation resolves, so a single immediate capture used to see no page container and
// report "nothing to export". `waitForWorkspaceDeck` is the fix; these checks pin BOTH halves:
// the wait works, and the export entry points actually use it.
{
  check('ready script counts .os-page[data-idx]', WORKSPACE_READY_JS.includes('.os-page[data-idx]'))
  check('ready script counts live [data-osd-canvas]', WORKSPACE_READY_JS.includes('[data-osd-canvas]'))
  check('ready script falls back to section.slide', WORKSPACE_READY_JS.includes('section.slide'))
  check('ready script reads the legacy .deck root', WORKSPACE_READY_JS.includes("document.querySelector('.deck')"))
  check('ready script never throws (0 pages on error)', WORKSPACE_READY_JS.includes('catch(e){return JSON.stringify({pages:0})}'))
  check('buildWorkspaceReadyScript returns the probe', buildWorkspaceReadyScript() === WORKSPACE_READY_JS)

  // Fake wc whose page mount is delayed `mountAfter` readiness polls. The capture call answers
  // `null` until the mount — exactly what the real page does while React bootstraps.
  const timedWc = ({
    mountAfter = 0,
    pages = 3,
    raw = JSON.stringify({ html: DECK_HTML, css: LIVE_CSS, w: 1920, h: 1080 }),
  } = {}) => {
    let polls = 0
    return {
      polls: () => polls,
      async executeJavaScript(code) {
        if (code === WORKSPACE_READY_JS) {
          polls++
          return JSON.stringify({ pages: polls > mountAfter ? pages : 0 })
        }
        return polls > mountAfter ? raw : null
      },
    }
  }

  // POSITIVE: the container appears only after 2 polls; the wait must resolve and capture succeed.
  // If the wait is removed/reverted, this fixture yields a `null` capture (the old race).
  const delayed = timedWc({ mountAfter: 2, pages: 3 })
  const stats = await waitForWorkspaceDeck(delayed, { timeoutMs: 1000, pollMs: 10 })
  check(`wait: resolves once pages appear (got ${stats.pages})`, stats.pages === 3)
  check(`wait: records a real waited time (got ${stats.waitedMs}ms)`, stats.waitedMs > 0)
  check(`wait: first sample saw 0 pages (got ${stats.firstPages})`, stats.firstPages === 0)
  check(`wait: polled at least 3 times (got ${stats.samples})`, stats.samples >= 3)
  check('wait: capture succeeds after the delayed mount', (await captureWorkspaceDeckHtml(delayed)) !== null)

  // POSITIVE (stability): a partial mount (1 page) must NOT satisfy the wait — open-slide paints
  // its gallery incrementally. If the wait is reverted to "return on the first non-zero sample",
  // this sees 1 page and goes red.
  const ramping = (() => {
    let polls = 0
    return {
      async executeJavaScript(code) {
        if (code === WORKSPACE_READY_JS) {
          polls++
          const n = polls === 1 ? 0 : polls === 2 ? 1 : 3
          return JSON.stringify({ pages: n })
        }
        return polls >= 3 ? JSON.stringify({ html: DECK_HTML, css: LIVE_CSS, w: 1920, h: 1080 }) : null
      },
    }
  })()
  const ramped = await waitForWorkspaceDeck(ramping, { timeoutMs: 1000, pollMs: 10 })
  check(`wait: ignores a partial mount and waits for a stable count (got ${ramped.pages})`, ramped.pages === 3)

  // NEGATIVE (the reverted behavior): sampling immediately on the same not-yet-mounted page is
  // null — this is the first-export bug. `exportWorkspace*` must never take this path.
  const notYet = timedWc({ mountAfter: 2, pages: 3 })
  check('negative: immediate capture before the mount is null (the race)', (await captureWorkspaceDeckHtml(notYet)) === null)

  // NEGATIVE: a page that never mounts times out with the "waited N seconds" copy, not a hang.
  const never = timedWc({ mountAfter: Infinity })
  let timeoutMessage = ''
  const t0 = Date.now()
  try {
    await waitForWorkspaceDeck(never, { timeoutMs: 60, pollMs: 10 })
  } catch (err) {
    timeoutMessage = err instanceof Error ? err.message : String(err)
  }
  check('wait: times out when no container mounts', /等待 \d+ 秒/.test(timeoutMessage))
  check('wait: timeout copy names the slide container', timeoutMessage.includes('幻灯片容器'))
  check(`wait: timeout is bounded (~60ms, got ${Date.now() - t0}ms)`, Date.now() - t0 < 2000)
  check('wait: deckWaitTimeoutMessage rounds up to at least 1s', deckWaitTimeoutMessage(10).includes('等待 1 秒'))

  // `timeoutMs: 0` = one sample, no wait; an already-mounted page must still succeed.
  const already = timedWc({ mountAfter: 0, pages: 2 })
  const now = await waitForWorkspaceDeck(already, { timeoutMs: 0 })
  check('wait: timeoutMs=0 accepts an already-mounted page', now.pages === 2 && now.samples === 1)
  // And a not-mounted page with timeoutMs=0 fails fast (no spin).
  let fastMessage = ''
  try {
    await waitForWorkspaceDeck(timedWc({ mountAfter: 1 }), { timeoutMs: 0 })
  } catch (err) {
    fastMessage = err instanceof Error ? err.message : String(err)
  }
  check('wait: timeoutMs=0 still times out on a bare page', /等待 \d+ 秒/.test(fastMessage))

  // SOURCE-SHAPE guard: BOTH export entry points must wait before capturing. This is what turns
  // red if the wait is dropped from the callers while `waitForWorkspaceDeck` stays in the module.
  const source = readFileSync(new URL('./workspaceExport.ts', import.meta.url), 'utf8')
  check('exportWorkspacePptx calls waitForWorkspaceDeck', /exportWorkspacePptx[\s\S]*?waitForWorkspaceDeck\(/.test(source))
  check('exportWorkspacePdf calls waitForWorkspaceDeck', /exportWorkspacePdf[\s\S]*?waitForWorkspaceDeck\(/.test(source))

  // env override validation.
  check('resolveDeckWaitMs default = DECK_WAIT_MS', resolveDeckWaitMs({}) === DECK_WAIT_MS)
  check('resolveDeckWaitMs honours the env override', resolveDeckWaitMs({ FATIAO_WS_EXPORT_WAIT_MS: '1500' }) === 1500)
  check('resolveDeckWaitMs accepts 0 (sample once)', resolveDeckWaitMs({ FATIAO_WS_EXPORT_WAIT_MS: '0' }) === 0)
  check('resolveDeckWaitMs rejects garbage', resolveDeckWaitMs({ FATIAO_WS_EXPORT_WAIT_MS: 'soon' }) === DECK_WAIT_MS)
}

// ── 4c) LOADING ASSETS deadlock diagnostics + rAF fallback injection ────────
// open-slide's SlidePreloadLayer mounts pages strictly inside rAF and has no
// timeout; a throttled/hidden WebContentsView stays on LOADING ASSETS forever.
// The export wait must (1) ensure the rAF fallback is installed, (2) detect the
// loading screen with 0 canvases, (3) wake once past the threshold and
// (4) surface a clear LOADING ASSETS diagnostic on timeout.
{
  const localeMod = await import('../workspace/locale.ts')
  const fallbackScript = localeMod.buildWorkspaceRafFallbackScript()

  check('loading probe counts [data-osd-canvas]', WORKSPACE_LOADING_PROBE_JS.includes('[data-osd-canvas]'))
  check('loading probe counts .os-page[data-idx]', WORKSPACE_LOADING_PROBE_JS.includes('.os-page[data-idx]'))
  check('loading probe counts section.slide', WORKSPACE_LOADING_PROBE_JS.includes('section.slide'))
  check('loading probe detects LOADING ASSETS', WORKSPACE_LOADING_PROBE_JS.includes('loading\\s*assets') && WORKSPACE_LOADING_PROBE_JS.includes('i.test(text)'))
  check('loading probe never throws', WORKSPACE_LOADING_PROBE_JS.includes('catch(e){return JSON.stringify({loading:false'))
  check('buildWorkspaceLoadingProbeScript returns the probe', buildWorkspaceLoadingProbeScript() === WORKSPACE_LOADING_PROBE_JS)
  check('wake script dispatches a resize', WORKSPACE_WAKE_JS.includes("dispatchEvent(new Event('resize'))"))
  check('wake script requests one rAF tick', WORKSPACE_WAKE_JS.includes('requestAnimationFrame(function(){})'))
  check('buildWorkspaceWakeScript returns the wake script', buildWorkspaceWakeScript() === WORKSPACE_WAKE_JS)
  check('loading threshold is the safe 5s bound', LOADING_ASSETS_DIAG_THRESHOLD_MS === 5_000)
  check('rAF fallback script is Electron-free/plain-node evaluable', fallbackScript.includes('__fatiaoRafFallback'))
  check(
    'loading timeout copy carries waited seconds + LOADING ASSETS diagnostic',
    /等待 \d+ 秒/.test(deckLoadingTimeoutMessage(5_000)) &&
      deckLoadingTimeoutMessage(5_000).includes('LOADING ASSETS') &&
      deckLoadingTimeoutMessage(5_000).includes('幻灯片容器'),
  )

  const loadingWc = ({ resolveOnWake = false } = {}) => {
    const state = { fallbackCalls: 0, wakeCalls: 0, woken: false }
    return {
      state,
      async executeJavaScript(code) {
        if (code === fallbackScript) {
          state.fallbackCalls++
          return true
        }
        if (code === WORKSPACE_WAKE_JS) {
          state.wakeCalls++
          state.woken = true
          return null
        }
        if (code === WORKSPACE_READY_JS) {
          const pages = resolveOnWake && state.woken ? 2 : 0
          return JSON.stringify({ pages })
        }
        if (code === WORKSPACE_LOADING_PROBE_JS) {
          return JSON.stringify({ loading: true, canvases: 0, osPages: 0, sections: 0 })
        }
        return null
      },
    }
  }

  // Stuck on LOADING ASSETS through the deadline → diagnostic message + wake attempt.
  {
    const wc = loadingWc({ resolveOnWake: false })
    let errMsg = ''
    try {
      await waitForWorkspaceDeck(wc, { timeoutMs: 80, pollMs: 10, loadingThresholdMs: 20 })
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err)
    }
    check('loading wait: ensures the rAF fallback is injected', wc.state.fallbackCalls >= 1)
    check('loading wait: injects fallback again once loading is observed', wc.state.fallbackCalls >= 2)
    check('loading wait: attempts one gentle wake past the threshold', wc.state.wakeCalls === 1)
    check('loading wait: timeout message carries the LOADING ASSETS diagnostic', errMsg.includes('LOADING ASSETS'))
    check('loading wait: timeout message still names waited seconds + container', /等待 \d+ 秒/.test(errMsg) && errMsg.includes('幻灯片容器'))
  }

  // Wake resolves the deadlock → wait succeeds, no false timeout.
  {
    const wc = loadingWc({ resolveOnWake: true })
    const stats = await waitForWorkspaceDeck(wc, { timeoutMs: 500, pollMs: 10, loadingThresholdMs: 0 })
    check('loading wait: resolves once the wake drains the preload layer', stats.pages === 2)
    check('loading wait: wake called exactly once', wc.state.wakeCalls === 1)
  }

  // Negative control: a non-loading empty page keeps the generic timeout copy.
  {
    const wc = {
      async executeJavaScript(code) {
        if (code === WORKSPACE_LOADING_PROBE_JS) {
          return JSON.stringify({ loading: false, canvases: 0, osPages: 0, sections: 0 })
        }
        if (code === WORKSPACE_READY_JS) return JSON.stringify({ pages: 0 })
        return null
      },
    }
    let errMsg = ''
    try {
      await waitForWorkspaceDeck(wc, { timeoutMs: 40, pollMs: 10 })
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err)
    }
    check('negative: empty non-loading page does not claim LOADING ASSETS', errMsg !== '' && !errMsg.includes('LOADING ASSETS'))
  }

  const exportSrc = readFileSync(new URL('./workspaceExport.ts', import.meta.url), 'utf8')
  check('workspaceExport imports the rAF fallback script (no Electron import)', exportSrc.includes("from '../workspace/locale'"))
  check('workspaceExport source has no top-level electron import', !/^import[^\n]*from ['"]electron['"]/m.test(exportSrc))
  check('workspaceExport injects the rAF fallback during the wait', exportSrc.includes('buildWorkspaceRafFallbackScript()'))
  check('workspaceExport runs the loading diagnostic probe', exportSrc.includes('WORKSPACE_LOADING_PROBE_JS'))
  check('workspaceExport attempts the wake script', exportSrc.includes('WORKSPACE_WAKE_JS'))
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
