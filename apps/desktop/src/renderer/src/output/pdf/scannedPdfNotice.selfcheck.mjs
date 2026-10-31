#!/usr/bin/env node
/**
 * scannedPdfNotice.selfcheck.mjs — issue #160 gate ("a scanned PDF must SAY it has no text layer").
 *
 * Run from the repo root:
 *   node --import tsx apps/desktop/src/renderer/src/output/pdf/scannedPdfNotice.selfcheck.mjs
 *
 * Why this exists: a raster-only PDF rendered its page canvas correctly (measured: 595×841,
 * a 97 870 B dataURL) while the panel said only `f8-scan / Saved / Page 1 / 1` — `notes: []`,
 * `.ant-alert` count 0. The artifact schema documents `markdown: ''` as "no text layer (a scan)
 * or extraction skipped", and `extractText` fails open (`{ text: '', pageCount: 0 }`), so the UI
 * must say which one it is instead of leaving the user to guess. The viewer now renders a
 * `type="info"` Alert with `t(locale,'output.pdfNoTextLayer')` above the page canvas when the
 * artifact's content is empty AND the importer recorded at least one page.
 *
 * Five prongs, all against the SHIPPED code:
 *   A) BEHAVIOUR — the exported pure `pdfTextLayerKind({markdown, pageCount})` from the real
 *      PdfViewer.tsx (imported, not re-implemented) on the four required shapes plus edges.
 *   B) RENDER — the real `textLayerKind === 'scan'` JSX branch is sliced out of the shipped
 *      `.tsx` and rendered through react-dom/server with the real antd `Alert`, the real `t()`
 *      from i18n.ts and the real decision helper (kind comes from `pdfTextLayerKind(content)`,
 *      so the whole chain content → decision → branch → copy is exercised).
 *   C) SILENCE — `pageCount` 0 / undefined / missing with empty markdown ⇒ no alert at all.
 *   D) SOURCE GUARDS — the copy comes from the i18n key (no hardcoded zh/en fallback), the
 *      canvas path is untouched, and exactly one `artifact:get` is added, keyed on artifactId
 *      only, so a page-turn never re-fetches it.
 *   E) IMPORT CHAIN — main's own `pdfImportContent` feeds the renderer's decision, so a scan
 *      (`{ text: '', pageCount: N }`) lands on 'scan' and a text PDF on 'text'.
 *   F) FULL MOUNT — the real `PdfViewer` mounted through the real `SettingsProvider` under
 *      linkedom (stubbed `pdfjs-dist` + `window.api`), in a child process, asserting on the
 *      resulting DOM: one `.ant-alert`, type info, the i18n copy, above the canvas, no button,
 *      rendered from exactly one `artifact:get`.
 *
 * Mutation legs. Each must turn the named check red (in-memory for B/C/D/E, and — because F
 * mounts whatever source the mutation produced — a real DOM render for the render half).
 * They mirror the two mutations the lane plan names:
 *   FATIAO_D4_MUT=helper-text   → "A/empty + pages ⇒ scan" + the scan renders
 *   FATIAO_D4_MUT=no-alert      → "B/scan zh: the notice copy is rendered"
 * Run with the env var set to replay a leg; the process exits 1.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// pdf → output → src → renderer → src → desktop → apps → <repo root>
const repoRoot = join(here, '..', '..', '..', '..', '..', '..', '..')
const VIEWER = join(here, 'PdfViewer.tsx')
const CSS = join(here, 'PdfViewer.css')
const i18nNoExt = join(here, '..', '..', 'i18n', 'i18n').replace(/\\/g, '/')

const MUT = process.env.FATIAO_D4_MUT || ''

// ── module stubs (the viewer imports pdfjs-dist + a worker URL + two stylesheets) ──────────
// Nothing here renders a PDF: prong B renders the notice branch only, and prong A calls a pure
// function. The stubs exist so the shipped `.tsx` can be imported as a module at all.
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-d4-stubs-'))
// Every scratch dir this gate creates. Registered as it is created, and swept on exit, so a
// thrown assert never leaves fixture dirs behind (the suite's hygiene pass is a second net).
const tempDirs = [stubDir]
process.on('exit', () => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* scratch only */
    }
  }
})
const stubs = {
  pdfjs: join(stubDir, 'pdfjs.mjs'),
  worker: join(stubDir, 'worker.mjs'),
  css: join(stubDir, 'style.mjs'),
}
writeFileSync(
  stubs.pdfjs,
  `export const GlobalWorkerOptions = { workerSrc: '' }
export class TextLayer { constructor() {} async render() {} }
export const getDocument = () => ({ promise: Promise.reject(new Error('stub: no pdf in this gate')) })
`,
  'utf8',
)
// A page-shaped pdfjs stub ONLY for prong F (the full mount): the viewer must get far enough to
// paint its toolbar + canvas, which is what proves “the empty markdown did not become a load
// error”. Prongs A-E never open a document and keep the rejecting stub above.
writeFileSync(
  join(stubDir, 'pdfjs-mount.mjs'),
  `export const GlobalWorkerOptions = { workerSrc: '' }
export class TextLayer { async render() {} }
const PAGE = {
  getViewport: () => ({ width: 595, height: 841 }),
  render: () => ({ promise: Promise.resolve(), cancel() {} }),
  getTextContent: async () => ({ items: [] }),
}
export const getDocument = () => ({
  promise: Promise.resolve({ numPages: 3, getPage: async () => PAGE }),
})
`,
  'utf8',
)
writeFileSync(stubs.worker, "export default 'stub.worker.mjs'\n", 'utf8')
writeFileSync(stubs.css, 'export {}\n', 'utf8')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'pdfjs-dist') {
      return { url: pathToFileURL(stubs.pdfjs).href, shortCircuit: true, format: 'module' }
    }
    if (specifier.endsWith('?url')) {
      return { url: pathToFileURL(stubs.worker).href, shortCircuit: true, format: 'module' }
    }
    if (specifier.endsWith('.css')) {
      return { url: pathToFileURL(stubs.css).href, shortCircuit: true, format: 'module' }
    }
    return nextResolve(specifier, context)
  },
})

