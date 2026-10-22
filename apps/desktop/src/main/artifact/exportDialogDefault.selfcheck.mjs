/**
 * R6 export save-dialog name leak — constraint check (diagnose-then-decide lane).
 *
 * Symptom (mac lane, attribution open): export #1 saved as `from-sheet.pdf`;
 * export #2 (xlsx) prefill showed `fruit.xlsx` but the panel saved `from-sheet.pdf.xlsx`.
 *
 * What this file asserts (all source-level, plain node — never imports electron):
 *  1. ipc.ts carries NO module-level mutable path state (no lastPath/lastDefault/…), and the
 *     default directory is NOT cached either (no module-level base-dir constant / memo).
 *  2. Every `defaultPath:` passed to runExportSaveDialog is freshly derived per call
 *     (exportFileName(...) inline, or a handler-local `defaultName` assigned from
 *     exportFileName/basename in the same handler), anchored by `systemExportDefaultPath(<that
 *     fresh name>)` so the panel can never open at the volume root (host-qa-1023 §3). The anchor
 *     must WRAP a fresh name — an anchored call over carried state would be the same leak.
 *  3. runExportSaveDialog forwards `options` to deps.showSaveDialog verbatim
 *     (no caching, no rewrite of defaultPath between calls).
 *  4. pendingExportDialogs stores only finish callbacks (no path), and hydrateCache
 *     holds ingest results only (never dialog state).
 *  5. The app never appends an extension to the panel's choice: the write targets
 *     use outcome.filePath verbatim.
 *  6. exportFileName REPLACES the trailing extension (extracted + eval'd from
 *     export.ts source) — so `from-sheet.pdf` + xlsx can only yield
 *     `from-sheet.xlsx`, never `from-sheet.pdf.xlsx`, from app code.
 *
 * Base-dir resolution / absolute-path / fallback assertions live in the sibling
 * `exportDefaultDir.selfcheck.mjs` (they need the real helper, not a source regex).
 *
 * Run: node apps/desktop/src/main/artifact/exportDialogDefault.selfcheck.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
const exportSrc = readFileSync(join(here, 'export.ts'), 'utf8')

let n = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  n++
  console.log('PASS:', label)
}

// ── 1. no module-level mutable path state ──
// (defaultPath: object keys use a colon; an `=` assignment would be carried state.)
const LEAK_IDS = [
  'lastPath', 'lastDefault', 'prevPath', 'previousPath', 'lastName',
  'savedPath', 'rememberPath', 'cachedPath', 'priorPath', 'lastFilePath',
]
for (const id of LEAK_IDS) {
  assert(!new RegExp(`\\b${id}\\b`, 'i').test(ipcSrc), `no carried-state identifier '${id}' in ipc.ts`)
}
assert(!/[ \t]defaultPath\s*=/.test(ipcSrc), 'no `defaultPath =` assignment anywhere in ipc.ts')

// ── 2. every defaultPath is freshly derived ──
// host-qa-1023 §3: a BARE name makes the macOS panel open at the volume root, so each site now
// passes `systemExportDefaultPath(<fresh name>)`. The anchor is a pure formatter — what this check
// still guards is that the NAME inside it is derived fresh at that call, never carried state.
const defaultPathUses = [...ipcSrc.matchAll(/defaultPath:\s*([A-Za-z_$][\w$]*(?:\([^)]*\))?)/g)]
// Non-dialog uses: the ExportDialogOptions type decl (`defaultPath: string`) and the
// begin-phase diag (`defaultPath: options.defaultPath` — read-only, captured as `options`).
const nonDialog = defaultPathUses.filter((m) => m[1] === 'string' || m[1] === 'options')
assert(nonDialog.length === 2, `exactly 2 non-dialog defaultPath mentions (got ${nonDialog.length})`)
const dialogSites = defaultPathUses.filter((m) => m[1] !== 'string' && m[1] !== 'options')
assert(dialogSites.length === 4, `exactly 4 defaultPath call sites (got ${dialogSites.length})`)
/**
 * Full RHS of one site: from `defaultPath:` to the end of that line, minus the trailing comma.
 * (The capture group above stops at the first `)`, which would hide a nested call.)
 */
function fullRhs(m) {
  const from = m.index + m[0].indexOf('defaultPath:')
  const line = ipcSrc.slice(from, ipcSrc.indexOf('\n', from))
  return line.replace(/^defaultPath:\s*/, '').replace(/,\s*$/, '').trim()
}
/** Inner name of `systemExportDefaultPath(<name>)`, balanced-paren aware; '' if not anchored. */
function anchoredName(rhs) {
  const PREFIX = 'systemExportDefaultPath('
  if (!rhs.startsWith(PREFIX) || !rhs.endsWith(')')) return ''
  const inner = rhs.slice(PREFIX.length, -1)
  let depth = 0
  for (const ch of inner) {
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth < 0) return ''
    }
  }
  return depth === 0 ? inner.trim() : ''
}
for (const m of dialogSites) {
  const rhs = fullRhs(m)
  const name = anchoredName(rhs)
  assert(name !== '', `defaultPath RHS is anchored to a writable base dir (got \`${rhs}\`)`)
  assert(name.startsWith('exportFileName(') || name === 'defaultName',
    `… and the anchored value is a freshly derived name, not carried state (got \`${name}\`)`)
}
// The anchor itself must be a pure function of the name: no module-level base dir, no memo.
assert(!/^\s*(const|let|var)\s+\w*(DEFAULT_DIR|defaultDir|exportBaseDir|baseDir)\w*\s*=/m.test(ipcSrc),
  'no module-/function-level cached default base dir in ipc.ts')
