/**
 * workspaceExport.ts — Lane L6b: export the LIVE slides-workspace page to PPTX / PDF.
 *
 * The workspace page lives in a `WebContentsView` (dev server, `http://127.0.0.1:<port>`),
 * so there is no artifact document to hand to `export.ts`. The measurement + writer stack
 * is still the only one that produces a real (editable) pptx, so this module REDIRECTS the
 * measurement source instead of forking a renderer:
 *
 *   live wc --(executeJavaScript)--> HTML snapshot (+ inlined stylesheets)
 *          --(deckMeasure.measureDeck)--> DeckModel --(pptxOoxml.deckToPptx)--> .pptx
 *          --(pdf/generate.ensureHtmlPdfGenerated, format:'deck')--> .pdf
 *
 * Both `deckMeasure.ts` (measure-from-HTML) and `pptxOoxml.ts` (DeckModel -> pptx) are kept
 * and reused unchanged (R1: B/D).
 *
 * ⚠️ THE VITE-DEV GOTCHA: in dev the CSS is injected by JS, so `element.outerHTML` carries NO
 * styles for it. Capturing only `outerHTML` measures the page with the browser's default
 * stylesheet and every box lands in the wrong place. `buildWorkspaceCaptureScript` therefore
 * concatenates `document.styleSheets`' `cssRules[].cssText` into one `<style>` and splices it
 * into the snapshot. Chromium serialises `url(...)` in CSSOM as ABSOLUTE, which is what makes
 * the snapshot re-renderable from a temp file (dev-server fonts/backgrounds still resolve).
 *
 * Plain-node importable on purpose: only node builtins + types at module scope, everything
 * Electron-heavy is a dynamic import inside the functions. `workspaceExport.selfcheck.mjs`
 * exercises `buildCapturedDeckDocument` / `collectDataUrlMedia` / `workspacePickFonts` and the
 * "no page ⇒ throw, never a blank pptx" contract without a browser.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DeckModel } from '@fatiao/shared'
import { buildWorkspaceRafFallbackScript } from '../workspace/locale'

export type WorkspaceDeckSource = { html: string; canvas: { w: number; h: number } }

/** The minimum of a `WebContentsView`'s `webContents` this module needs (fake-able in tests). */
export type WorkspaceExportWc = { executeJavaScript: (code: string) => Promise<unknown> }

export type WorkspaceExportOpts = {
  /** Export ONE slide instead of the whole deck (0-based, same order as `section.slide`). */
  slideIndex?: number
  artifactId?: string
  /** Upper bound for the "wait until the page mounts a slide container" step (ms, 0 = sample once). */
  waitMs?: number
  /** Poll interval for that wait (ms). */
  pollMs?: number
}

/** Error message used for every "there is nothing to export" path (thrown, never a blank file). */
export const NO_SLIDES_MESSAGE = 'No slides found on the workspace page — nothing to export.'

/**
 * How long to wait for the workspace SPA to mount a page container before giving up.
 *
 * The first `Export` click can land while open-slide is still booting its route (dev server
 * compile + React mount), so a single immediate capture sees no `.os-page` / `[data-osd-canvas]`
 * and reported "nothing to export" (real-machine E2E, 2026-10-07). This is the bound for the wait;
 * it is separate from the export render bound (`withExportTimeout`) and runs inside it.
 */
export const DECK_WAIT_MS = 20_000
/** Poll interval for the mount wait (see {@link DECK_WAIT_MS}). */
export const DECK_POLL_MS = 200

/** `FATIAO_WS_EXPORT_WAIT_MS` overrides the wait bound (whole ms; `0` = one sample, no wait). */
export function resolveDeckWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.FATIAO_WS_EXPORT_WAIT_MS ?? '').trim()
  if (raw === '') return DECK_WAIT_MS
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) return DECK_WAIT_MS
  return Math.min(n, 600_000)
}

/** User-facing (main-process messages are zh) copy for a mount wait that timed out. */
export function deckWaitTimeoutMessage(waitedMs: number): string {
  const secs = Math.max(1, Math.round(Math.max(0, waitedMs) / 1000))
  return `等待 ${secs} 秒后，工作台页面仍未出现幻灯片容器（.os-page / section.slide）—— 请确认右侧预览已加载完成后再试。`
}

/**
 * How long a page may sit on open-slide's `LOADING ASSETS` screen with zero
 * canvases before we attempt one gentle wake (rAF fallback re-injection +
 * resize). The editor mounts pages strictly inside rAF, so a hidden/throttled
 * `WebContentsView` (or stalled Windows compositor frame) deadlocks there.
 */