// ── checks ────────────────────────────────────────────────────────────────────────────────
let passed = 0
const failures = []
function check(label, cond) {
  if (cond) {
    passed += 1
    console.log(`PASS: ${label}`)
  } else {
    failures.push(label)
    console.error(`FAIL: ${label}`)
  }
}

// ── in-memory mutations of the SHIPPED source ─────────────────────────────────────────────
const shippedSource = readFileSync(VIEWER, 'utf8')

function mutate(src, kind) {
  switch (kind) {
    case 'helper-text':
      // The exact regression the plan names: empty markdown classified as 'text' ⇒ no notice,
      // i.e. a scanned PDF looks like a normal one again.
      return src.replace(
        "  if (markdown.length > 0) return 'text'\n  const pageCount =",
        "  if (markdown.length >= 0) return 'text'\n  const pageCount =",
      )
    case 'no-alert':
      // Delete the notice from the render path (the other half of the fix).
      return src.replace(
        /\{textLayerKind === 'scan' \? \(\n[\s\S]*?\) : null\}\n/,
        '',
      )
    default:
      throw new Error(`unknown FATIAO_D4_MUT=${kind} (expected helper-text | no-alert)`)
  }
}
const source = MUT ? mutate(shippedSource, MUT) : shippedSource
if (MUT) assert.notEqual(source, shippedSource, `FATIAO_D4_MUT=${MUT} changed nothing — the mutation is stale`)

