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
 * HTML artifact card: non-previewable HTML takes the compact file bubble (not the
 * deleted 16:9 iframe thumbnail), preserves the filename extension, shows its size,
 * and clicking it still opens the artifact.
 */
async function htmlCardScenario(win: BrowserWindow): Promise<void> {
  await js(win, `(function(){
    const p = document.getElementById('html-card-pane');
    if (p) p.scrollIntoView({ block: 'center' });
    return true;
  })()`)
  const ready = await waitFor(win, `window.__htmlCardReady === true`, 20000)
  record('htmlCard.ready', ready, 'compact file bubble mounted')
  if (!ready) return

  const info = await js<Record<string, unknown>>(win, `(function(){
    try {
      const pane = document.getElementById('html-card-pane');
      const card = pane && pane.querySelector('.ft-artifact-card');
      if (!card) return { err: 'no .ft-artifact-card in #html-card-pane' };
      const name = card.querySelector('.ft-artifact-card-name');
      const size = card.querySelector('.ft-artifact-card-size');
      const icon = card.querySelector('.ft-artifact-card-icon');
      const rb = card.getBoundingClientRect();
      return {
        tag: card.tagName,
        role: card.getAttribute('role'),
        tabIndex: card.getAttribute('tabindex'),
        isBubble: card.classList.contains('ft-artifact-card--bubble'),
        hasIframe: !!card.querySelector('iframe'),
        hasIcon: !!icon,
        nameText: name ? (name.textContent || '').trim() : null,
        sizeText: size ? (size.textContent || '').trim() : null,
        width: +rb.width.toFixed(1),
        height: +rb.height.toFixed(1),
      };
    } catch (e) { return { err: String(e) }; }
  })()`)
  if (info.err) {
    record('htmlCard.dom', false, `probe err=${String(info.err)}`)
    return
  }
  record('htmlCard.isDiv', info.tag === 'DIV' && info.role === 'button', `tag=${String(info.tag)} role=${String(info.role)}`)
  record('htmlCard.bubbleMode', info.isBubble === true && info.hasIframe === false, `bubble=${String(info.isBubble)} iframe=${String(info.hasIframe)}`)
  record('htmlCard.hasIcon', info.hasIcon === true, `FileOutlined=${String(info.hasIcon)}`)
  record(
    'htmlCard.namePreservesExtension',
    typeof info.nameText === 'string' && info.nameText.includes('harness-deck.html'),
    `name=${JSON.stringify(info.nameText)} (extension must be preserved)`,
  )
  record('htmlCard.sizeShown', info.sizeText === '4.0 KB', `size=${JSON.stringify(info.sizeText)}`)
  record(
    'htmlCard.compactWidth',
    Number(info.width) > 40 && Number(info.width) <= 322,
    `width=${String(info.width)} height=${String(info.height)} (fit-content, capped at 320px; no 440px lock)`,
  )

  const opened = await js<boolean>(win, `(function(){
    const c = document.getElementById('html-card-pane').querySelector('.ft-artifact-card');
    c.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return window.__htmlCardOpened === true;
  })()`)
  record('htmlCard.clickOpens', opened, 'clicking the bubble opens the artifact')
}

/**
 * Non-media artifact cards (document/sheet/file/doc-model/deck-model) now take the
 * compact file bubble with preserved filename extension and metadata bar.
 */
async function cardThumbScenario(
  win: BrowserWindow,
  opts: { paneId: string; readyFlag: string; prefix: string; expectName: string; expectSize: string },
): Promise<void> {
  const { paneId, readyFlag, prefix, expectName, expectSize } = opts
  await js(win, `(function(){
    const p = document.getElementById(${JSON.stringify(paneId)});
    if (p) p.scrollIntoView({ block: 'center' });
    return true;
  })()`)
  const ready = await waitFor(win, `window[${JSON.stringify(readyFlag)}] === true`, 20000)
  record(`${prefix}.ready`, ready, 'compact file bubble mounted')
  if (!ready) return

  const info = await js<Record<string, unknown>>(win, `(function(){
    try {
      const pane = document.getElementById(${JSON.stringify(paneId)});
      if (!pane) return { err: 'no pane ' + ${JSON.stringify(paneId)} };
      const card = pane.querySelector('.ft-artifact-card');
      if (!card) return { err: 'no .ft-artifact-card in ' + ${JSON.stringify(paneId)} };
      const name = card.querySelector('.ft-artifact-card-name');
      const size = card.querySelector('.ft-artifact-card-size');
      const icon = card.querySelector('.ft-artifact-card-icon');
      const rb = card.getBoundingClientRect();
      return {
        isBubble: card.classList.contains('ft-artifact-card--bubble'),
        hasIframe: !!card.querySelector('iframe'),
        hasIcon: !!icon,
        role: card.getAttribute('role'),
        tabIndex: card.getAttribute('tabindex'),
        nameText: name ? (name.textContent || '').trim() : null,
        sizeText: size ? (size.textContent || '').trim() : null,
        width: +rb.width.toFixed(1),
        height: +rb.height.toFixed(1),
      };
    } catch (e) { return { err: String(e) }; }
  })()`)
  if (info.err) {
    record(`${prefix}.dom`, false, `probe err=${String(info.err)}`)
    return
  }
  record(
    `${prefix}.bubbleMode`,
    info.isBubble === true && info.hasIframe === false && info.hasIcon === true,
    `bubble=${String(info.isBubble)} iframe=${String(info.hasIframe)} icon=${String(info.hasIcon)}`,
  )
  record(
    `${prefix}.name`,
    info.nameText === expectName || String(info.nameText).endsWith(expectName),
    `name=${JSON.stringify(info.nameText)} (expect ${JSON.stringify(expectName)})`,
  )
  record(`${prefix}.size`, info.sizeText === expectSize, `size=${JSON.stringify(info.sizeText)} (expect ${JSON.stringify(expectSize)})`)
  record(
    `${prefix}.compact`,
    Number(info.width) > 40 && Number(info.width) <= 322 && Number(info.height) <= 80,
    `width=${String(info.width)} height=${String(info.height)} (single compact row, no 16:9 lock)`,
  )
  record(`${prefix}.accessible`, info.role === 'button' && info.tabIndex === '0', `role=${String(info.role)} tabIndex=${String(info.tabIndex)}`)
}