export const LOADING_ASSETS_DIAG_THRESHOLD_MS = 5_000

/** Diagnostic appended when the timeout expired while still on `LOADING ASSETS`. */
export function deckLoadingTimeoutMessage(waitedMs: number): string {
  return (
    `${deckWaitTimeoutMessage(waitedMs)} ` +
    '诊断：页面停在 LOADING ASSETS（0 个 [data-osd-canvas] / .os-page / section.slide），' +
    'rAF 回退看门狗已注入但仍未挂载幻灯片 —— 可能是工作区视图被后台节流或渲染进程未出帧。'
  )
}

// ── In-page capture ─────────────────────────────────────────────────────────

/**
 * In-page body of the capture script. `__IDX__` is replaced by the numeric slide index or
 * `null`. Kept as one template so the page-side source stays readable and the index is the
 * only interpolated value.
 */
const CAPTURE_JS_TEMPLATE = `(function(){try{
// Unscaled layout size of an element. offsetWidth/offsetHeight ignore CSS transforms, so an
// open-slide page fitted on screen with transform:scale(s) still reports 1920x1080.
function size(el){try{var w=el.offsetWidth||0,h=el.offsetHeight||0;if(w>0&&h>0)return {w:w,h:h};var st=(el.getAttribute&&el.getAttribute('style'))||'';var mw=/width\\s*:\\s*([\\d.]+)px/i.exec(st);var mh=/height\\s*:\\s*([\\d.]+)px/i.exec(st);if(mw&&mh)return {w:Math.round(parseFloat(mw[1])),h:Math.round(parseFloat(mh[1]))};var rr=el.getBoundingClientRect();return {w:Math.round(rr.width),h:Math.round(rr.height)}}catch(e){return {w:0,h:0}}}
var IDX=__IDX__;
var deck=document.querySelector('.deck');
var osStage=document.querySelector('.os-stage');
var osPages=[].slice.call(document.querySelectorAll('.os-page[data-idx]'));
var canvases=[].slice.call(document.querySelectorAll('[data-osd-canvas]'));
var sections=[].slice.call(document.querySelectorAll('section.slide'));
var html='';
if(deck){
  var target=(IDX===null)?deck:(sections[IDX]||deck);
  html=target.outerHTML;
}else if(osStage&&osPages.length){
  // open-slide standalone export: one .os-page[data-idx] per page inside .os-frame.
  html=osStage.outerHTML;
}else if(canvases.length){
  // live open-slide editor/gallery: every [data-osd-canvas] is one page canvas. Screens can
  // mount the same page more than once (rail thumbnail, transition clone, hidden pre-load),
  // so dedupe by a normalised text signature and wrap each survivor as one page.
  var sized=[];
  for(var ci=0;ci<canvases.length;ci++){var sc=size(canvases[ci]);if(sc.w>0&&sc.h>0)sized.push({el:canvases[ci],w:sc.w,h:sc.h})}
  var seen={};var uniq=[];
  for(var si=0;si<sized.length;si++){var txt=(sized[si].el.textContent||'').replace(/\\s+/g,'');var key=txt||('#'+(sized[si].el.innerHTML||''));if(seen[key])continue;seen[key]=1;uniq.push(sized[si])}
  if(uniq.length){var w0=uniq[0].w,h0=uniq[0].h;var parts=['<div class="fatiao-os-deck">'];for(var ui=0;ui<uniq.length;ui++){parts.push('<div class="fatiao-os-page" data-idx="'+ui+'" style="width:'+w0+'px;height:'+h0+'px">'+uniq[ui].el.outerHTML+'</div>')}parts.push('</div>');html=parts.join('')}
}else if(sections.length){
  var t2=(IDX===null)?document.body:(sections[IDX]||document.body);
  html=t2.outerHTML;
}
if(!html)return null;
var canvasEl=deck||document.querySelector('.os-frame')||(canvases.length?canvases[0]:null)||sections[0]||document.body;
var r=canvasEl.getBoundingClientRect();
var w=Math.round(r.width||0),h=Math.round(r.height||0);
if(!deck){var os=size(canvasEl);if(os.w>0&&os.h>0){w=os.w;h=os.h}}
if(!(w>0&&h>0))return null;
var css='';
var sheets=document.styleSheets;
for(var i=0;i<sheets.length;i++){
var rules=null;
try{rules=sheets[i].cssRules}catch(e){rules=null}
if(!rules)continue;
for(var j=0;j<rules.length;j++){
try{css+=rules[j].cssText+"\\n"}catch(e){}
}}
return JSON.stringify({html:html,css:css,w:w,h:h});
}catch(e){return null}})()`