assert(/function systemExportDefaultPath\(fileName: string\): string \{\s*\n\s*return exportDialogDefaultPath\(fileName, \(name\) => app\.getPath\(name\)\)/.test(ipcSrc),
  'systemExportDefaultPath re-resolves app.getPath on every call (no cached base dir)')
// `defaultName` must be handler-local, assigned from exportFileName/basename only.
assert(/const defaultName = exportFileName\(doc\.title, fmt\.ext\)/.test(ipcSrc),
  'saveFile hydrated branch: local `const defaultName = exportFileName(...)`')
assert(ipcSrc.includes('let defaultName: string'),
  'saveFile raw branch: `defaultName` is a handler-local `let`')
const rawAssigns = [...ipcSrc.matchAll(/(?<!const )defaultName = ([^\n;]+)/g)].map((m) => m[1].trim())
assert(rawAssigns.length === 2, `raw branch assigns defaultName twice (got ${rawAssigns.length})`)
for (const rhs of rawAssigns) {
  assert(/^exportFileName\(/.test(rhs) || /basename\(/.test(rhs),
    `raw-branch defaultName RHS is fresh (got \`${rhs.slice(0, 60)}\`)`)
}
// Office/export branches pass exportFileName inline, inside the anchor.
assert(ipcSrc.includes('defaultPath: systemExportDefaultPath(exportFileName(doc.title, sub))'),
  'export office branch passes systemExportDefaultPath(exportFileName(doc.title, sub))')
assert(ipcSrc.includes('defaultPath: systemExportDefaultPath(exportFileName(doc.title, format.ext))'),
  'export normal branch passes systemExportDefaultPath(exportFileName(doc.title, format.ext))')
assert(!/defaultPath:\s*exportFileName\(/.test(ipcSrc) && !/defaultPath:\s*defaultName,/.test(ipcSrc),
  'no defaultPath site passes a BARE file name (the §3 macOS volume-root bug)')

// ── 3. runExportSaveDialog forwards options verbatim ──
assert(ipcSrc.includes('.then(() => deps.showSaveDialog(win, options))'),
  'dialog invoked as deps.showSaveDialog(win, options) — no rewrite between calls')
assert(!/options\.defaultPath\s*=/.test(ipcSrc),
  'nothing reassigns options.defaultPath inside ipc.ts')

// ── 4. pendingExportDialogs / hydrateCache hold no dialog state ──
assert(ipcSrc.includes('pendingExportDialogs.set(win, finish)'),
  'pendingExportDialogs stores only the finish callback (no path)')
const pendingSets = [...ipcSrc.matchAll(/pendingExportDialogs\.set\(([^)]+)\)/g)]
assert(pendingSets.length === 1 && pendingSets[0][1].trim() === 'win, finish',
  'single pendingExportDialogs.set(win, finish) — nothing else cached per window')
assert(!/hydrateCache\.(set|get)\([^)]*defaultPath/i.test(ipcSrc),
  'hydrateCache never keyed by / holding dialog defaultPath')

// ── 5. panel choice used verbatim — app never appends an extension ──
assert(ipcSrc.includes('writeFileAtomicSync(outcome.filePath, readFileSync(abs))'),
  'office export writes outcome.filePath verbatim')
assert(ipcSrc.includes('writeFileAtomicSync(filePath, result.buffer)'),
  'normal export writes filePath (=== outcome.filePath) verbatim')
assert(!/filePath\s*\+/.test(ipcSrc) && !/outcome\.filePath\s*\+/.test(ipcSrc),
  'no string concatenation onto the panel-chosen path anywhere in ipc.ts')

// ── 6. exportFileName replaces trailing ext (eval-extracted from export.ts) ──
const trailingLine = exportSrc.split('\n').find((l) => l.startsWith('const TRAILING_EXT_RE = '))
assert(!!trailingLine, 'TRAILING_EXT_RE extractable from export.ts')
const fnBody = exportSrc.match(/export function exportFileName\(title: string \| undefined, ext: string, fallback = 'artifact'\): string \{([\s\S]*?)\n\}/)
assert(!!fnBody, 'exportFileName body extractable from export.ts')
// Build the real function: TRAILING_EXT_RE literal + body, param names preserved.
const trailingReSrc = trailingLine.replace('const TRAILING_EXT_RE = ', '').replace(/;$/, '')
const mkFn = new Function('TRAILING_EXT_RE', `return (function exportFileName(title, ext, fallback) {${fnBody[1]}\n})`)
const freshFn = mkFn(eval(trailingReSrc))
assert(freshFn('from-sheet.pdf', 'xlsx') === 'from-sheet.xlsx',
  `exportFileName replaces trailing ext (got \`${freshFn('from-sheet.pdf', 'xlsx')}\`)`)
assert(freshFn('fruit', 'xlsx') === 'fruit.xlsx',
  `exportFileName appends ext to bare name (got \`${freshFn('fruit', 'xlsx')}\`)`)
assert(freshFn('from-sheet.pdf', 'pdf') === 'from-sheet.pdf',
  `exportFileName idempotent on same ext (got \`${freshFn('from-sheet.pdf', 'pdf')}\`)`)
assert(!freshFn('from-sheet.pdf', 'xlsx').includes('.pdf.xlsx'),
  'app code cannot produce the observed `from-sheet.pdf.xlsx` double extension')

console.log(`\nRESULT: ok (${n} assertions) — no app-side dialog-name state; every defaultPath anchored + fresh; leak attribution stays appkit/unverified`)