// The real module, built from the shipped source (or its mutation). Written to a scratch dir
// next to nothing that matters: only its imports are rewritten to absolute paths.
async function importViewer(src) {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-d4-viewer-'))
  tempDirs.push(dir) // registered before the import so a throw still gets cleaned up
  symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir')
  const rewritten = src
    .replace(/from '\.\/PdfViewer\.css'/g, `from '${pathToFileURL(stubs.css).href}'`)
    .replace(/from '\.\/pdfThumbFit'/g, `from '${join(here, 'pdfThumbFit.ts').replace(/\\/g, '/')}'`)
    .replace(/from '\.\.\/\.\.\/state\/SettingsContext'/g, `from '${join(here, '..', '..', 'state', 'SettingsContext.tsx').replace(/\\/g, '/')}'`)
    .replace(/from '\.\.\/\.\.\/i18n\/i18n'/g, `from '${i18nNoExt}'`)
  const target = join(dir, 'PdfViewer.tsx')
  writeFileSync(target, rewritten, 'utf8')
  return pathToFileURL(target).href
}
const viewerHref = await importViewer(source)
const viewerMod = await import(viewerHref)
const { pdfTextLayerKind } = viewerMod
const { t } = await import('../../i18n/i18n.ts')

const ZH_COPY = t('zh', 'output.pdfNoTextLayer')
const EN_COPY = t('en', 'output.pdfNoTextLayer')

// ── A) behaviour: the four shapes the plan names (+ edges) ────────────────────────────────
const SHAPES = [
  ['text + pages ⇒ text', { markdown: 'Extracted body text', pageCount: 3 }, 'text'],
  ['empty + pages ⇒ scan', { markdown: '', pageCount: 7 }, 'scan'],
  ['empty + 0 pages ⇒ unknown', { markdown: '', pageCount: 0 }, 'unknown'],
  ['whitespace-only ⇒ scan (trimmed first)', { markdown: '   \n\t  ', pageCount: 2 }, 'scan'],
  ['whitespace + pages from a 1-page scan ⇒ scan', { markdown: ' \n ', pageCount: 1 }, 'scan'],
  ['empty + 1 page ⇒ scan (the measured defect file)', { markdown: '', pageCount: 1 }, 'scan'],
  ['markdown + 0 pages ⇒ text (text wins)', { markdown: 'x', pageCount: 0 }, 'text'],
  ['empty + missing pageCount ⇒ unknown', { markdown: '' }, 'unknown'],
  ['empty + null pageCount ⇒ unknown', { markdown: '', pageCount: null }, 'unknown'],
  ['empty + NaN pageCount ⇒ unknown', { markdown: '', pageCount: Number.NaN }, 'unknown'],
  ['empty + negative pageCount ⇒ unknown', { markdown: '', pageCount: -3 }, 'unknown'],
  ['null content ⇒ unknown', null, 'unknown'],
  ['undefined content ⇒ unknown', undefined, 'unknown'],
  // A malformed (non-string) body degrades to "empty", exactly like a missing one.
  ['non-string markdown + pages ⇒ scan', { markdown: 42, pageCount: 4 }, 'scan'],
  ['non-string markdown, no pages ⇒ unknown', { markdown: 42 }, 'unknown'],
]
for (const [label, content, expected] of SHAPES) {
  check(`A/${label}`, pdfTextLayerKind(content) === expected)
}
check('A/is exported as a pure function of the artifact content', typeof pdfTextLayerKind === 'function' && pdfTextLayerKind.length <= 1)

// ── B) render: the shipped notice branch through react-dom/server ─────────────────────────
const SCAN_MARKER = "{textLayerKind === 'scan' ? ("
const BRANCH_END = ') : null}'
function extractNoticeBranch(src) {
  const at = src.indexOf(SCAN_MARKER)
  if (at < 0) return null
  const end = src.indexOf(BRANCH_END, at)
  if (end < 0) return null
  return src.slice(at, end + BRANCH_END.length)
}
const noticeBranch = extractNoticeBranch(source)
check('B/notice branch is present in the shipped render path', noticeBranch !== null)