/**
 * The script that runs INSIDE the workspace page. Returns a JSON string:
 * `{ html, css, w, h }` — `html` = the deck markup (legacy `.deck` root, an open-slide
 * `.os-stage`, or a synthesised open-slide page list), `css` = every readable stylesheet rule
 * concatenated (see the Vite-dev note in the file header), `w`/`h` = the **unscaled** canvas
 * size the export must lay out at.
 *
 * Supports, in order: legacy `.deck`/`section.slide`; the open-slide standalone HTML export
 * (`.os-stage` + `.os-page[data-idx]`); the live open-slide editor/gallery
 * (`[data-osd-canvas]`, one canvas per page, deduped). Returns `null` (never throws) when the
 * page has none of those.
 */
export function buildWorkspaceCaptureScript(slideIndex?: number): string {
  const idx =
    typeof slideIndex === 'number' && Number.isFinite(slideIndex) && slideIndex >= 0
      ? Math.floor(slideIndex)
      : null
  return CAPTURE_JS_TEMPLATE.replace('__IDX__', idx === null ? 'null' : String(idx))
}

/** Back-compat alias: the whole-deck capture script. */
export const WORKSPACE_CAPTURE_JS = buildWorkspaceCaptureScript()

/**
 * In-page readiness probe: how many measure-able page containers are mounted RIGHT NOW. Mirrors
 * the capture script's selector ladder (`.deck` → `.os-stage .os-page[data-idx]` → live
 * `[data-osd-canvas]` → legacy `section.slide`) so `pages > 0` guarantees the capture that follows
 * finds something. Returns a JSON string `{pages}`; never throws.
 */
const READY_JS = `(function(){try{
var deck=document.querySelector('.deck');
if(deck){var sd=document.querySelectorAll('.deck section.slide').length;return JSON.stringify({pages:sd>0?sd:1})}
var osPages=document.querySelectorAll('.os-stage .os-page[data-idx]');
if(osPages.length)return JSON.stringify({pages:osPages.length});
var canvases=document.querySelectorAll('[data-osd-canvas]');
if(canvases.length)return JSON.stringify({pages:canvases.length});
return JSON.stringify({pages:document.querySelectorAll('section.slide').length});
}catch(e){return JSON.stringify({pages:0})}})()`

export function buildWorkspaceReadyScript(): string {
  return READY_JS
}

/** The whole-page readiness probe (see {@link buildWorkspaceReadyScript}). */
export const WORKSPACE_READY_JS = READY_JS

/**
 * In-page diagnostic probe: is the editor still showing `LOADING ASSETS`, and
 * how many slide canvases/pages exist right now? Never throws; returns JSON.
 */
const LOADING_PROBE_JS = `(function(){try{
var canvases=document.querySelectorAll('[data-osd-canvas]').length;
var osPages=document.querySelectorAll('.os-page[data-idx]').length;
var sections=document.querySelectorAll('section.slide').length;
var text='';
try{text=String((document.body&&document.body.innerText)||(document.body&&document.body.textContent)||'')}catch(e){}
var loading=/loading\\s*assets/i.test(text);
return JSON.stringify({loading:loading,canvases:canvases,osPages:osPages,sections:sections});
}catch(e){return JSON.stringify({loading:false,canvases:0,osPages:0,sections:0})}})()`

export function buildWorkspaceLoadingProbeScript(): string {
  return LOADING_PROBE_JS
}
export const WORKSPACE_LOADING_PROBE_JS = LOADING_PROBE_JS

/** One gentle wake probe (harmless resize + one rAF tick through the fallback). */
const WAKE_JS = `(function(){try{
try{ if (typeof window!=='undefined' && window.dispatchEvent) window.dispatchEvent(new Event('resize')); }catch(e){}
try{ if (typeof window!=='undefined' && typeof window.requestAnimationFrame==='function') window.requestAnimationFrame(function(){}); }catch(e){}
}catch(e){}})()`

export function buildWorkspaceWakeScript(): string {
  return WAKE_JS
}
export const WORKSPACE_WAKE_JS = WAKE_JS

/** `</style>` inside captured CSS would end the injected tag early. */
function escapeStyleClose(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style')
}

