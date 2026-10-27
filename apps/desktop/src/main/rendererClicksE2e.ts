/**
 * Real-renderer click E2E. Complements the source-level selfchecks with an actual
 * DOM click layer: mounts the production DocEditor / SheetEditor / PdfViewer in a
 * real Electron renderer (see src/renderer/harness.html + harness.tsx) and drives
 * them through webContents.executeJavaScript.
 *
 * Run: node apps/desktop/scripts/run-renderer-clicks-e2e.mjs
 *
 * Scoping note: the full App shell (sessions, artifacts store, model auth, plugin
 * slots, …) is deliberately NOT booted here. The four "click did nothing" fixes live
 * in the editor components themselves (registerRichText wiring, sheet sticky focus,
 * pdf scroll container), so mounting the editors directly exercises the exact code
 * path the user hit, without requiring the whole main-process IPC graph. The harness
 * stubs only the three window.api channels PdfViewer/SettingsProvider touch.
 *
 * Like toolsE2e.ts, this entry never calls requestSingleInstanceLock so it can run
 * alongside a live Fatiao instance, and it never imports index.ts (no crash hooks /
 * tray / browser pool).
 */
import { app, BrowserWindow } from 'electron'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

type Result = { name: string; pass: boolean; detail: string }
const results: Result[] = []
/** Raw "source aspect -> visible area" rows for lane L3's measurement table (batch 4). */
const mediaRows: Record<string, string>[] = []

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail })
  const detailStr = detail.length > 300 ? detail.slice(0, 300) + '…' : detail
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detailStr}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function js<T>(win: BrowserWindow, code: string): Promise<T> {
  return win.webContents.executeJavaScript(code, true) as Promise<T>
}

async function waitFor(win: BrowserWindow, predicateJs: string, timeoutMs = 10000, intervalMs = 100): Promise<boolean> {
  const t0 = Date.now()
  for (;;) {
    const ok = await js<boolean>(win, `Boolean(${predicateJs})`)
    if (ok) return true
    if (Date.now() - t0 > timeoutMs) return false
    await sleep(intervalMs)
  }
}

/**
 * Locate harness.html. In the dev tree it sits next to the main bundle
 * (out/main → out/renderer). A packaged app keeps the renderer inside app.asar,
 * so __dirname points there — app.getAppPath() is the reliable root, and Electron
 * can loadFile from inside asar. Returns null when neither exists so the caller
 * can fail with an actionable message instead of a bare ERR_FILE_NOT_FOUND.
 */
function resolveHarnessPath(): string | null {
  const candidates = [
    join(__dirname, '../renderer/harness.html'),
    join(app.getAppPath(), 'out', 'renderer', 'harness.html'),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

/**
 * Minimal one-page PDF fixture, generated at runtime. It used to be read from the
 * research-paper-writing skill's ICML template; that skill is no longer bundled
 * (2026-09-29) and a self-contained fixture keeps this E2E independent of skill
 * payloads. pdf.js only needs a parseable file - the page is blank apart from one
 * line of Helvetica text.
 */
function writePdfFixture(pageW = 612, pageH = 792): string {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pdf-fixture-'))
  const file = join(dir, 'fixture.pdf')
  const stream = 'BT /F1 24 Tf 72 700 Td (Fatiao PDF fixture) Tj ET'
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pageW} ${pageH}]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>`,
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objs.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`
  writeFileSync(file, out)
  return file
}

async function pdfScenario(win: BrowserWindow): Promise<void> {
  const pdfPath = writePdfFixture()
  const dataUrl = `data:application/pdf;base64,${readFileSync(pdfPath).toString('base64')}`
  await js(win, `(function(){ window.__renderPdf(${JSON.stringify(dataUrl)}); })()`)

  const rendered = await waitFor(win, `(function(){
    const c = document.querySelector('#pdf-pane .ft-pdf-canvas');
    return !!c && c.width > 0 && c.getBoundingClientRect().height > 200;
  })()`, 20000, 200)
  record('pdf.render', rendered, `pdfjs rendered canvas (fixture=${pdfPath})`)

  if (rendered) {
    const metrics = await js<{ scrollHeight?: number; clientHeight?: number; canvasHeight?: number }>(win, `(function(){
      const wrap = document.querySelector('#pdf-pane .ft-pdf-page-wrap');
      const canvas = document.querySelector('#pdf-pane .ft-pdf-canvas');
      return {
        scrollHeight: wrap.scrollHeight,
        clientHeight: wrap.clientHeight,
        canvasHeight: canvas ? Math.round(canvas.getBoundingClientRect().height) : 0
      };
    })()`)
    const canvasTaller = (metrics?.canvasHeight ?? 0) > (metrics?.clientHeight ?? 0)
    const scrollable = (metrics?.scrollHeight ?? 0) > (metrics?.clientHeight ?? 0)
    record('pdf.canvasTallerThanViewport', canvasTaller, `canvasHeight=${metrics?.canvasHeight} clientHeight=${metrics?.clientHeight}`)
    record(
      'pdf.scrollable',
      scrollable,
      `page-wrap scrollHeight=${metrics?.scrollHeight} clientHeight=${metrics?.clientHeight}`,
    )
  }
}

