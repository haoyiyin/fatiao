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
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

type Result = { name: string; pass: boolean; detail: string }
const results: Result[] = []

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

function findPdf(): string | null {
  const candidates = [
    resolve(process.cwd(), 'resources/skills/research-paper-writing/templates/icml2026/example_paper.pdf'),
    resolve(process.cwd(), 'apps/desktop/resources/skills/research-paper-writing/templates/icml2026/example_paper.pdf'),
    resolve(__dirname, '../../resources/skills/research-paper-writing/templates/icml2026/example_paper.pdf'),
    resolve(__dirname, '../../apps/desktop/resources/skills/research-paper-writing/templates/icml2026/example_paper.pdf'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

async function docScenario(win: BrowserWindow): Promise<void> {
  const mounted = await waitFor(win, `!!document.querySelector('#doc-pane .bp-doc-contentEditable')`)
  record('doc.render', mounted, 'contentEditable mounted in real renderer')
  if (!mounted) return

  // Focus + select-all (Ctrl+A → SELECT_ALL_COMMAND → $selectAll) so the Bold
  // click has a real non-collapsed selection to act on.
  await js(win, `(function(){
    const ce = document.querySelector('#doc-pane .bp-doc-contentEditable');
    ce.focus();
    ce.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true }));
  })()`)
  await sleep(250)

  // Real click on the toolbar Bold button.
  const clicked = await js<boolean>(win, `(function(){
    const b = document.querySelector('#doc-pane button[aria-label="Bold"]');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`)
  record('doc.boldClick', clicked, 'Bold button clickable and clicked')
  await sleep(250)

  const docModel = await js<{ blocks?: Array<{ runs?: Array<{ text?: string; bold?: boolean }> }> } | null>(
    win,
    `(window.__harnessState && window.__harnessState.docModel) || null`,
  )
  const runs = docModel?.blocks?.[0]?.runs ?? []
  const boldRun = runs.some((r) => r.bold === true)
  record('doc.boldApplied', boldRun, `model runs=${JSON.stringify(runs)}`)

  // Also assert the rendered DOM actually got a bold node (fontWeight ≥ 600).
  const domBold = await js<boolean>(win, `(function(){
    const ce = document.querySelector('#doc-pane .bp-doc-contentEditable');
    const el = ce.querySelector('strong, .bp-lex-bold');
    if (!el) return false;
    const w = getComputedStyle(el).fontWeight;
    return w === 'bold' || Number(w) >= 600;
  })()`)
  record('doc.boldDom', domBold, 'bold rendered as <strong>/bp-lex-bold with fontWeight≥600')

  // Underline: Lexical pulls bold/italic out as <strong>/<em> by itself, but underline and
  // strikethrough have NO semantic element — they are rendered purely through the theme class that
  // DocEditor's editorConfig points at. If that class has no CSS rule the format lands in the model
  // while the screen shows nothing, which is exactly how "the underline button stopped working"
  // was reported. Assert the rendered node's computed decoration, not just the model.
  const uClicked = await js<boolean>(win, `(function(){
    const b = document.querySelector('#doc-pane button[aria-label="Underline"]');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`)
  record('doc.underlineClick', uClicked, 'Underline button clickable and clicked')
  await sleep(300)

  const underlineModel = await js<boolean>(win, `(function(){
    const m = window.__harnessState && window.__harnessState.docModel;
    const runs = (m && m.blocks && m.blocks[0] && m.blocks[0].runs) || [];
    return runs.some(function(r){ return r.underline === true });
  })()`)
  record('doc.underlineApplied', underlineModel, 'model carries underline:true after the click')

  const underlineDom = await js<string>(win, `(function(){
    const ce = document.querySelector('#doc-pane .bp-doc-contentEditable');
    const el = ce.querySelector('.bp-lex-underline, u');
    if (!el) return 'no underlined element in DOM';
    const cs = getComputedStyle(el);
    return 'class=' + el.className + ' decoration=' + (cs.textDecorationLine || cs.textDecoration);
  })()`)
  record('doc.underlineVisible', /decoration=.*underline/.test(underlineDom), underlineDom)

  // Delete: select-all then Backspace must actually remove text. registerRichText is
  // what wires KEY_BACKSPACE→DELETE_CHARACTER→REMOVE_TEXT; without it, Backspace
  // silently does nothing (the reported bug). We assert on the rendered DOM text
  // because a full delete empties the editor and OnChangePlugin skips empty states,
  // so the model would keep the pre-delete text.
  await js(win, `(function(){
    const ce = document.querySelector('#doc-pane .bp-doc-contentEditable');
    ce.focus();
    ce.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true }));
  })()`)
  await sleep(200)
  const beforeDelete = await js<string>(win, `document.querySelector('#doc-pane .bp-doc-contentEditable').textContent || ''`)
  await js(win, `(function(){
    const ce = document.querySelector('#doc-pane .bp-doc-contentEditable');
    ce.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', bubbles: true, cancelable: true }));
  })()`)
  await sleep(250)
  const afterDelete = await js<string>(win, `document.querySelector('#doc-pane .bp-doc-contentEditable').textContent || ''`)
  record(
    'doc.deleteChar',
    (afterDelete ?? '').length < (beforeDelete ?? '').length && (beforeDelete ?? '').length > 0,
    `before=${JSON.stringify(beforeDelete)} after=${JSON.stringify(afterDelete)}`,
  )
}

// Predicate builder: read the A1 cell style from the captured sheet model.
function cellStylePred(expr: string): string {
  return `(function(){const m=window.__harnessState&&window.__harnessState.sheetModel;const c=m&&m.sheets&&m.sheets[0]&&(m.sheets[0].cells||[]).find(function(x){return x.ref==='A1'});const s=c&&c.style;return !!(${expr});})()`
}

async function sheetScenario(win: BrowserWindow): Promise<void> {
  const mounted = await waitFor(win, `!!document.querySelector('#sheet-pane input[data-bp-row="1"][data-bp-col="1"]')`)
  record('sheet.render', mounted, 'grid input mounted in real renderer')
  if (!mounted) return

  // Focus A1 → sticky focus (focusedKey) enables the toolbar.
  await js(win, `(function(){
    const inp = document.querySelector('#sheet-pane input[data-bp-row="1"][data-bp-col="1"]');
    inp.focus();
  })()`)
  await sleep(150)

  const boldEnabled = await js<boolean>(win, `(function(){
    const b = document.querySelector('#sheet-pane button[aria-label="Bold"]');
    return b && !b.disabled;
  })()`)
  record('sheet.boldEnabled', boldEnabled, 'Bold enabled after focusing a cell (sticky focus)')

  // Each style op is followed by a poll on the model so the next op always sees the
  // re-rendered cell — programmatic clicks would otherwise race React's state flush.
  await js(win, `document.querySelector('#sheet-pane button[aria-label="Bold"]').click()`)
  const boldOk = await waitFor(win, cellStylePred(`s.font && s.font.bold === true`), 5000)
  record('sheet.boldApplied', boldOk, 'font.bold landed on A1')

  await js(win, `document.querySelector('#sheet-pane button[aria-label="Fill #FFEB3B"]').click()`)
  const fillOk = await waitFor(win, cellStylePred(`s.fill && s.fill.fgColor === '#FFEB3B'`), 5000)
  record('sheet.fillApplied', fillOk, 'fill #FFEB3B landed on A1')

  // A filled cell must not keep the theme text colour: --ft-text is white in dark mode, so a light
  // fill (this swatch, Excel's own white) rendered white-on-white. The colour now comes from the
  // fill's luminance, so the assertion is theme-independent.
  const fillTextColor = await js<string>(win, `(function(){
    const inp = document.querySelector('#sheet-pane input[data-bp-row="1"][data-bp-col="1"]');
    return getComputedStyle(inp).color;
  })()`)
  const fillTextDark = (function () {
    const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(fillTextColor || '')
    if (!m) return false
    return Number(m[1]) < 128 && Number(m[2]) < 128 && Number(m[3]) < 128
  })()
  record('sheet.cellTextOnLightFill', fillTextDark, `text colour on the #FFEB3B fill = ${fillTextColor} (must be dark)`)

  const unfilledInline = await js<string>(win, `(function(){
    // B1 (row 0, col 1) — the harness grid is 3×3 (maxRow/maxCol = 3) with only A1 populated,
    // so this cell exists and is unfilled. The old probe pointed at row 4, which the 3-row
    // harness never renders (data-bp-row is displayRow = row index + 1, so 1..3 only) → "missing".
    const inp = document.querySelector('#sheet-pane input[data-bp-row="1"][data-bp-col="2"]');
    return inp ? (inp.style.color || '') : 'missing';
  })()`)
  record('sheet.noForcedColorWithoutFill', unfilledInline === '', `unfilled cell inline color = ${JSON.stringify(unfilledInline)} (empty = the theme decides)`)

  await js(win, `document.querySelector('#sheet-pane button[aria-label="Align center"]').click()`)
  const alignOk = await waitFor(win, cellStylePred(`s.alignment && s.alignment.horizontal === 'center'`), 5000)
  record('sheet.alignApplied', alignOk, 'alignment center landed on A1')

  await js(win, `(function(){
    const sel = document.querySelector('#sheet-pane select[aria-label="Number format"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, '0.00');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
  const numFmtOk = await waitFor(win, cellStylePred(`s.numFmt === '0.00'`), 5000)
  record('sheet.numFmtApplied', numFmtOk, 'numFmt 0.00 landed on A1')

  const finalCell = await js<{ style?: { font?: { bold?: boolean }; fill?: { fgColor?: string }; alignment?: { horizontal?: string }; numFmt?: string } } | null>(
    win,
    `(function(){const m=window.__harnessState&&window.__harnessState.sheetModel;const c=m&&m.sheets&&m.sheets[0]&&(m.sheets[0].cells||[]).find(function(x){return x.ref==='A1'});return c||null})()`,
  )
  record('sheet.allStylesPersist', finalCell?.style?.font?.bold === true && finalCell?.style?.fill?.fgColor === '#FFEB3B' && finalCell?.style?.alignment?.horizontal === 'center' && finalCell?.style?.numFmt === '0.00', `final style=${JSON.stringify(finalCell?.style ?? null)}`)

  // Rendered DOM: the cell input should now be bold + centered + filled.
  const domStyle = await js<{ fontWeight?: string; textAlign?: string; background?: string }>(win, `(function(){
    const inp = document.querySelector('#sheet-pane input[data-bp-row="1"][data-bp-col="1"]');
    const cs = getComputedStyle(inp);
    return { fontWeight: cs.fontWeight, textAlign: cs.textAlign, background: inp.style.background || cs.backgroundColor };
  })()`)
  record(
    'sheet.boldDom',
    domStyle?.fontWeight === '700' || domStyle?.fontWeight === 'bold',
    `cell fontWeight=${domStyle?.fontWeight}`,
  )
  record('sheet.alignDom', domStyle?.textAlign === 'center', `cell textAlign=${domStyle?.textAlign}`)
}

async function pdfScenario(win: BrowserWindow): Promise<void> {
  const pdfPath = findPdf()
  if (!pdfPath) {
    record('pdf.render', false, 'no fixture PDF found')
    return
  }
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

async function docSelectScenario(win: BrowserWindow): Promise<void> {
  // The three native <select> controls in the doc toolbar are the one control class a real user
  // cannot exercise through a synthetic click: opening a native dropdown is an OS popup. What CAN be
  // reproduced is the part that breaks them — a real mousedown on the select blurs the
  // contentEditable, which is what resets the toolbar state (and with it `disabled`/`value`). This
  // scenario dispatches a real mousedown first, then a real change, and asserts the style lands in
  // the model; a fake value-set with no mousedown would prove nothing (that was the earlier gap).
  const focused = await js<boolean>(win, `(function(){
    const ce = document.querySelector('#doc-pane .bp-doc-contentEditable');
    if (!ce) return false;
    ce.focus();
    ce.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true }));
    return true;
  })()`)
  if (!focused) {
    record('doc.select.focus', false, 'contentEditable missing')
    return
  }
  await sleep(250)

  const before = await js<{ disabled: boolean; value: string; options: number } | null>(
    win,
    `(function(){
      const s = document.querySelector('#doc-pane select[aria-label="Font size"]');
      if (!s) return null;
      return { disabled: s.disabled, value: s.value, options: s.options.length };
    })()`,
  )
  record('doc.select.found', !!before, `font-size select: ${JSON.stringify(before)}`)
  if (!before) return

  const afterMouseDown = await js<{ disabled: boolean; value: string } | null>(win, `(function(){
    const s = document.querySelector('#doc-pane select[aria-label="Font size"]');
    if (!s) return null;
    // A real user press: this is what steals focus from the contentEditable.
    s.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    return { disabled: s.disabled, value: s.value };
  })()`)
  record(
    'doc.select.survivesMouseDown',
    !!afterMouseDown && afterMouseDown.disabled === false,
    `after real mousedown: ${JSON.stringify(afterMouseDown)} (disabled=true means the control self-disables on focus loss)`,
  )
  await sleep(150)

  const modelAfterA = await js<string>(win, `JSON.stringify((window.__harnessState && window.__harnessState.docModel) || null)`)
  // The snapshot is only populated once the editor pushes a draft; at boot it is still null.
  record('doc.select.modelAfterCtrlA', modelAfterA === 'null' || /Hello world/.test(modelAfterA), `after focus+ctrlA: ${modelAfterA.slice(0, 200)}`)

  const applied = await js<{ changed: boolean; disabledNow: boolean; valueNow: string } | null>(win, `(function(){
    const s = document.querySelector('#doc-pane select[aria-label="Font size"]');
    if (!s) return null;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(s, '24');
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return { changed: true, disabledNow: s.disabled, valueNow: s.value };
  })()`)
  const modelAfterMouseDown = await js<string>(win, `JSON.stringify((window.__harnessState && window.__harnessState.docModel) || null)`)
  record('doc.select.modelAfterMouseDown', /Hello world/.test(modelAfterMouseDown), `after mousedown: ${modelAfterMouseDown.slice(0, 200)}`)
  // The shell saves on a 900ms debounce, so the model snapshot lands after that — wait past it.
  await sleep(1400)

  const model = await js<{ blocks?: Array<{ runs?: Array<{ text?: string; size?: number }> }> } | null>(
    win,
    `(window.__harnessState && window.__harnessState.docModel) || null`,
  )
  const runs = model?.blocks?.[0]?.runs ?? []
  const sized = runs.filter((r) => r.size === 24)
  record(
    'doc.select.applied',
    sized.length > 0,
    `after mousedown+change: ${JSON.stringify(applied)} | model=${JSON.stringify(model)?.slice(0, 400)}`,
  )

  // The select must also keep showing what was applied (a reset would mean the controlled value
  // fought the user).
  const valueKept = await js<string>(win, `(function(){
    const s = document.querySelector('#doc-pane select[aria-label="Font size"]');
    return s ? s.value : 'missing';
  })()`)
  record('doc.select.valueKept', valueKept === '24', `select value after apply = ${JSON.stringify(valueKept)}`)
}

async function deckScenario(win: BrowserWindow): Promise<void> {
  const mounted = await waitFor(win, `!!document.querySelector('#deck-pane .bp-deck-stage-iframe')`)
  record('deck.render', mounted, 'deck stage iframe mounted in real renderer')
  if (!mounted) return
  const snapshot = await js<{ srcdoc: string }>(win, `(function(){
    const el = document.querySelector('#deck-pane .bp-deck-stage-iframe');
    window.__deckBeforeEl = el;
    return { srcdoc: el ? el.getAttribute('srcdoc') || '' : '' };
  })()`)
  record('deck.snapshot', !!snapshot, `stage srcdoc len=${(snapshot?.srcdoc ?? '').length}`)
  await js(win, `(function(){ if (typeof window.__renderDeck === 'function') window.__renderDeck(); })()`)
  await sleep(600)
  const after = await js<{ sameEl: boolean; modelLine: string; srcdocLen: number }>(win, `(function(){
    const el = document.querySelector('#deck-pane .bp-deck-stage-iframe');
    const m = window.__harnessState && window.__harnessState.deckModel;
    const line = m && m.slides && m.slides[0] && m.slides[0].blocks && m.slides[0].blocks[0] && m.slides[0].blocks[0].lines && m.slides[0].blocks[0].lines[0] || '';
    return { sameEl: el === window.__deckBeforeEl, modelLine: String(line), srcdocLen: el ? (el.getAttribute('srcdoc') || '').length : 0 };
  })()`)
  record('deck.noRemountOnEdit', after.sameEl === true, `sameEl=${after.sameEl} modelLine=${JSON.stringify(after.modelLine)}`)
  record('deck.modelUpdated', after.modelLine === 'edited once', `modelLine=${JSON.stringify(after.modelLine)} (proves edit actually fired)`)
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
  try {
    const harnessPath = join(__dirname, '../renderer/harness.html')
    await win.loadFile(harnessPath)
    const ready = await waitFor(win, `window.__harnessReady === true`, 15000)
    record('harness.boot', ready, 'renderer harness mounted')
    if (!ready) {
      // Dump console errors to help diagnose a renderer boot failure.
      const body = await js<string>(win, `document.body && document.body.innerText`)
      record('harness.bootBody', false, body ? body.slice(0, 300) : 'no body text')
    }

    // Select scenario FIRST: docScenario's delete test empties the document, so the native-select
    // case needs the initial text still present.
    await docSelectScenario(win)
    await docScenario(win)
    await sheetScenario(win)
    await deckScenario(win)
    await pdfScenario(win)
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