async function probeMediaCard(win: BrowserWindow, paneId: string): Promise<Record<string, unknown>> {
  return js<Record<string, unknown>>(win, `(function(){
    try {
      const pane = document.getElementById(${JSON.stringify(paneId)});
      if (!pane) return { err: 'no pane ' + ${JSON.stringify(paneId)} };
      const card = pane.querySelector('.ft-artifact-card--media');
      const stage = pane.querySelector('.ft-artifact-card-media');
      const footer = pane.querySelector('.ft-artifact-card-footer');
      const name = pane.querySelector('.ft-artifact-card-name');
      const size = pane.querySelector('.ft-artifact-card-size');
      const save = pane.querySelector('.ft-artifact-card-save');
      const el = pane.querySelector('.ft-pdf-thumb-canvas') || (stage && stage.querySelector('img'));
      if (!card || !stage || !footer || !name || !el) {
        return { err: 'missing nodes in ' + ${JSON.stringify(paneId)} + ' :: ' + pane.innerHTML.slice(0, 240) };
      }
      const r = (n) => {
        const b = n.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height, top: b.top, bottom: b.bottom, left: b.left, right: b.right };
      };
      const ecs = getComputedStyle(el);
      return {
        tag: el.tagName,
        card: r(card), stage: r(stage), footer: r(footer), name: r(name), el: r(el),
        objectFit: ecs.objectFit,
        intrinsicW: el.tagName === 'CANVAS' ? el.width : el.naturalWidth,
        intrinsicH: el.tagName === 'CANVAS' ? el.height : el.naturalHeight,
        stageLoading: stage.classList.contains('ft-artifact-card-media--loading'),
        sizeText: size ? (size.textContent || '').trim() : '',
        nameText: name.textContent || '',
        saveId: save ? save.getAttribute('data-ft-artifact-save') : null,
        cardClass: card.className,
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
  type Box = { x: number; y: number; w: number; h: number; top: number; bottom: number; left: number; right: number }
  const box = (v: unknown): Box => v as Box
  const card = box(info.card)
  const stage = box(info.stage)
  const footer = box(info.footer)
  const name = box(info.name)
  const el = box(info.el)
  const srcW = Number(info.intrinsicW)
  const srcH = Number(info.intrinsicH)
  const srcAspect = srcW / srcH

  // Expected geometry from the pure contract (max 280x220, min footprint 120x48, no upscale).
  const scale = Math.min(1, 280 / srcW, 220 / srcH)
  const expectImgW = Math.max(1, Math.round(srcW * scale))
  const expectImgH = Math.max(1, Math.round(srcH * scale))
  const expectBoxW = Math.min(280, Math.max(expectImgW, 120))
  const expectBoxH = Math.min(220, Math.max(expectImgH, 48))

  record(
    `${prefix}.sourceIsFixture`,
    Math.abs(srcW - expectSrc.w) <= 1 && Math.abs(srcH - expectSrc.h) <= 1,
    `source ${srcW}x${srcH} (expected fixture ${expectSrc.w}x${expectSrc.h})`,
  )
  record(
    `${prefix}.stageScaledBox`,
    Math.abs(stage.w - expectBoxW) <= 1.5 && Math.abs(stage.h - expectBoxH) <= 1.5,
    `stage ${stage.w.toFixed(1)}x${stage.h.toFixed(1)} (expected ${expectBoxW}x${expectBoxH})`,
  )
  record(
    `${prefix}.mediaScaledNoUpscale`,
    Math.abs(el.w - expectImgW) <= 1.5 && Math.abs(el.h - expectImgH) <= 1.5 &&
      el.w <= srcW + 0.5 && el.h <= srcH + 0.5 && expectImgW <= 280 && expectImgH <= 220,
    `${kind} rendered ${el.w.toFixed(1)}x${el.h.toFixed(1)} (expected ${expectImgW}x${expectImgH}, source ${srcW}x${srcH})`,
  )
  record(
    `${prefix}.contained`,
    el.left >= stage.left - 0.5 && el.right <= stage.right + 0.5 &&
      el.top >= stage.top - 0.5 && el.bottom <= stage.bottom + 0.5,
    `content ${el.w.toFixed(1)}x${el.h.toFixed(1)} inside stage ${stage.w.toFixed(1)}x${stage.h.toFixed(1)}`,
  )
  if (kind === 'pdf') {
    record(
      `${prefix}.aspectPreserved`,
      Math.abs(el.w / el.h - srcAspect) < 0.03,
      `canvas ratio ${(el.w / el.h).toFixed(3)} vs page ${srcAspect.toFixed(3)}`,
    )
  } else {
    record(`${prefix}.objectFitContain`, String(info.objectFit) === 'contain', `computed object-fit=${String(info.objectFit)}`)
  }
  record(
    `${prefix}.footerBelowStage`,
    footer.top >= stage.bottom - 0.5 && name.top >= stage.bottom - 0.5,
    `footer.top=${footer.top.toFixed(1)} stage.bottom=${stage.bottom.toFixed(1)} (metadata bar must not overlap pixels)`,
  )
  record(
    `${prefix}.nameInFooter`,
    name.top >= footer.top - 0.5 && name.bottom <= footer.bottom + 0.5 && name.left >= footer.left - 0.5,
    `name ${name.left.toFixed(1)},${name.top.toFixed(1)} ${name.w.toFixed(1)}x${name.h.toFixed(1)} in footer`,
  )
  record(
    `${prefix}.sizeShown`,
    typeof info.sizeText === 'string' && info.sizeText.length > 0,
    `size=${JSON.stringify(info.sizeText)}`,
  )
  record(
    `${prefix}.saveButton`,
    info.saveId === paneId.replace(/^.*-card-/, 'harness-') || (typeof info.saveId === 'string' && info.saveId.length > 0),
    `data-ft-artifact-save=${JSON.stringify(info.saveId)}`,
  )
  record(
    `${prefix}.cardCompact`,
    card.w <= 282.5 && card.h >= stage.h + footer.h - 1.5 && !String(info.cardClass).includes('ft-artifact-card--bubble'),
    `card ${card.w.toFixed(1)}x${card.h.toFixed(1)} (media mode, max 280px box + footer)`,
  )

  mediaRows.push({
    pane: paneId,
    kind,
    source: `${srcW}x${srcH}`,
    srcAspect: srcAspect.toFixed(3),
    box: `${stage.w.toFixed(1)}x${stage.h.toFixed(1)}`,
    painted: `${expectImgW}x${expectImgH}`,
    measured: `${el.w.toFixed(1)}x${el.h.toFixed(1)}`,
    visibleFraction: ((el.w * el.h) / (stage.w * stage.h)).toFixed(3),
    footerClear: footer.top >= stage.bottom - 0.5 ? 'yes' : 'NO',
  })
}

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
  await mediaCardScenario(win, {
    paneId: 'image-card-tiny',
    readyFlag: '__imageCardTinyReady',
    prefix: 'imageCardTiny',
    kind: 'image',
    expectSrc: { w: 24, h: 24 },
  })
}

/** Raw measurement table for the lane report (printed before the summary). */
function printMediaTable(): void {
  if (mediaRows.length === 0) return
  console.log('\n=== media thumb measurement table: source -> scaled stage -> painted')
  console.log('pane                kind   source      aspect  stage        painted     measured       fillFrac  footerClear')
  for (const r of mediaRows) {
    console.log(
      `${String(r.pane).padEnd(19)} ${String(r.kind).padEnd(6)} ${String(r.source).padEnd(11)} ${String(r.srcAspect).padEnd(7)} ` +
        `${String(r.box).padEnd(12)} ${String(r.painted).padEnd(11)} ${String(r.measured).padEnd(14)} ${String(r.visibleFraction).padEnd(9)} ${String(r.footerClear)}`,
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
        await cardThumbScenario(win, { paneId: 'doc-card-pane', readyFlag: '__docCardReady', prefix: 'docCard', expectName: 'harness-doc.md', expectSize: '2.0 KB' })
        await cardThumbScenario(win, { paneId: 'sheet-card-pane', readyFlag: '__sheetCardReady', prefix: 'sheetCard', expectName: 'harness-sheet.xlsx', expectSize: '8.0 KB' })
        await cardThumbScenario(win, { paneId: 'file-text-pane', readyFlag: '__fileTextReady', prefix: 'fileText', expectName: 'harness-notes.txt', expectSize: '1.0 KB' })
        await cardThumbScenario(win, { paneId: 'doc-model-pane', readyFlag: '__docModelReady', prefix: 'docModel', expectName: 'harness-doc.docx', expectSize: '3.0 KB' })
        await cardThumbScenario(win, { paneId: 'deck-model-pane', readyFlag: '__deckModelReady', prefix: 'deckModel', expectName: 'harness-deck.pptx', expectSize: '5.0 KB' })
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