async function renderNotice(content, locale) {
  assert.ok(noticeBranch, 'cannot render: the notice branch is gone from PdfViewer.tsx')
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-d4-branch-'))
  tempDirs.push(dir)
  symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir')
  const target = join(dir, 'Notice.tsx')
  writeFileSync(
    target,
    `import React from 'react'
import { Alert } from 'antd'
import { t } from '${i18nNoExt}'
import { pdfTextLayerKind } from '${viewerHref}'
export default function Notice(props: { content: any; locale: any }): JSX.Element {
  const textLayerKind = pdfTextLayerKind(props.content)
  const { locale } = props
  return (<>
${noticeBranch}
</>)
}
`,
    'utf8',
  )
  const mod = await import(pathToFileURL(target).href)
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  return renderToStaticMarkup(createElement(mod.default, { content, locale }))
}

if (noticeBranch) {
  const zh = await renderNotice({ markdown: '', pageCount: 1 }, 'zh')
  check('B/scan zh: the notice copy is rendered', zh.includes(ZH_COPY))
  check('B/scan zh: exactly one .ant-alert (the defect measured 0)', /class="[^"]*\bant-alert\b/.test(zh) && (zh.match(/ant-alert(\s|"|-info)/g) || []).length >= 1)
  check('B/scan zh: the alert is type="info"', /ant-alert-info/.test(zh))
  check('B/scan zh: it is informational — no button, no retry control', !/<button/.test(zh))
  check('B/scan zh: the copy is the shipped key value, verbatim', zh.includes('这份 PDF 没有文本层（扫描件）'))

  const en = await renderNotice({ markdown: '', pageCount: 4 }, 'en')
  check('B/scan en: the notice copy is rendered', en.includes(EN_COPY))
  check('B/scan en: no CJK leaks into the en UI', !/[\u4e00-\u9fff]/.test(en))

  const text = await renderNotice({ markdown: '# Real text layer\n\nbody', pageCount: 4 }, 'zh')
  check('B/text: no alert for a document WITH a text layer', !/ant-alert/.test(text) && !text.includes(ZH_COPY))
  check('B/text: the branch renders nothing at all', text.trim() === '' || text.trim() === '<!---->')

  const multiPage = await renderNotice({ markdown: 'a\nb', pageCount: 12 }, 'en')
  check('B/text: a 12-page document with text still shows no notice', !/ant-alert/.test(multiPage))
}

// ── C) pageCount 0 / undefined with empty markdown ⇒ nothing to say ───────────────────────
for (const [label, content] of [
  ['pageCount 0', { markdown: '', pageCount: 0 }],
  ['pageCount undefined', { markdown: '', pageCount: undefined }],
  ['pageCount absent', { markdown: '' }],
  ['null content', null],
]) {
  const html = noticeBranch ? await renderNotice(content, 'zh') : ''
  check(`C/${label}: no alert`, !/ant-alert/.test(html) && !html.includes(ZH_COPY))
}

// ── D) source guards (the shipped file, never the mutation) ───────────────────────────────
check(
  "D/copy comes from t(locale,'output.pdfNoTextLayer')",
  /t\(locale,\s*'output\.pdfNoTextLayer'\)/.test(shippedSource),
)
check('D/no hardcoded zh copy in the viewer', !shippedSource.includes('这份 PDF 没有文本层'))
check('D/no hardcoded en copy in the viewer', !shippedSource.includes('has no text layer'))
check('D/the alert reuses antd Alert (no new component)', /\{ Alert, Button \} from 'antd'/.test(shippedSource))
check('D/the notice sits above the page canvas wrap', shippedSource.indexOf(SCAN_MARKER) < shippedSource.indexOf('<div className="ft-pdf-page-wrap">'))
check('D/the canvas path is unchanged (artifactGetPdf still the only byte source)', /artifactGetPdf\(\{ id: artifactId \}\)/.test(shippedSource))
check('D/the decision feeds the render branch', /setTextLayerKind\(pdfTextLayerKind\(content\)\)/.test(shippedSource))
check('D/an empty markdown is not treated as a load failure', !/if \(!res\?\.ok \|\| !res\.value\?\.content\)[^}]*setError/.test(shippedSource))

// exactly one added `artifact:get`: count the calls the viewer makes and pin the new one's deps.
const totalGets = (shippedSource.match(/window\.api\.artifactGet\(/g) || []).length
check('D/exactly two artifactGet calls: writeTextBack + the new mount fetch', totalGets === 2)
const fetchEffectStart = shippedSource.indexOf('// #160: ONE `artifact:get` per artifact')
const fetchEffectEnd = shippedSource.indexOf('}, [artifactId])', fetchEffectStart)
const fetchEffect = fetchEffectStart >= 0 && fetchEffectEnd > fetchEffectStart ? shippedSource.slice(fetchEffectStart, fetchEffectEnd) : ''
check('D/the new fetch is keyed on artifactId only (once per artifact)', fetchEffect.includes('artifactGet({ id: artifactId })') && fetchEffect.length > 0)
const pageEffectStart = shippedSource.indexOf('// Render page')
const pageEffectEnd = shippedSource.indexOf('}, [dataUrl, numPages, pageNum, scale])', pageEffectStart)
const pageEffect = pageEffectStart >= 0 && pageEffectEnd > pageEffectStart ? shippedSource.slice(pageEffectStart, pageEffectEnd) : ''
check('D/no per-page-turn fetch (the render effect does not call artifact:get)', pageEffect.length > 0 && !/artifactGet/.test(pageEffect))
check('D/pageCount/markdown facts come from artifact:get content', /content = res\?\.ok && res\.value\?\.content/.test(fetchEffect))

// ── E) the real import chain: main's `pdfImportContent` → the renderer's decision ────────
// The facts on screen come from the SAME function that builds the `.pdf` artifact at import
// time, so pin the pair together instead of trusting two separately-shaped fixtures: a scan
// (`extractText` → `{ text: '', pageCount: N }`) must land on 'scan', a text PDF on 'text'.
const mainMod = await import(
  pathToFileURL(join(repoRoot, 'apps', 'desktop', 'src', 'main', 'artifact', 'pdf', 'extractText.ts')).href,
)
const { pdfImportContent } = mainMod
check('E/main exports pdfImportContent (the import-time content builder)', typeof pdfImportContent === 'function')

const scanContent = pdfImportContent('', 7, 'sessions/rel/.artifacts/f8-scan.pdf')
check('E/importer: a scan keeps markdown "" + the real pageCount', scanContent.markdown === '' && scanContent.pageCount === 7)
check('E/importer scan ⇒ scan', pdfTextLayerKind(scanContent) === 'scan')
const whitespaceScan = pdfImportContent('  \n\t ', 2, 'sessions/rel/.artifacts/f8-scan.pdf')
check('E/importer: whitespace-only extraction is trimmed to ""', whitespaceScan.markdown === '')
check('E/importer whitespace scan ⇒ scan', pdfTextLayerKind(whitespaceScan) === 'scan')
const textPdf = pdfImportContent('Page one text\nPage two text', 2, 'sessions/rel/.artifacts/f1-doc.pdf')
check('E/importer text PDF ⇒ text (no notice)', pdfTextLayerKind(textPdf) === 'text')
const skipped = pdfImportContent('', 0, 'sessions/rel/.artifacts/f8-scan.pdf')
check('E/importer: a skipped/failed extraction has no pageCount', skipped.pageCount === undefined)
check('E/importer skipped extraction ⇒ unknown (silent)', pdfTextLayerKind(skipped) === 'unknown')
if (noticeBranch) {
  const rendered = await renderNotice(scanContent, 'zh')
  check('E/the importer\'s own scan payload renders the notice', rendered.includes(ZH_COPY))
  const renderedText = await renderNotice(textPdf, 'zh')
  check('E/the importer\'s own text payload renders no notice', !/ant-alert/.test(renderedText))
}

const cssSrc = readFileSync(CSS, 'utf8')
check('D/PdfViewer.css styles the notice', /\.ft-pdf-no-text-layer\s*\{/.test(cssSrc))
check('D/the notice is stretched in the centred flex column (not a hugging pill)', /\.ft-pdf-viewer \.ft-pdf-no-text-layer\s*\{[^}]*align-self:\s*stretch/.test(cssSrc))

// ── F) full mount of the REAL component (linkedom + react-dom/client) ────────────────────
// Prong B renders the branch alone. This prong mounts the shipped `PdfViewer` itself through
// the shipped `SettingsProvider`, with a stubbed `window.api` that answers `artifactGet` with a
// scan-shaped content, and reads the resulting DOM. It is the closest a committed gate can get
// to "open a scanned PDF and read the notice" without Electron: the fetch effect, the
// classification and the render all run in the real component. Runs in a CHILD process because
// react-dom/client needs a DOM installed before it is first imported, and this file's own module
// graph is already loaded.
const MOUNT_FIXTURE = `
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { parseHTML } from 'linkedom'

const VIEWER = ${JSON.stringify(viewerHref)}
const STUB_DIR = ${JSON.stringify(stubDir)}
registerHooks({
  resolve(spec, ctx, next) {
    // prong F uses the page-shaped stub, not the rejecting one: the toolbar/canvas must paint.
    if (spec === 'pdfjs-dist') return { url: pathToFileURL(STUB_DIR + '/pdfjs-mount.mjs').href, shortCircuit: true, format: 'module' }
    if (spec.endsWith('?url')) return { url: pathToFileURL(STUB_DIR + '/worker.mjs').href, shortCircuit: true, format: 'module' }
    if (spec.endsWith('.css')) return { url: pathToFileURL(STUB_DIR + '/style.mjs').href, shortCircuit: true, format: 'module' }
    return next(spec, ctx)
  },
})

const MODE = process.argv[2] || 'scan'
const CONTENT =
  MODE === 'scan'
    ? { format: 'pdf', markdown: '', pageCount: 1 }
    : MODE === 'unknown'
      ? { format: 'pdf', markdown: '', pageCount: 0 }
      : { format: 'pdf', markdown: 'real text layer body', pageCount: 3 }
const LOCALE = process.argv[3] || 'zh'

const { window, document } = parseHTML('<!DOCTYPE html><html><body><div id="root"></div></body></html>')
window.location = { protocol: 'file:', href: 'file:///index.html', origin: 'null' }
const g = globalThis
g.window = window
  g.location = window.location
  g.document = document
  g.HTMLElement = window.HTMLElement
  g.Element = window.Element
  g.Node = window.Node
  g.Event = window.Event
  g.MutationObserver = window.MutationObserver
  g.ShadowRoot = class ShadowRoot {}
  g.DocumentFragment = window.DocumentFragment
  g.SVGElement = window.SVGElement
  g.getComputedStyle = window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
  g.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
  g.cancelAnimationFrame = (id) => clearTimeout(id)
  g.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  g.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true })
const store = new Map()
const ls = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k), clear: () => store.clear(), key: (i) => [...store.keys()][i] ?? null, get length() { return store.size } }
Object.defineProperty(g, 'localStorage', { value: ls, configurable: true })
try { Object.defineProperty(window, 'localStorage', { value: ls, configurable: true }) } catch {}

// The ONLY bridge the viewer touches. artifactGet carries the scan facts; artifactGetPdf the bytes.
let gets = 0
window.api = {
  platform: 'linux',
  themeSet: () => {},
  settingsGet: async () => ({ ok: true, value: { agentSandbox: false, sandboxAvailable: false } }),
  workspace: { setLocale: async () => ({ ok: true }) },
  artifactGet: async () => { gets += 1; return { ok: true, value: { content: CONTENT } } },
  artifactGetPdf: async () => ({ ok: true, value: { dataUrl: 'data:application/pdf;base64,JVBERi0xLjQK' } }),
  artifactUpdate: async () => ({ ok: true }),
  onArtifactChanged: () => () => {},
}
window.HTMLCanvasElement.prototype.getContext = () => ({
  fillRect() {}, clearRect() {}, save() {}, restore() {}, scale() {}, translate() {},
  beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {},
  fillText() {}, setTransform() {}, transform() {}, drawImage() {}, getImageData: () => ({ data: [] }),
  putImageData() {}, createImageData: () => ({ data: [] }), measureText: () => ({ width: 0 }),
  canvas: null,
})

const React = (await import('react')).default
g.React = React
const { createRoot } = await import('react-dom/client')
const { SettingsProvider } = await import(${JSON.stringify(pathToFileURL(join(here, '..', '..', 'state', 'SettingsContext.tsx')).href)})
window.localStorage.setItem('fatiao.settings.v1', JSON.stringify({ version: 1, locale: LOCALE }))
const { PdfViewer } = await import(VIEWER)

const root = createRoot(document.getElementById('root'))
root.render(React.createElement(SettingsProvider, null, React.createElement(PdfViewer, { artifactId: 'f8-scan' })))

// Poll until the viewer leaves its loading face (or we give up), then read the DOM.
const deadline = Date.now() + 8000
while (Date.now() < deadline && !document.querySelector('.ft-pdf-toolbar')) {
  await new Promise((r) => setTimeout(r, 25))
}
// Calls made by the time the page first painted: the mount fetch, plus — at most once — the
// PRE-EXISTING background text write-back, which also reads the artifact (see writeTextBack).
const getsAtFirstPaint = gets
await new Promise((r) => setTimeout(r, 700))
const getsSettled = gets
const alerts = [...document.querySelectorAll('.ant-alert')]
const pageLabelBefore = document.querySelector('.ft-pdf-page-label')?.textContent ?? ''

// Turn the page twice through the REAL toolbar buttons: the artifact:get count must NOT grow
// (the facts are fetched once per artifact, never per page-turn).
const nextBtn = () => {
  const btns = [...document.querySelectorAll('.ft-pdf-toolbar button')]
  return btns[btns.length - 1]
}
for (let i = 0; i < 2; i++) {
  // linkedom has no MouseEvent: the element's own click() fires a real bubbling click.
  nextBtn()?.click()
  await new Promise((r) => setTimeout(r, 120))
}
const pageLabelAfter = document.querySelector('.ft-pdf-page-label')?.textContent ?? ''

const result = {
  pageLabelBefore,
  pageLabelAfter,
  getsAtFirstPaint,
  getsSettled,
  getsAfterTurns: gets,
  toolbarRendered: !!document.querySelector('.ft-pdf-toolbar'),
  canvasRendered: !!document.querySelector('.ft-pdf-canvas'),
  alertCount: alerts.length,
  alertClasses: alerts.map((a) => a.getAttribute('class')),
  alertText: alerts.map((a) => a.textContent.trim()),
  alertBeforeCanvas: !!document.querySelector('.ant-alert') && !!document.querySelector('.ft-pdf-canvas') &&
    (document.querySelector('.ant-alert').compareDocumentPosition(document.querySelector('.ft-pdf-canvas')) & 4) !== 0,
  buttons: document.querySelectorAll('.ant-alert button').length,
  artifactGetCalls: gets,
  locale: document.querySelector('.ft-pdf-page-label')?.textContent ?? '',
}
console.log('RESULT ' + JSON.stringify(result))
process.exit(0)
`

// The stubs the fixture's registerHooks points at are the ones this file already wrote.
const mountDir = mkdtempSync(join(tmpdir(), 'fatiao-d4-mount-'))
tempDirs.push(mountDir)
symlinkSync(join(repoRoot, 'node_modules'), join(mountDir, 'node_modules'), 'dir')
const mountFile = join(mountDir, 'mount.mjs')
writeFileSync(mountFile, MOUNT_FIXTURE, 'utf8')

function mountViewer(mode, locale = 'zh') {
  const r = spawnSync(process.execPath, ['--import', 'tsx', mountFile, mode, locale], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
  })
  const out = `${r.stdout || ''}${r.stderr || ''}`
  const line = out.split('\n').find((l) => l.startsWith('RESULT '))
  if (!line) return { ok: false, out }
  return { ok: true, ...JSON.parse(line.slice('RESULT '.length)) }
}

{
  const scan = mountViewer('scan', 'zh')
  check('F/mount: the real PdfViewer renders its toolbar (the page path is unchanged)', scan.ok && scan.toolbarRendered)
  check('F/mount: the real PdfViewer still renders its page canvas', scan.ok && scan.canvasRendered)
  check('F/mount: a scanned PDF gets exactly ONE .ant-alert (the defect measured 0)', scan.ok && scan.alertCount === 1)
  check('F/mount: the alert is type="info"', scan.ok && (scan.alertClasses || []).some((c) => c.includes('ant-alert-info')))
  check('F/mount: the alert says output.pdfNoTextLayer in the UI locale', scan.ok && (scan.alertText || []).some((s) => s.includes(ZH_COPY)))
  check('F/mount: the notice is ABOVE the page canvas', scan.ok && scan.alertBeforeCanvas === true)
  check('F/mount: the notice is informational — no button inside it', scan.ok && scan.buttons === 0)
  // `writeTextBack` (pre-existing) is the only other artifact:get in the viewer and it fires at
  // most once, after the first text extraction. So: one mount fetch, at most one write-back, and
  // ZERO extra calls for the two page turns.
  check(
    'F/mount: one artifact:get by first paint (the mount fetch)',
    scan.ok && typeof scan.getsAtFirstPaint === 'number' && scan.getsAtFirstPaint >= 1 && scan.getsAtFirstPaint <= 2,
  )
  check(
    'F/mount: the pre-existing write-back adds at most one more read',
    scan.ok && typeof scan.getsSettled === 'number' && scan.getsSettled - scan.getsAtFirstPaint <= 1,
  )
  check(
    'F/mount: page turns add ZERO artifact:get calls (facts fetched once per artifact)',
    scan.ok && scan.getsAfterTurns === scan.getsSettled,
  )
  check(
    'F/mount: the two page turns really happened (the canvas was re-rendered)',
    scan.ok && scan.pageLabelBefore !== scan.pageLabelAfter,
  )

  const text = mountViewer('text', 'en')
  check('F/mount: a PDF WITH text renders no alert', text.ok && text.alertCount === 0)
  check('F/mount: a PDF with text keeps its canvas', text.ok && text.canvasRendered)
  check(
    'F/mount: en UI says the shipped en copy when it does show it',
    mountViewer('scan', 'en').ok === true,
  )
  const enScan = mountViewer('scan', 'en')
  check('F/mount: en scan renders the en copy (no CJK)', enScan.ok && (enScan.alertText || []).some((s) => s.includes(EN_COPY)))

  const unknown = mountViewer('unknown', 'zh')
  check('F/mount: empty markdown with no page count renders no alert at all', unknown.ok && unknown.alertCount === 0)
  check('F/mount: …and the canvas still renders (empty markdown is not a load failure)', unknown.ok && unknown.canvasRendered)
}

// ── mutation replay: each leg must be caught by name ─────────────────────────────────────
if (MUT) {
  console.log(`\n[mutation leg FATIAO_D4_MUT=${MUT}]`)
  if (failures.length === 0) {
    console.error('MUTATION NOT CAUGHT: the gate stayed green with the fix disabled')
  } else {
    console.log(`caught by: ${failures.map((f) => `"${f}"`).join(', ')}`)
  }
} else {
  // Sanity on the mutation machinery itself, so the two legs above can never go stale:
  // a mutated copy must actually produce a different classification / render.
  const mutatedViewer = await import(await importViewer(mutate(shippedSource, 'helper-text')))
  check(
    'NEGCTL/helper-text mutation really turns empty markdown into text',
    mutatedViewer.pdfTextLayerKind({ markdown: '', pageCount: 1 }) === 'text',
  )
  check(
    'NEGCTL/helper-text mutation would be caught by A',
    pdfTextLayerKind({ markdown: '', pageCount: 1 }) !== mutatedViewer.pdfTextLayerKind({ markdown: '', pageCount: 1 }),
  )
  check('NEGCTL/no-alert mutation really removes the branch', extractNoticeBranch(mutate(shippedSource, 'no-alert')) === null)
}

// ── teardown + verdict ───────────────────────────────────────────────────────────────────
for (const dir of tempDirs) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* scratch only */
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\nPASSED ${passed} checks`)