/**
 * Turn the raw `executeJavaScript` result into a re-renderable document. Pure: the selfcheck
 * feeds it fake strings. Returns `null` for anything that is not a usable capture (so the
 * caller throws instead of exporting an empty deck).
 */
export function buildCapturedDeckDocument(raw: unknown): WorkspaceDeckSource | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const rec = parsed as { html?: unknown; css?: unknown; w?: unknown; h?: unknown }
  if (typeof rec.html !== 'string' || rec.html.trim() === '') return null
  const w = Math.round(Number(rec.w))
  const h = Math.round(Number(rec.h))
  if (!(w > 0 && h > 0)) return null
  const css = typeof rec.css === 'string' ? escapeStyleClose(rec.css) : ''
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<style data-fatiao-workspace-capture>' +
    css +
    '</style></head><body>' +
    rec.html +
    '</body></html>'
  return { html, canvas: { w, h } }
}

/**
 * Snapshot the deck currently shown by the workspace `WebContentsView`. `null` when there is
 * no page / no slide / the capture does not come back usable — the caller must treat that as a
 * failed export (never write an empty file).
 */
export async function captureWorkspaceDeckHtml(
  wc: WorkspaceExportWc | null | undefined,
  opts: { slideIndex?: number } = {},
): Promise<WorkspaceDeckSource | null> {
  if (!wc || typeof wc.executeJavaScript !== 'function') return null
  let raw: unknown = null
  try {
    raw = await wc.executeJavaScript(buildWorkspaceCaptureScript(opts.slideIndex))
  } catch {
    return null
  }
  return buildCapturedDeckDocument(raw)
}

/** Read the mounted-page count once. Any failure (throwing `executeJavaScript`, bad shape) = 0. */
async function readWorkspaceDeckPages(wc: WorkspaceExportWc): Promise<number> {
  let raw: unknown = null
  try {
    raw = await wc.executeJavaScript(WORKSPACE_READY_JS)
  } catch {
    return 0
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.floor(raw))
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const pages = Number((JSON.parse(raw) as { pages?: unknown })?.pages)
      if (Number.isFinite(pages)) return Math.max(0, Math.floor(pages))
    } catch {
      /* fall through */
    }
  }
  return 0
}

type WorkspaceLoadingDiag = { loading: boolean; canvases: number; osPages: number; sections: number }

async function readWorkspaceLoadingDiag(wc: WorkspaceExportWc): Promise<WorkspaceLoadingDiag> {
  const empty: WorkspaceLoadingDiag = { loading: false, canvases: 0, osPages: 0, sections: 0 }
  let raw: unknown = null
  try {
    raw = await wc.executeJavaScript(WORKSPACE_LOADING_PROBE_JS)
  } catch {
    return empty
  }
  if (typeof raw !== 'string' || raw.trim() === '') return empty
  try {
    const rec = JSON.parse(raw) as Record<string, unknown>
    if (!rec || typeof rec !== 'object') return empty
    return {
      loading: rec.loading === true,
      canvases: Math.max(0, Math.floor(Number(rec.canvases) || 0)),
      osPages: Math.max(0, Math.floor(Number(rec.osPages) || 0)),
      sections: Math.max(0, Math.floor(Number(rec.sections) || 0)),
    }
  } catch {
    return empty
  }
}

/** What {@link waitForWorkspaceDeck} observed (kept for logs/probes, not used by the writers). */
export type WorkspaceWaitStats = {
  /** Page containers counted on the stable sample that ended the wait. */
  pages: number
  /** Wall-clock ms spent waiting. */
  waitedMs: number
  /** Number of readiness polls executed. */
  samples: number
  /** Page count on the first poll (usually 0 right after navigation). */
  firstPages: number
}

/**
 * Bounded wait for the workspace SPA to mount its page containers.
 *
 * Polls {@link WORKSPACE_READY_JS} every `pollMs` and resolves only on **two consecutive identical
 * non-zero page counts** — open-slide renders modules incrementally, so a single `pages > 0` sample
 * can catch a partial deck. Throws {@link deckWaitTimeoutMessage} after `timeoutMs` (a `timeoutMs`
 * of 0 accepts the very first non-zero sample: "no wait" must still succeed on an already-mounted
 * page). `wc` without `executeJavaScript` throws {@link NO_SLIDES_MESSAGE} — nothing to wait for.
 */
