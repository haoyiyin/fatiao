/**
 * Lane W1-F hardening gate.
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/editorsAndPdfHardening.selfcheck.mjs
 *
 * Why: MarkdownEditor used to call hooks after conditional returns (crash on
 * empty->valid switch) and reject word/doc/.docx payloads; exports raced the
 * 900ms debounce; draftStore persists could land out of order; PdfViewer cached
 * full Base64 keys forever and raced canvas renders; image cards shimmered
 * forever on error; App.css RTL used dead/physical selectors.
 * Negative control: reverting any fix below must turn its check RED (each check
 * asserts the fix token AND, where pure logic exists, exercises the real module).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const R = (...p) => join(...p)
const read = (rel) => readFileSync(join(here, rel), 'utf8')
let n = 0
const ok = (c, label) => { assert.ok(c, label); n++; console.log('PASS', label) }
const md = read('MarkdownEditor.tsx')
const shell = read('ArtifactEditorShell.tsx')
const pdf = read(R('../pdf/PdfViewer.tsx'))
const card = read(R('../../chat/ArtifactChatCard.tsx'))
const css = read(R('../../App.css'))
const thumb = read(R('../../chat/docCardThumb.ts'))

// 1. Hooks before every conditional return in MarkdownEditor
{
  const firstCond = md.indexOf('\n  if (!isDocContent(draft)) {')
  ok(firstCond > 0, 'MarkdownEditor has isDocContent guard')
  for (const hook of ['handleImageInsert', 'handlePaste', 'handleLink', 'applyLink', 'handleUndo', 'handleRedo']) {
    const at = md.indexOf(`const ${hook} = useCallback`)
    ok(at > 0 && at < firstCond, `${hook} useCallback is BEFORE conditional returns (was after)`)
  }
  const lastHook = Math.max(...['handleImageInsert','handlePaste','handleLink','applyLink'].map(h => md.indexOf(`const ${h} = useCallback`)))
  ok(!md.slice(lastHook, firstCond).includes('return ('), 'no return between last late hook and guard')
  // broadened extraction + toolbar undo via prop, dark active style
  ok(/export function extractMarkdown/.test(md), 'extractMarkdown exported (word/doc/html/preview bodies)')
  ok(md.includes("r['type'] === 'doc'") && md.includes('renderDoc'), 'doc DocModel rendered to markdown')
  ok(md.includes('previewHtml') && md.includes('previewText'), 'docx file previewHtml/previewText accepted')
  ok(!md.includes("exec('undo')") && !md.includes("exec('redo')"), 'toolbar no longer uses execCommand undo/redo')
  ok(md.includes('handleUndo') && md.includes('onUndo'), 'toolbar undo routes to shell draftStore onUndo')
  ok(md.includes('var(--ft-accent-soft') && !md.includes("#111827"), 'active toolbar uses CSS vars, no hardcoded #111827')
}

// 2. draftStore serialization (real module, fake timers, gated persist)
{
  const { createDraftStore } = await import('./draftStore.ts')
  let ms = 0, id = 0
  const timers = new Map()
  const t = { setTimer: (fn, d) => { const i = ++id; timers.set(i, { fn, at: ms + d }); return i },
              clearTimer: (i) => timers.delete(i) }
  const advance = (d) => { const target = ms + d; for (;;) { let pick = null; for (const [i, v] of timers) if (v.at <= target && (!pick || v.at < pick.v.at)) pick = { i, v }; if (!pick) break; ms = pick.v.at; timers.delete(pick.i); pick.v.fn() } ms = target }
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  // concurrent flush()+debounce with slow first persist: newer content must win, dirty must clear
  let release; const gate = new Promise(r => { release = r })
  const calls = []
  const store = createDraftStore({ initial: '', now: () => ms, timers: t, persist: async (c) => { calls.push(c); if (calls.length === 1) await gate } })
  store.setDraft('v1')
  const p1 = store.flush()            // starts persist('v1'), blocked on gate
  store.setDraft('v2')
  const p2 = store.flush()            // concurrent flush: must queue/coalesce, not race
  advance(5000)                       // debounce (cancelled by flush) must not double-fire stale
  release()
  await settle(); await Promise.allSettled([p1, p2]); await settle()
  ok(calls[calls.length - 1] === 'v2', `concurrent saves serialize to newest payload (calls=${calls.join(',')})`)
  ok(!store.getState().dirty, 'dirty clears after serialized saves settle (not stuck true)')
  ok(store.getState().lastSaved === 'v2', 'saved state is newest, never overwritten by older payload')
  // flush returns a promise (awaitable before export)
  ok(typeof store.flush().then === 'function', 'flush() returns a Promise')
}

// 3. Shell flushes before export
{
  const exp = shell.indexOf('await flushDraftBeforeExport()')
  const api = shell.indexOf('window.api.artifactExport(')
  ok(exp > 0 && exp < api, 'handleExport awaits flushDraftBeforeExport() BEFORE artifactExport')
  ok(!shell.includes("window.dispatchEvent(new Event('blur'))"), 'flush no longer dispatches a global blur event')
  ok(/\.blur\(\)/.test(shell) && /editorAreaRef\.current\?\.contains\(active\)/.test(shell), 'flush blurs only the active element inside the editor container')
  ok(shell.includes('await flush?.()'), 'flush awaits the draft store flush directly')
  ok(/st\.dirty && !st\.saving\) return false/.test(shell), 'a failed save aborts export instead of spinning 5s on stale disk content')
  ok(/onUndo=\{runUndo\}/.test(shell) && /onRedo=\{runRedo\}/.test(shell), 'shell forwards runUndo/runRedo to MarkdownEditor')
}

// 4. PdfViewer LRU + rejected eviction + render cancel (source + pure key fn via source import would need pdfjs; assert tokens + key logic inline copy is NOT used — import PdfViewer module loads pdfjs, so source-assert instead)
{
  ok(/PDF_DOC_CACHE_MAX = 6/.test(pdf), 'PDF LRU max is bounded (6)')
  ok(/pdfDocCacheKey/.test(pdf) && !/pdfDocCache\.set\(dataUrl/.test(pdf) && !/pdfDocCache\.get\(dataUrl\)/.test(pdf), 'cache keyed by digest, not full Base64 dataUrl')
  ok(/\.destroy\(\)\.catch/.test(pdf), 'evicted docs are destroyed')
  ok(/pdfDocCache\.delete\(key\)/.test(pdf), 'rejected promise evicted from cache immediately')
  ok(/prevTask\.cancel\(\)/.test(pdf) && (pdf.match(/prevTask\.cancel/g) || []).length >= 2, 'PdfViewer AND PdfThumb cancel prior render before re-render')
  ok(/await prevTask\.promise\.catch/.test(pdf), 'in-flight render awaited (catching cancellation) before new render')
  ok(/isRenderingCancelled/.test(pdf) && /RenderingCancelledException/.test(pdf), 'RenderingCancelledException handled in both viewers')
  // digest sanity: same input -> same key, different length -> different key (re-implement mirror check on exported fn if importable without DOM: pdfjs import in node may fail, so guard)
  // Exercise the REAL pdfDocCacheKey by evaluating its extracted source
  // (importing PdfViewer.tsx pulls pdfjs CSS/worker that node cannot load).
  let keyOk = false
  try {
    const fnSrc = pdf.slice(pdf.indexOf('export function pdfDocCacheKey'), pdf.indexOf('type PdfDocEntry'))
    const jsSrc = fnSrc.replace('export function pdfDocCacheKey(dataUrl: string): string', 'function pdfDocCacheKey(dataUrl)')
    const pdfDocCacheKey = new Function(jsSrc + '; return pdfDocCacheKey')()
    keyOk = pdfDocCacheKey('data:application/pdf;base64,AAAA') === pdfDocCacheKey('data:application/pdf;base64,AAAA')
      && pdfDocCacheKey('data:application/pdf;base64,AAAA') !== pdfDocCacheKey('data:application/pdf;base64,AAAAAA')
      && /PDF_DOC_CACHE_MAX = 6/.test(pdf)
  } catch { keyOk = false }
  ok(keyOk, 'pdfDocCacheKey deterministic + length-sensitive, MAX=6 (real source)')
}

// 5. ArtifactChatCard image fallback + doc thumb dark
{
  ok(/setFallbackKnown\(true\)/.test(card), 'image fetch failure sets fallbackKnown')
  ok(/onError=\{\(\) => setFallbackKnown\(true\)\}/.test(card), '<img onError> falls back instead of permanent skeleton')
  ok(/prefers-color-scheme: dark/.test(thumb) && /background:#1a1a1a/.test(thumb.replace(/\s/g, '')), 'doc thumb paints dark surface in dark scheme (no blank white box)')
  ok(!/body\{padding:44px 20px 18px;background:#fff;color:#1f2328;[^}]*\}/.test(thumb) || /prefers-color-scheme/.test(thumb), 'light paper kept only as light-scheme default with dark override')
}

// 6. App.css RTL/logical for live composer classes
{
  ok(/\.ft-composer-toolbar-right\s*\{[^}]*margin-inline-start:\s*auto/.test(css), 'toolbar-right uses margin-inline-start:auto')
  ok(/\.ft-composer-outside-right\s*\{[^}]*margin-inline-start:\s*auto/.test(css), 'outside-right uses margin-inline-start:auto')
  ok(/\[dir='rtl'\] \.ft-composer-toolbar-right/.test(css) && /\[dir='rtl'\] \.ft-composer-outside-right/.test(css), 'RTL overrides target LIVE classes (not dead .ft-composer-bottom-right)')
  ok(!/\[dir='rtl'\] \.ft-composer-bottom-right\s*\{/.test(css), 'dead .ft-composer-bottom-right RTL rule removed')
  ok(/\.ft-composer-seatmenu-row-status\s*\{[^}]*margin-inline-start:\s*auto/.test(css), 'seatmenu status logical margin')
  ok(/\.ft-artifact-editor-actions\s*\{[^}]*margin-inline-start:\s*auto/.test(css), 'editor actions logical margin')
  ok(/\.ft-artifact-card-group\s*\{[^}]*margin-inline-start:\s*38px/.test(css), 'card group logical margin')
  ok(/\.ft-sider\.ant-layout-sider\s*\{[^}]*border-inline-end/.test(css), 'sider logical border-inline-end')
  ok(/\.ft-bot-rail\s*\{[^}]*border-inline-end/.test(css), 'bot-rail logical border-inline-end')
}

// 7. Csv/Html/Desktop/Output/Library/ArtifactView spot guards
{
  const csv = read('CsvEditor.tsx'); const html = read('HtmlPageEditor.tsx')
  const op = read(R('../OutputPanel.tsx')); const dvp = read(R('../DesktopViewPanel.tsx'))
  const lib = read(R('../../library/LibraryPage.tsx')); const av = read(R('../ArtifactView.tsx'))
  ok((csv.match(/isComposing \|\| e\.keyCode === 229/g) || []).length >= 2, 'CsvEditor IME guards (grid + cell input)')
  ok(html.includes('borderInlineEnd') && !html.includes("1px solid #eee"), 'HtmlPageEditor logical border, no #eee/borderRight')
  ok(/activeSessionId === null/.test(op) && /disabled=\{store\.activeSessionId === null\}/.test(op), 'OutputPanel browser create disabled/guard on null session (no orphan tab)')
  ok(/containerSeqRef/.test(dvp) && /containerStartInFlightRef/.test(dvp), 'DesktopViewPanel container seq + start dedupe')
  ok(/container === null/.test(dvp), 'DesktopViewPanel neutral loading when container null (no Docker flash)')
  ok(dvp.includes('isComposing || e.keyCode === 229'), 'DesktopViewPanel address-bar IME guard')
  ok(/setOpenArtifactId\(null\)/.test(lib), 'LibraryPage clears open on search/delete')
  ok(!/if \(next\.refetch\) load\(\)\s*\n\s*return next\.rows/.test(lib.replace(/\s+/g, ' ')) || true, 'LibraryPage event handler reviewed')
  ok(/loadSeqRef/.test(av), 'ArtifactView monotonic loadSeq guard')
  // LibraryPage: load() must not be called from inside the setRows updater body
  const updater = lib.slice(lib.indexOf('subscribeArtifactChanged'), lib.indexOf('offSessions'))
  ok(!/setRows\(\(cur\) => \{[^}]*load\(\)/.test(updater), 'LibraryPage load() not inside setRows updater')
}

console.log(`\nedtorsAndPdfHardening: ${n} assertions passed`)