async function markdownScenario(win: BrowserWindow): Promise<void> {
  // WYSIWYG MarkdownEditor (A1): contentEditable canvas + toolbar. No split textarea.
  const mounted = await waitFor(win, `!!document.querySelector('#markdown-pane .ft-md-canvas[contenteditable="true"]')`)
  record('md.render', mounted, 'wysiwyg md canvas mounted')
  if (!mounted) return
  const toolbar = await js<boolean>(win, `!!document.querySelector('#markdown-pane .ft-word-toolbar') && !!document.querySelector('#markdown-pane .ft-word-toolbar button[aria-label="Bold"]')`)
  record('md.toolbar', toolbar, 'md toolbar with Bold present')
  if (!toolbar) return
  const before = await js<string>(win, `(window.__harnessState && window.__harnessState.markdownText) || ''`)
  // Select-all in the canvas then click Bold — WYSIWYG execCommand('bold') wraps selection
  await js(win, `(function(){
    const el = document.querySelector('#markdown-pane .ft-md-canvas');
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    const r = document.createRange();
    r.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(r);
  })()`)
  await sleep(150)
  // Fallback: also send Ctrl+A so Lexical-style selection stabilises
  await js(win, `(function(){
    const el = document.querySelector('#markdown-pane .ft-md-canvas');
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true }));
  })()`)
  await sleep(100)
  const boldClicked = await js<boolean>(win, `(function(){
    const b = document.querySelector('#markdown-pane .ft-word-toolbar button[aria-label="Bold"]');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`)
  record('md.boldClick', boldClicked, 'md Bold toolbar button clicked')
  await sleep(400)
  // Commit fires on input/blur; force blur to flush if needed
  await js(win, `(function(){ const el=document.querySelector('#markdown-pane .ft-md-canvas'); if(el) el.blur(); })()`)
  await sleep(200)
  const after = await js<string>(win, `(window.__harnessState && window.__harnessState.markdownText) || ''`)
  // Bold wraps the whole "Hello *world*"; markdown should gain ** markers and differ from before
  const changed = after !== before && after.length > 0
  const hasBold = /\*\*/.test(after) || /__/.test(after) || /<strong|<b/.test(after)
  record('md.editApplied', changed && hasBold, `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
}

async function csvScenario(win: BrowserWindow): Promise<void> {
  const mounted = await waitFor(win, `!!document.querySelector('#csv-pane .ft-editor-sheet')`)
  record('csv.render', mounted, 'csv sheet shell mounted')
  if (!mounted) return
  const toolbar = await js<boolean>(win, `!!document.querySelector('#csv-pane .ft-editor-sheet-toolbar')`)
  record('csv.toolbar', toolbar, 'csv toolbar present')
  // Double-click first cell to enter edit, then change value and blur to commit
  await js(win, `(function(){
    const cell = document.querySelector('#csv-pane .ft-editor-sheet-cell');
    if (!cell) return;
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`)
  const inputMounted = await waitFor(win, `!!document.querySelector('#csv-pane .ft-editor-sheet-input')`, 3000)
  record('csv.editInput', inputMounted, 'csv edit input mounted after dblclick')
  if (!inputMounted) return
  await js(win, `(function(){
    const inp = document.querySelector('#csv-pane .ft-editor-sheet-input');
    if (!inp) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'EDITED');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
  await sleep(100)
  await js(win, `(function(){
    const inp = document.querySelector('#csv-pane .ft-editor-sheet-input');
    if (inp) inp.blur();
  })()`)
  await sleep(300)
  const cellText = await js<string>(win, `(function(){
    const el = document.querySelector('#csv-pane .ft-editor-sheet-cell .ft-editor-sheet-cell-read');
    return el ? (el.textContent || '') : '';
  })()`)
  // After commit, the read div should show EDITED; also harness state csvCell
  const harnessCell = await js<string | null>(win, `(window.__harnessState && window.__harnessState.csvCell) || null`)
  record('csv.cellEdited', cellText.includes('EDITED') || harnessCell === 'EDITED', `cellText=${JSON.stringify(cellText)} harnessCell=${JSON.stringify(harnessCell)}`)
}

async function webdeckScenario(win: BrowserWindow): Promise<void> {
  const mounted = await waitFor(win, `!!document.querySelector('#webdeck-pane .ft-htmlpage-editor')`)
  record('htmlpage.render', mounted, 'html page editor mounted')
  if (!mounted) return
  await sleep(300)
  // Type into the source textarea and prove the preview iframe re-renders from it
  // (the shell/window are controlled, so the draft round-trips).
  await js(win, `(function(){
    const ta = document.querySelector('#webdeck-pane .ft-htmlpage-source');
    if (!ta) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '<!DOCTYPE html><html><body><h2>EDITED-PAGE</h2></body></html>');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(300)
  // NOTE: the preview iframe runs `sandbox=""` (unique origin), so the parent
  // cannot read its contentDocument — check the `srcdoc` attribute instead.
  const frameHtml = await js<string>(win, `(function(){
    const f = document.querySelector('#webdeck-pane .ft-htmlpage-preview');
    return f ? (f.getAttribute('srcdoc') || '') : '';
  })()`)
  const harnessHtml = await js<string | null>(win, `(window.__harnessState && window.__harnessState.webdeckHtml) || null`)
  record(
    'htmlpage.previewSync',
    frameHtml.includes('EDITED-PAGE') && (harnessHtml === null || harnessHtml.includes('EDITED-PAGE')),
    `srcdoc=${JSON.stringify(frameHtml)} harness=${JSON.stringify(harnessHtml)}`,
  )
}

/**
 * HTML artifact card (see ArtifactChatCard): the whole card must BE a 16:9 thumbnail of
 * the artifact's first screen — no title / snippet / arrow — and clicking it must open
 * the artifact. The harness serves a two-page deck, so "first screen only" is provable.
 *
 * Waits on the harness's `__htmlCardReady`, published after the thumbnail iframe has
 * loaded and painted two frames, so this never races the (large) srcdoc paint.
 */
async function htmlCardScenario(win: BrowserWindow): Promise<void> {
  // The card sits below the other panes; its IntersectionObserver keeps it a skeleton
  // until it is genuinely on screen, so scroll it into view first — that IS the real
  // behaviour, and helping it another way would hide a broken lazy path.
  await js(win, `(function(){
    const p = document.getElementById('html-card-pane');
    if (p) p.scrollIntoView({ block: 'center' });
    return true;
  })()`)
  const ready = await waitFor(win, `window.__htmlCardReady === true`, 20000)
  record('htmlCard.ready', ready, 'thumbnail iframe loaded and painted')
  if (!ready) return

  const info = await js<Record<string, unknown>>(win, `(function(){
    try {
      const pane = document.getElementById('html-card-pane');
      const card = pane && pane.querySelector('.ft-artifact-card');
      if (!card) return { err: 'no .ft-artifact-card in #html-card-pane' };
      const f = card.querySelector('iframe');
      const rb = card.getBoundingClientRect();
      const cs = f ? getComputedStyle(f) : null;
      const srcdoc = f ? (f.getAttribute('srcdoc') || '') : '';
      return {
        rootTag: card.tagName,
        role: card.getAttribute('role'),
        ratio: +(rb.width / rb.height).toFixed(3),
        hasTitle: !!card.querySelector('.ft-artifact-card-title'),
        hasSnippet: !!card.querySelector('.ft-artifact-card-preview'),
        hasArrow: !!card.querySelector('.ft-artifact-card-arrow'),
        hasBody: !!card.querySelector('.ft-artifact-card-body'),
        iframe: !!f,
        sandbox: f ? f.getAttribute('sandbox') : null,
        pointerEvents: cs ? cs.pointerEvents : null,
        offsetW: f ? f.offsetWidth : null,
        offsetH: f ? f.offsetHeight : null,
        srcdocBytes: srcdoc.length,
        hasFirstPage: srcdoc.indexOf('COVER PAGE') >= 0,
        hasSecondPage: srcdoc.indexOf('SECOND PAGE') >= 0,
      };
    } catch (e) { return { err: String(e) }; }
  })()`)
  if (info.err) {
    record('htmlCard.dom', false, `probe err=${String(info.err)}`)
    return
  }
  record('htmlCard.isDiv', info.rootTag === 'DIV' && info.role === 'button', `tag=${String(info.rootTag)} role=${String(info.role)}`)
  record(
    'htmlCard.is16by9',
    Math.abs(Number(info.ratio) - 16 / 9) < 0.02,
    `ratio=${String(info.ratio)} (card must be 16:9)`,
  )
  record(
    'htmlCard.noTitleSnippetArrow',
    !info.hasTitle && !info.hasSnippet && !info.hasArrow && !info.hasBody,
    `title=${String(info.hasTitle)} snippet=${String(info.hasSnippet)} arrow=${String(info.hasArrow)}`,
  )
  record(
    'htmlCard.iframeSandboxed',
    info.iframe === true && info.sandbox === '' && info.pointerEvents === 'none',
    `iframe=${String(info.iframe)} sandbox=${JSON.stringify(info.sandbox)} pe=${String(info.pointerEvents)}`,
  )
  record(
    'htmlCard.layoutSurface1920x1080',
    info.offsetW === 1920 && info.offsetH === 1080,
    `${String(info.offsetW)}x${String(info.offsetH)} (fixed design surface, scaled by CSS)`,
  )
  record(
    'htmlCard.showsFirstPageOnly',
    info.hasFirstPage === true && info.hasSecondPage === false,
    `firstPage=${String(info.hasFirstPage)} secondPage=${String(info.hasSecondPage)} srcdocBytes=${String(info.srcdocBytes)}`,
  )

  // Overlay filename pill (lane L2): exists, shows the title without its extension,
  // sits in the card's top-left corner, and does not eat clicks.
  const nameInfo = await js<Record<string, unknown>>(win, `(function(){
    try {
      const pane = document.getElementById('html-card-pane');
      const card = pane && pane.querySelector('.ft-artifact-card');
      if (!card) return { err: 'no .ft-artifact-card in #html-card-pane' };
      const name = card.querySelector('.ft-artifact-card-name');
      if (!name) return { err: 'no .ft-artifact-card-name overlay' };
      const rb = card.getBoundingClientRect();
      const nr = name.getBoundingClientRect();
      return {
        text: name.textContent || '',
        dt: +(nr.top - rb.top).toFixed(1),
        dl: +(nr.left - rb.left).toFixed(1),
        pe: getComputedStyle(name).pointerEvents,
      };
    } catch (e) { return { err: String(e) }; }
  })()`)
  if (nameInfo.err) {
    record('htmlCard.nameOverlay', false, `probe err=${String(nameInfo.err)}`)
  } else {
    const ok =
      String(nameInfo.text).indexOf('harness-deck') >= 0 &&
      Math.abs(Number(nameInfo.dt)) <= 24 &&
      Math.abs(Number(nameInfo.dl)) <= 24 &&
      nameInfo.pe === 'none'
    record(
      'htmlCard.nameOverlay',
      ok,
      `text=${JSON.stringify(nameInfo.text)} offset=${String(nameInfo.dl)},${String(nameInfo.dt)} pe=${String(nameInfo.pe)} (top-left pill, click-through)`,
    )
  }

  const opened = await js<boolean>(win, `(function(){
    const c = document.getElementById('html-card-pane').querySelector('.ft-artifact-card');
    c.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return window.__htmlCardOpened === true;
  })()`)
  record('htmlCard.clickOpens', opened, 'clicking the thumbnail opens the artifact')
}

/**
 * Markdown-document and spreadsheet-workbook cards (lane L3). Both go through the SAME
 * ArtifactChatCard + iframe path as the HTML card, but their srcdoc is built by L1's
 * `buildDocCardThumbSrcDoc` on a 640x360 surface, and the card gains an inline
 * `--ft-card-thumb-w: 640px` so App.css scales that surface. Mirrors htmlCardScenario:
 * scroll the pane into view first (the IntersectionObserver lazy gate is real), wait on
 * the pane's readiness flag, then probe the DOM.
 */
async function cardThumbScenario(
  win: BrowserWindow,
  opts: { paneId: string; readyFlag: string; prefix: string; expectThumbVar: string },
): Promise<void> {
  const { paneId, readyFlag, prefix, expectThumbVar } = opts
  await js(win, `(function(){
    const p = document.getElementById(${JSON.stringify(paneId)});
    if (p) p.scrollIntoView({ block: 'center' });
    return true;
  })()`)
  const ready = await waitFor(win, `window[${JSON.stringify(readyFlag)}] === true`, 20000)
  record(`${prefix}.ready`, ready, 'thumbnail iframe loaded and painted')
  if (!ready) return

  const info = await js<Record<string, unknown>>(win, `(function(){
    try {
      const pane = document.getElementById(${JSON.stringify(paneId)});
      if (!pane) return { err: 'no pane ' + ${JSON.stringify(paneId)} };
      const card = pane.querySelector('.ft-artifact-card');
      if (!card) return { err: 'no .ft-artifact-card in ' + ${JSON.stringify(paneId)} };
      const f = card.querySelector('iframe');
      const rb = card.getBoundingClientRect();
      const cs = f ? getComputedStyle(f) : null;
      const srcdoc = f ? (f.getAttribute('srcdoc') || '') : '';
      return {
        ratio: rb.height > 0 ? +(rb.width / rb.height).toFixed(3) : 0,
        iframe: !!f,
        sandbox: f ? f.getAttribute('sandbox') : null,
        pointerEvents: cs ? cs.pointerEvents : null,
        hasWidthAttr: f ? f.hasAttribute('width') : true,
        hasHeightAttr: f ? f.hasAttribute('height') : true,
        styleWidth: f ? f.style.width : null,
        styleHeight: f ? f.style.height : null,
        thumbVar: getComputedStyle(card).getPropertyValue('--ft-card-thumb-w').trim(),
        skeleton: !!card.querySelector('.ft-artifact-card-thumb--skeleton'),
        srcdocLen: srcdoc.length,
      };
    } catch (e) { return { err: String(e) }; }
  })()`)
  if (info.err) {
    record(`${prefix}.dom`, false, `probe err=${String(info.err)}`)
    return
  }
  if (info.iframe !== true) {
    const dump = await js<string>(win, `document.getElementById(${JSON.stringify(paneId)}).innerHTML.slice(0, 240)`)
    record(`${prefix}.domDump`, false, `no iframe; pane html=${JSON.stringify(dump)}`)
  }
  record(
    `${prefix}.iframePresent`,
    info.iframe === true && info.sandbox === '' && info.pointerEvents === 'none',
    `iframe=${String(info.iframe)} sandbox=${JSON.stringify(info.sandbox)} pe=${String(info.pointerEvents)}`,
  )
  record(`${prefix}.ratio16by9`, Math.abs(Number(info.ratio) - 16 / 9) < 0.02, `ratio=${String(info.ratio)} (card must be 16:9)`)
  record(
    `${prefix}.noInlineSize`,
    info.styleWidth === '' && info.styleHeight === '' && info.hasWidthAttr === false && info.hasHeightAttr === false,
    `styleW=${JSON.stringify(info.styleWidth)} styleH=${JSON.stringify(info.styleHeight)} attrs=${String(info.hasWidthAttr)}/${String(info.hasHeightAttr)}`,
  )
  const thumbVarName = `${prefix}.thumbVar${expectThumbVar.replace(/px$/, '')}`
  record(
    thumbVarName,
    String(info.thumbVar) === expectThumbVar,
    `--ft-card-thumb-w=${JSON.stringify(info.thumbVar)} (surface is ${expectThumbVar} wide)`,
  )
  record(`${prefix}.notSkeleton`, info.skeleton === false, `skeleton=${String(info.skeleton)}`)
  record(`${prefix}.srcdocNonEmpty`, Number(info.srcdocLen) > 0, `srcdocLen=${String(info.srcdocLen)}`)
}

/**
 * Lane L3 (batch 4): pdf / image chat cards.
 *
 * Unlike the iframe panes these faces are REAL pixels: a pdf.js canvas whose CSS box is
 * the page's aspect ratio (lane L1), and an `<img>` letterboxed inside the thumb box
 * (lane L2). So we can measure the content rect directly and assert the batch invariants:
 *   contained        — the drawn content lies inside the thumb content box (no crop)
 *   aspect/objectFit — pdf keeps the page ratio; image is `object-fit: contain`
 *   pillClear/band   — the filename pill's bottom edge is above the content, and the
 *                      reserved band is at least as tall as that offset
 *   scope            — media cards carry no `--ft-card-thumb-w` (iframe-only var)
 * The measured rows are also printed as the "source aspect -> visible area" table.
 */
async function probeMediaCard(win: BrowserWindow, paneId: string): Promise<Record<string, unknown>> {
  return js<Record<string, unknown>>(win, `(function(){
    try {
      const pane = document.getElementById(${JSON.stringify(paneId)});
      if (!pane) return { err: 'no pane ' + ${JSON.stringify(paneId)} };
      const card = pane.querySelector('.ft-artifact-card');
      const thumb = pane.querySelector('.ft-artifact-card-thumb-img');
      const name = pane.querySelector('.ft-artifact-card-name');
      const el = pane.querySelector('.ft-pdf-thumb-canvas') || (thumb && thumb.querySelector('img'));
      if (!card || !thumb || !name || !el) return { err: 'missing nodes in ' + ${JSON.stringify(paneId)} + ' :: ' + pane.innerHTML.slice(0, 200) };
      const r = (n) => {
        const b = n.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height, top: b.top, bottom: b.bottom, left: b.left, right: b.right };
      };
      const tcs = getComputedStyle(thumb);
      const ecs = getComputedStyle(el);
      const px = (v) => parseFloat(v) || 0;
      return {
        tag: el.tagName,
        card: r(card), thumb: r(thumb), name: r(name), el: r(el),
        padTop: px(tcs.paddingTop), padLeft: px(tcs.paddingLeft), padRight: px(tcs.paddingRight), padBottom: px(tcs.paddingBottom),
        objectFit: ecs.objectFit,
        intrinsicW: el.tagName === 'CANVAS' ? el.width : el.naturalWidth,
        intrinsicH: el.tagName === 'CANVAS' ? el.height : el.naturalHeight,
        thumbVar: getComputedStyle(card).getPropertyValue('--ft-card-thumb-w').trim(),
      };
    } catch (e) { return { err: String(e) }; }
  })()`)
}

async function mediaCardScenario(
  win: BrowserWindow,
  opts: { paneId: string; readyFlag: string; prefix: string; kind: 'pdf' | 'image'; expectSrc: { w: number; h: number } },
): Promise<void> {
  const { paneId, readyFlag, prefix, kind, expectSrc } = opts
  await js(win, `(function(){
    const p = document.getElementById(${JSON.stringify(paneId)});
    if (p) p.scrollIntoView({ block: 'center' });
    return true;
  })()`)
  const ready = await waitFor(win, `window[${JSON.stringify(readyFlag)}] === true`, 20000)
  record(`${prefix}.ready`, ready, `media card painted (${kind})`)
  if (!ready) return

  const info = await probeMediaCard(win, paneId)
  if (info.err) {
    record(`${prefix}.dom`, false, `probe err=${String(info.err)}`)
    return
  }
  const box = (v: unknown): { x: number; y: number; w: number; h: number; top: number; bottom: number; left: number; right: number } =>
    v as { x: number; y: number; w: number; h: number; top: number; bottom: number; left: number; right: number }
  const thumb = box(info.thumb)
  const el = box(info.el)
  const name = box(info.name)
  const card = box(info.card)
  const padTop = Number(info.padTop)
  const padLeft = Number(info.padLeft)
  const padRight = Number(info.padRight)
  const padBottom = Number(info.padBottom)
  const boxW = thumb.w - padLeft - padRight
  const boxH = thumb.h - padTop - padBottom
  const boxL = thumb.left + padLeft
  const boxT = thumb.top + padTop
  const boxR = thumb.right - padRight
  const boxB = thumb.bottom - padBottom
  const srcW = Number(info.intrinsicW)
  const srcH = Number(info.intrinsicH)
  const srcAspect = srcW / srcH

  // Which page/image actually landed on the card. Without this, both pdf panes could
  // silently render the same fixture and every per-pane ratio assertion would still pass.
  record(
    `${prefix}.sourceIsFixture`,
    Math.abs(srcW - expectSrc.w) <= 1 && Math.abs(srcH - expectSrc.h) <= 1,
    `source ${srcW}x${srcH} (expected fixture ${expectSrc.w}x${expectSrc.h})`,
  )

  const contained = el.left >= boxL - 0.5 && el.right <= boxR + 0.5 && el.top >= boxT - 0.5 && el.bottom <= boxB + 0.5
  record(
    `${prefix}.contained`,
    contained,
    `content ${el.w.toFixed(1)}x${el.h.toFixed(1)} inside box ${boxW.toFixed(1)}x${boxH.toFixed(1)} (nothing outside = no crop)`,
  )

  // Predicted painted rect under contain, from the same measured numbers the CSS sees.
  const fitScale = Math.min(boxW / srcW, boxH / srcH)
  const fitW = srcW * fitScale
  const fitH = srcH * fitScale
  if (kind === 'pdf') {
    // The canvas' CSS box IS the painted page, so the predicted contain is directly checkable.
    const ratio = el.w / el.h
    record(`${prefix}.aspectPreserved`, Math.abs(ratio - srcAspect) < 0.02, `canvas ${ratio.toFixed(4)} vs page ${srcAspect.toFixed(4)}`)
    record(
      `${prefix}.paintedMatchesContain`,
      Math.abs(el.w - fitW) <= 1.5 && Math.abs(el.h - fitH) <= 1.5,
      `measured ${el.w.toFixed(1)}x${el.h.toFixed(1)} vs contain ${fitW.toFixed(1)}x${fitH.toFixed(1)}`,
    )
    const slack = Math.min(boxW - el.w, boxH - el.h)
    record(`${prefix}.fillsExactlyOneAxis`, slack <= 1.5 && slack >= -0.5, `slack=${slack.toFixed(2)}px (one axis touches the box edge)`)
  } else {
    record(`${prefix}.objectFitContain`, String(info.objectFit) === 'contain', `computed object-fit=${String(info.objectFit)}`)
    record(
      `${prefix}.imgBoxIsContentBox`,
      Math.abs(el.w - boxW) <= 1.5 && Math.abs(el.h - boxH) <= 1.5,
      `img box ${el.w.toFixed(1)}x${el.h.toFixed(1)} == thumb content box ${boxW.toFixed(1)}x${boxH.toFixed(1)}`,
    )
  }

  const pillBottom = name.bottom - card.top
  record(`${prefix}.pillClearsContent`, name.bottom <= el.top + 0.5, `pill bottom - content top = ${(name.bottom - el.top).toFixed(2)}px (>=0 means no overlap)`)
  record(`${prefix}.bandCoversPill`, padTop >= pillBottom - 0.5, `reserved band ${padTop.toFixed(1)}px >= pill bottom ${pillBottom.toFixed(1)}px`)
  record(`${prefix}.thumbVarUnset`, String(info.thumbVar) === '', `--ft-card-thumb-w=${JSON.stringify(info.thumbVar)} (media cards consume nothing from it)`)

  mediaRows.push({
    pane: paneId,
    kind,
    source: `${srcW}x${srcH}`,
    srcAspect: srcAspect.toFixed(3),
    box: `${boxW.toFixed(1)}x${boxH.toFixed(1)}`,
    painted: `${fitW.toFixed(1)}x${fitH.toFixed(1)}`,
    measured: kind === 'pdf' ? `${el.w.toFixed(1)}x${el.h.toFixed(1)}` : '(img box)',
    visibleFraction: ((fitW * fitH) / (boxW * boxH)).toFixed(3),
    pillClear: name.bottom <= el.top + 0.5 ? 'yes' : 'NO',
  })
}

/**
 * Write the two pdf card fixtures (Letter portrait + a wide landscape page) and hand them
 * to the renderer BEFORE any scenario runs. The media cards fetch their bytes once, on
 * mount, so the fixture map has to exist by then — setting it later would leave them on
 * the skeleton (or, worse, make both panes fall back to the PdfViewer pane's page).
 */
async function preparePdfCardFixtures(win: BrowserWindow): Promise<void> {
  const letter = writePdfFixture(612, 792)
  const wide = writePdfFixture(1600, 600)
  const dataUrl = (p: string): string => `data:application/pdf;base64,${readFileSync(p).toString('base64')}`
  await js(
    win,
    `window.__pdfCardDataUrls = ${JSON.stringify({
      'harness-pdf-letter': dataUrl(letter),
      'harness-pdf-wide': dataUrl(wide),
    })}; true`,
  )
}

/** Run the two pdf media cards (fixtures already handed over by preparePdfCardFixtures). */
async function pdfCardScenario(win: BrowserWindow): Promise<void> {
  await mediaCardScenario(win, {
    paneId: 'pdf-card-letter',
    readyFlag: '__pdfCardLetterReady',
    prefix: 'pdfCardLetter',
    kind: 'pdf',
    expectSrc: { w: 612, h: 792 },
  })
  await mediaCardScenario(win, {
    paneId: 'pdf-card-wide',
    readyFlag: '__pdfCardWideReady',
    prefix: 'pdfCardWide',
    kind: 'pdf',
    expectSrc: { w: 1600, h: 600 },
  })
}

/** Run the three image cards (tall 400x900, 16:9 1600x900, landscape 900x400). */
async function imageCardScenario(win: BrowserWindow): Promise<void> {
  await mediaCardScenario(win, {
    paneId: 'image-card-tall',
    readyFlag: '__imageCardTallReady',
    prefix: 'imageCardTall',
    kind: 'image',
    expectSrc: { w: 400, h: 900 },
  })
  await mediaCardScenario(win, {
    paneId: 'image-card-wide',
    readyFlag: '__imageCardWideReady',
    prefix: 'imageCardWide',
    kind: 'image',
    expectSrc: { w: 1600, h: 900 },
  })
  await mediaCardScenario(win, {
    paneId: 'image-card-land',
    readyFlag: '__imageCardLandReady',
    prefix: 'imageCardLand',
    kind: 'image',
    expectSrc: { w: 900, h: 400 },
  })
}

/** Raw measurement table for the lane report (printed before the summary). */
function printMediaTable(): void {
  if (mediaRows.length === 0) return
  console.log('\n=== media thumb measurement table: source aspect -> visible area')
  console.log('pane                kind   source      aspect  thumb box      painted(contain)  measured       visibleFrac  pillClear')
  for (const r of mediaRows) {
    console.log(
      `${String(r.pane).padEnd(19)} ${String(r.kind).padEnd(6)} ${String(r.source).padEnd(11)} ${String(r.srcAspect).padEnd(7)} ` +
        `${String(r.box).padEnd(14)} ${String(r.painted).padEnd(17)} ${String(r.measured).padEnd(14)} ${String(r.visibleFraction).padEnd(12)} ${String(r.pillClear)}`,
    )
  }
}

async function composerScenario(win: BrowserWindow, empty: boolean): Promise<void> {
  const tag = empty ? 'emptyList' : 'modelPresent'
  const mounted = await waitFor(win, `!!document.querySelector('#composer-pane .ft-composer-model')`)
  record(`composer.mount.${tag}`, mounted, `real ChatComposer Select (${tag})`)
  if (!mounted) return

  // Popup is portaled to <body>; open it through the antd selector's own mousedown path.
  await js(win, `(function(){
    const root = document.querySelector('#composer-pane .ft-composer-model');
    const sel = root && (root.querySelector('.ant-select-selector') || root);
    if (!sel) return;
    sel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    sel.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    sel.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  })()`)
  const opened = await waitFor(
    win,
    `document.querySelectorAll('.ft-composer-model-dropdown .ant-select-item-option').length > 0`,
    5000,
  )
  record(
    `composer.dropdown.${tag}`,
    opened,
    opened ? 'model dropdown rendered' : 'no .ft-composer-model-dropdown options after mousedown',
  )
  if (!opened) return

  const info = await js<{ count: number; text: string | null }>(win, `(function(){
    const rows = Array.from(document.querySelectorAll('.ft-composer-model-dropdown .ant-select-item-option'));
    const last = rows[rows.length - 1];
    const content = last && last.querySelector('.ant-select-item-option-content');
    return { count: rows.length, text: last ? (content ? content.textContent : last.textContent) : null };
  })()`)
  // The add row's label is `composer.model.addCustom` (「添加自定义模型」/「Add
  // custom model」) — the Settings→模型 page it jumps to is the custom-model page
  // only, so the row must not advertise "builtin providers" any more.
  const labelOk = info.text === '添加自定义模型' || info.text === 'Add custom model'
  record(
    `composer.lastRowLabel.${tag}`,
    labelOk,
    `rows=${info.count} last=${JSON.stringify(info.text)} (expect 添加自定义模型 / Add custom model)`,
  )

  // Clicking the last row must route to Settings→Model. The composer only fires
  // OPEN_SETTINGS_MODEL_EVENT for the sentinel value, so the observed event is the
  // proof that the last row carries it.
  await js(win, `(function(){
    const rows = Array.from(document.querySelectorAll('.ft-composer-model-dropdown .ant-select-item-option'));
    const last = rows[rows.length - 1];
    if (!last) return;
    last.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    last.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    last.click();
  })()`)
  const jumped = await waitFor(
    win,
    `window.__harnessState && window.__harnessState.settingsModelJump === true`,
    5000,
  )
  record(
    `composer.lastRowSentinel.${tag}`,
    jumped,
    `click last row -> OPEN_SETTINGS_MODEL_EVENT observed=${jumped} (expect true)`,
  )
}

async function messagesScenario(win: BrowserWindow): Promise<void> {
  const mounted = await waitFor(win, `!!document.querySelector('#messages-pane .ft-chat-messages')`)
  record('messages.mount', mounted, 'real MessageList mounted with fabricated session')
  if (!mounted) return

  // ── scrolled up: appending tokens must NOT yank the view back to the bottom ──
  const scrolledUp = await js<boolean>(win, `(function(){
    const el = document.querySelector('#messages-pane .ft-chat-messages');
    if (!el || el.scrollHeight <= el.clientHeight) return false;
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
    return true;
  })()`)
  if (!scrolledUp) {
    record('messages.stickWhenScrolledUp', false, 'transcript did not overflow the pane (scrollHeight <= clientHeight)')
  } else {
    for (let i = 0; i < 3; i++) {
      await js(win, `document.getElementById('messages-append').click()`)
      await sleep(120)
    }
    const top = await js<number>(win, `document.querySelector('#messages-pane .ft-chat-messages').scrollTop`)
    record(
      'messages.stickWhenScrolledUp',
      top === 0,
      `after 3 token appends with scrollTop=0 -> scrollTop=${top} (expect 0; a jump means the unconditional pin is back)`,
    )
  }

  // ── at the bottom: appending tokens must keep following ──
  const atBottom = await js<{ top: number; gap: number }>(win, `(function(){
    const el = document.querySelector('#messages-pane .ft-chat-messages');
    if (!el) return { top: -1, gap: -1 };
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
    return { top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight };
  })()`)
  await js(win, `document.getElementById('messages-append').click()`)
  await sleep(200)
  const follow = await js<{ top: number; gap: number }>(win, `(function(){
    const el = document.querySelector('#messages-pane .ft-chat-messages');
    if (!el) return { top: -1, gap: -1 };
    return { top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight };
  })()`)
  const followed = atBottom.gap <= 2 && follow.gap <= 2 && follow.top > 0
  record(
    'messages.followAtBottom',
    followed,
    `seeded gap=${atBottom.gap}, after append scrollTop=${follow.top} gap=${follow.gap} (expect gap<=2, scrollTop>0)`,
  )
}

async function main(): Promise<number> {
  const win = new BrowserWindow({
    show: true,
    width: 900,
    height: 1000,
    skipTaskbar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  // Renderer diagnostics: a failed/blocked async effect shows up here long before any
  // DOM assertion does. Electron >= 30 passes a single event object; older builds pass
  // (event, level, message). Handle both.
  const logConsole = (event: unknown, legacyLevel?: unknown, legacyMessage?: unknown): void => {
    const e = event as { level?: string | number; message?: string }
    const level = e?.level ?? legacyLevel
    const message = String(e?.message ?? legacyMessage ?? '')
    const isError = level === 2 || level === 3 || level === 'error' || level === 'warning'
    if (isError) console.log(`[renderer:${String(level)}] ${message.slice(0, 500)}`)
  }
  ;(win.webContents as unknown as { on: (n: string, f: (...a: unknown[]) => void) => void }).on('console-message', logConsole)
  win.webContents.on('render-process-gone', (_e, details) => console.log(`[renderer:gone] ${JSON.stringify(details)}`))
  win.webContents.on('unresponsive', () => console.log('[renderer:unresponsive]'))
  try {
    const harnessPath = resolveHarnessPath()
    if (!harnessPath) {
      record(
        'harness.boot',
        false,
        'harness.html not found (looked at out/renderer/harness.html relative to the main bundle and app.getAppPath()) — run "pnpm --filter fatiao-desktop build" first; this harness needs a built renderer',
      )
    } else {
      await win.loadFile(harnessPath)
      const ready = await waitFor(win, `window.__harnessReady === true`, 15000)
      record('harness.boot', ready, 'renderer harness mounted')
      if (!ready) {
        // Dump console errors to help diagnose a renderer boot failure.
        const body = await js<string>(win, `document.body && document.body.innerText`)
        record('harness.bootBody', false, body ? body.slice(0, 300) : 'no body text')
      } else {
        // Hand the media-card pdf fixtures over before any lazy gate can give up: the
        // cards fetch once, on mount.
        await preparePdfCardFixtures(win)
        // Old-editor scenarios (doc/sheet/deck) retired with their editors; the
        // surviving scenarios cover the md/csv/html editors plus the PDF viewer.
        await markdownScenario(win)
        await csvScenario(win)
        await webdeckScenario(win)
        await pdfScenario(win)
        await messagesScenario(win)
        await htmlCardScenario(win)
        await cardThumbScenario(win, { paneId: 'doc-card-pane', readyFlag: '__docCardReady', prefix: 'docCard', expectThumbVar: '640px' })
        await cardThumbScenario(win, { paneId: 'sheet-card-pane', readyFlag: '__sheetCardReady', prefix: 'sheetCard', expectThumbVar: '640px' })
        await cardThumbScenario(win, { paneId: 'file-text-pane', readyFlag: '__fileTextReady', prefix: 'fileText', expectThumbVar: '640px' })
        await cardThumbScenario(win, { paneId: 'doc-model-pane', readyFlag: '__docModelReady', prefix: 'docModel', expectThumbVar: '640px' })
        await cardThumbScenario(win, { paneId: 'deck-model-pane', readyFlag: '__deckModelReady', prefix: 'deckModel', expectThumbVar: '1920px' })
        await pdfCardScenario(win)
        await imageCardScenario(win)
        await composerScenario(win, false)

        // `useChatModelOptions` caches its option list at module scope, so the
        // zero-model case needs a fresh page: reload with the stub returning [].
        await win.loadFile(harnessPath, { query: { models: 'empty' } })
        const readyEmpty = await waitFor(win, `window.__harnessReady === true`, 15000)
        record('harness.boot.emptyModels', readyEmpty, 'renderer harness re-mounted with ?models=empty')
        if (readyEmpty) await composerScenario(win, true)
      }
    }
  } catch (e) {
    record('harness.crash', false, e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e))
  } finally {
    try {
      win.destroy()
    } catch {
      /* ignore */
    }
  }

  const failed = results.filter((r) => !r.pass)
  printMediaTable()
  const report = {
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    results,
  }
  const reportPath = join(tmpdir(), 'fatiao-renderer-clicks-e2e-report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} total=${report.total}`)
  console.log(`report: ${reportPath}`)
  if (failed.length) {
    console.log('FAILED:')
    for (const f of failed) console.log(` - ${f.name}: ${f.detail.slice(0, 200)}`)
  }
  return failed.length === 0 ? 0 : 1
}

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err))
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason))
app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('rendererClicksE2e crashed', e)
    code = 1
  } finally {
    app.exit(code)
  }
})

app.on('window-all-closed', () => {
  /* keep alive; app.exit(code) in finally */
})