export async function waitForWorkspaceDeck(
  wc: WorkspaceExportWc | null | undefined,
  opts: { timeoutMs?: number; pollMs?: number; loadingThresholdMs?: number } = {},
): Promise<WorkspaceWaitStats> {
  if (!wc || typeof wc.executeJavaScript !== 'function') throw new Error(NO_SLIDES_MESSAGE)
  const timeoutMs = Math.max(0, opts.timeoutMs ?? resolveDeckWaitMs())
  const pollMs = Math.max(0, opts.pollMs ?? DECK_POLL_MS)
  const loadingThresholdMs = Math.max(0, opts.loadingThresholdMs ?? LOADING_ASSETS_DIAG_THRESHOLD_MS)
  const start = Date.now()
  const deadline = start + timeoutMs
  let firstPages = -1
  let prev = -1
  let stable = 0
  let samples = 0
  let loadingStuck = false
  let fallbackReinjected = false
  let wakeAttempted = false
  const injectFallback = async (): Promise<void> => {
    try {
      await wc.executeJavaScript(buildWorkspaceRafFallbackScript())
    } catch {
      // best-effort: the page may still be navigating
    }
  }
  // Ensure the rAF watchdog is active before the first readiness sample: a
  // throttled/hidden view must be able to drain SlidePreloadLayer.
  await injectFallback()
  for (;;) {
    const pages = await readWorkspaceDeckPages(wc)
    samples++
    if (firstPages < 0) firstPages = pages
    if (pages > 0 && pages === prev) stable++
    else stable = 0
    prev = pages
    if (pages > 0 && (stable >= 1 || timeoutMs === 0)) {
      return { pages, waitedMs: Date.now() - start, samples, firstPages }
    }
    if (pages === 0) {
      const diag = await readWorkspaceLoadingDiag(wc)
      const noCanvases = diag.canvases === 0 && diag.osPages === 0 && diag.sections === 0
      loadingStuck = diag.loading && noCanvases
      if (loadingStuck) {
        if (!fallbackReinjected) {
          fallbackReinjected = true
          await injectFallback()
        }
        if (!wakeAttempted && Date.now() - start >= loadingThresholdMs) {
          wakeAttempted = true
          try {
            await wc.executeJavaScript(WORKSPACE_WAKE_JS)
          } catch {
            // best-effort wake
          }
        }
      }
    } else {
      loadingStuck = false
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)))
  }
  const waitedMs = Date.now() - start
  throw new Error(loadingStuck ? deckLoadingTimeoutMessage(waitedMs) : deckWaitTimeoutMessage(waitedMs))
}

// ── Fonts / media (deterministic, no font programs embedded) ────────────────

/**
 * Deterministic family mapper for the pptx runs. `measureDeck` hands us the COMPUTED
 * `font-family` (so `var()` is already resolved); we pass the first family through and pin a
 * Windows-safe CJK fallback. No font program is embedded (no `p:embeddedFontLst`, no subset
 * fetch) — the viewer substitutes, which is the deliberate ceiling here.
 * ponytail: no webfont embedding; upgrade = reuse exportFormats' `pickFonts` + the font subset
 * collector when the workspace decks are expected to be opened off-machine.
 */
export function workspacePickFonts(stack: string): { latin: string; ea: string } {
  const fams = String(stack ?? '')
    .split(',')
    .map((f) => f.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
  return { latin: fams[0] || 'Segoe UI', ea: 'Microsoft YaHei' }
}

const DATA_URL_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/tiff': 'tiff',
}

/** Decode a `data:` URL payload (base64 or percent-encoded). `null` for anything else. */
export function decodeDataUrlMedia(ref: string): Buffer | null {
  if (typeof ref !== 'string' || !ref.startsWith('data:')) return null
  const comma = ref.indexOf(',')
  if (comma < 0) return null
  const meta = ref.slice(5, comma)
  const payload = ref.slice(comma + 1)
  if (/;base64/i.test(meta)) {
    try {
      return Buffer.from(payload, 'base64')
    } catch {
      return null
    }
  }
  try {
    return Buffer.from(decodeURIComponent(payload), 'utf-8')
  } catch {
    return null
  }
}

/**
 * The writer only accepts media refs shaped `<40-hex-sha1>.<ext>` (pptxMedia.REF_RE); the
 * measured model carries the FULL `data:` URL. Rewrite every image block in place and return
 * the ref → bytes map for `deckToPptx({ readMedia })`.
 *
 * Vector (`<svg>`) blocks keep their synthetic `graphic-<slide>-<n>` ref: rasterising them needs
 * a live capture pass (`pdf/rasterPdf.captureElementPngs`), out of scope here, so they land on
 * the writer's alt-text placeholder. Skipped: svg rasterisation — add when the decks carry
 * diagrams that must survive the export.
 */
