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

export type WorkspaceDeckSource = { html: string; canvas: { w: number; h: number } }

/** The minimum of a `WebContentsView`'s `webContents` this module needs (fake-able in tests). */
export type WorkspaceExportWc = { executeJavaScript: (code: string) => Promise<unknown> }

export type WorkspaceExportOpts = {
  /** Export ONE slide instead of the whole deck (0-based, same order as `section.slide`). */
  slideIndex?: number
  artifactId?: string
}

/** Error message used for every "there is nothing to export" path (thrown, never a blank file). */
export const NO_SLIDES_MESSAGE = 'No slides found on the workspace page — nothing to export.'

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
  return bounded(() => runWorkspacePptx(wc, opts))
}

async function runWorkspacePdf(html: string): Promise<Buffer> {
  // Reuse the ONE html→PDF path (hidden window printToPDF, raster per-slide capture for decks);
  // `format:'deck'` is what selects the raster page-per-slide profile. It caches by id, so a
  // stable id-per-content is also the cache key.
  const id = `ws-pdf-${createHash('sha1').update(html).digest('hex').slice(0, 24)}`
  const { ensureHtmlPdfGenerated } = await import('./pdf/generate')
  const { pdfPath } = await import('./store')
  const result = await ensureHtmlPdfGenerated({ id, html }, { preferCssPageSize: true, format: 'deck' })
  return readFileSync(pdfPath(id))
}

/** Live page → PDF (one canvas per slide, default 1920×1080). */
export async function exportWorkspacePdf(
  wc: WorkspaceExportWc | null | undefined,
  opts: WorkspaceExportOpts = {},
): Promise<Buffer> {
  if (!wc || typeof wc.executeJavaScript !== 'function') throw new Error(NO_SLIDES_MESSAGE)
  const src = await captureWorkspaceDeckHtml(wc, opts)
  if (!src) throw new Error(NO_SLIDES_MESSAGE)
  return bounded(() => runWorkspacePdf(src.html))
}