export function collectDataUrlMedia(model: DeckModel): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  for (const slide of model.slides) {
    for (const block of slide.blocks) {
      if (block.kind !== 'image' || typeof block.mediaRef !== 'string') continue
      const ref = block.mediaRef
      if (!ref.startsWith('data:')) continue
      const bytes = decodeDataUrlMedia(ref)
      if (!bytes) continue
      const mime = ref.slice(5, ref.indexOf(';') >= 0 ? ref.indexOf(';') : ref.indexOf(','))
      const ext = DATA_URL_EXT[mime.toLowerCase()] ?? 'png'
      const key = `${createHash('sha1').update(bytes).digest('hex')}.${ext}`
      block.mediaRef = key
      out.set(key, bytes)
    }
  }
  return out
}

// ── Exports ────────────────────────────────────────────────────────────────

/** Bound the render with the shared export deadline (`FATIAO_EXPORT_TIMEOUT_MS`). */
async function bounded<T>(work: () => Promise<T>): Promise<T> {
  const { withExportTimeout } = await import('./export')
  return withExportTimeout(work())
}

async function runWorkspacePptx(wc: WorkspaceExportWc, opts: WorkspaceExportOpts): Promise<Buffer> {
  const src = await captureWorkspaceDeckHtml(wc, opts)
  if (!src) throw new Error(NO_SLIDES_MESSAGE)
  const { measureDeck } = await import('./deckMeasure')
  const model = await measureDeck(src.html, src.canvas, workspacePickFonts, null)
  if (!model || model.slides.length === 0) {
    throw new Error('Slide layout measurement failed — refusing to write an empty PPTX.')
  }
  const media = collectDataUrlMedia(model)
  const { deckToPptx } = await import('./pptxOoxml')
  const buf = await deckToPptx(model, media.size > 0 ? { readMedia: async (ref) => media.get(ref) ?? null } : undefined)
  if (!buf || buf.length === 0) throw new Error('PPTX export produced an empty file.')
  return buf
}

/** Live page → editable PPTX (measured layout, real text boxes, embedded data-URL images). */
export async function exportWorkspacePptx(
  wc: WorkspaceExportWc | null | undefined,
  opts: WorkspaceExportOpts = {},
): Promise<Buffer> {
  if (!wc || typeof wc.executeJavaScript !== 'function') throw new Error(NO_SLIDES_MESSAGE)
  // Wait for the mount INSIDE the render bound: a page that never mounts must surface as a
  // bounded timeout, not as a hang (and its copy must say how long we waited).
  return bounded(async () => {
    await waitForWorkspaceDeck(wc, { timeoutMs: opts.waitMs, pollMs: opts.pollMs })
    return runWorkspacePptx(wc, opts)
  })
}

async function runWorkspacePdf(html: string): Promise<Buffer> {
  // Reuse the ONE html→PDF path (hidden window printToPDF, raster per-slide capture for decks);
  // `format:'deck'` is what selects the raster page-per-slide profile. It caches by id, so a
  // stable id-per-content is also the cache key.
  //
  // This id has no artifact doc and no session, so the bytes dir is the deterministic per-id
  // fallback. Read back through the REF the generator just returned — never re-derive the path,
  // or write and read can drift apart.
  const id = `ws-pdf-${createHash('sha1').update(html).digest('hex').slice(0, 24)}`
  const { ensureHtmlPdfGenerated } = await import('./pdf/generate')
  const { resolveArtifactPath } = await import('./store')
  const result = await ensureHtmlPdfGenerated({ id, html }, { preferCssPageSize: true, format: 'deck' })
  return readFileSync(resolveArtifactPath(result.pdfFile))
}

/** Live page → PDF (one canvas per slide, default 1920×1080). */
export async function exportWorkspacePdf(
  wc: WorkspaceExportWc | null | undefined,
  opts: WorkspaceExportOpts = {},
): Promise<Buffer> {
  if (!wc || typeof wc.executeJavaScript !== 'function') throw new Error(NO_SLIDES_MESSAGE)
  return bounded(async () => {
    await waitForWorkspaceDeck(wc, { timeoutMs: opts.waitMs, pollMs: opts.pollMs })
    const src = await captureWorkspaceDeckHtml(wc, opts)
    if (!src) throw new Error(NO_SLIDES_MESSAGE)
    return runWorkspacePdf(src.html)
  })
}
