#!/usr/bin/env node
/**
 * host-qa-1023 §3 — the export save dialog's default PATH must be anchored to a writable directory.
 *
 * Measured on macos-arm64: `defaultPath: exportFileName(doc.title, ext)` is a BARE file name, so the
 * macOS panel opened at the volume root (`Where = "Macintosh HD"`) and Save answered
 * `{ok:false, fatiaoCode:'E_ARTIFACT_EXPORT_FAILED', message:"EROFS: read-only file system,
 * open '/.qa-report.md.38332.7.tmp'"}`. Windows/GTK hide it behind "last used directory", which is
 * why only the mac lane saw it.
 *
 * What this file asserts (plain node, NO electron — the real `ipc.ts` helpers are extracted from
 * source and evaluated, exactly like exportDialogDefault.selfcheck.mjs does for `exportFileName`):
 *  1. the base-dir chain walks downloads → documents → home, and treats BOTH a throw and an empty
 *     (or non-absolute, or volume-root) answer as "unavailable";
 *  2. the resolved defaultPath is absolute, sits directly inside the chosen base dir, and never
 *     equals the volume root — including for titles carrying `../` and `C:\` shapes;
 *  3. `exportFileName` is untouched: its sanitising still produces a plain leaf, and the pairing
 *     exportFileName → anchor keeps every traversal attempt inside the base dir;
 *  4. every dialog call site in ipc.ts is anchored (all FOUR, not half of them) and re-resolves
 *     `app.getPath` per call (no cached base dir, no module-level path state).
 *
 * Run: node apps/desktop/src/main/artifact/exportDefaultDir.selfcheck.mjs
 */
import { readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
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

// ── extract the REAL helpers out of ipc.ts and make them callable ──
function extractFn(name) {
  const re = new RegExp(`export function ${name}\\([\\s\\S]*?\\)\\s*:\\s*string\\s*\\{`)
  const m = ipcSrc.match(re)
  if (!m) return null
  const start = m.index + m[0].length - 1
  let depth = 0
  for (let i = start; i < ipcSrc.length; i++) {
    const c = ipcSrc[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return ipcSrc.slice(start + 1, i)
    }
  }
  return null
}
const baseBody = extractFn('resolveExportDefaultDir')
const pathBody = extractFn('exportDialogDefaultPath')
assert(!!baseBody, 'resolveExportDefaultDir extractable from ipc.ts')
assert(!!pathBody, 'exportDialogDefaultPath extractable from ipc.ts')
// The module-level candidate list the base resolver walks (a LIST of folder names, not a path).
const orderLine = ipcSrc.split('\n').find((l) => l.startsWith('const EXPORT_DIALOG_DIR_ORDER'))
assert(!!orderLine, 'EXPORT_DIALOG_DIR_ORDER extractable from ipc.ts')
const ORDER = eval(orderLine.slice(orderLine.indexOf('[')))
assert(JSON.stringify(ORDER) === JSON.stringify(['downloads', 'documents', 'home']),
  `base-dir order is downloads → documents → home (got ${JSON.stringify(ORDER)})`)

const resolveExportDefaultDir = new Function('isAbsolute', 'EXPORT_DIALOG_DIR_ORDER',
  `return (function resolveExportDefaultDir(getPath) {${baseBody}\n})`)(isAbsolute, ORDER)
const exportDialogDefaultPath = new Function('join', 'resolveExportDefaultDir',
  `return (function exportDialogDefaultPath(fileName, getPath) {${pathBody}\n})`)(join, resolveExportDefaultDir)

// ── the REAL exportFileName (same extract-and-eval route as the sibling selfcheck) ──
const trailingLine = exportSrc.split('\n').find((l) => l.startsWith('const TRAILING_EXT_RE = '))
const fnBody = exportSrc.match(/export function exportFileName\(title: string \| undefined, ext: string, fallback = 'artifact'\): string \{([\s\S]*?)\n\}/)
assert(!!trailingLine && !!fnBody, 'exportFileName + TRAILING_EXT_RE extractable from export.ts')
const exportFileName = new Function('TRAILING_EXT_RE',
  `return (function exportFileName(title, ext, fallback = 'artifact') {${fnBody[1]}\n})`)(eval(trailingLine.replace('const TRAILING_EXT_RE = ', '').replace(/;$/, '')))
// Guard the extraction itself: an empty title must fall back to `artifact.md` (the real default),
// not to `undefined.md` — a stale extractor would make every title assertion above meaningless.
assert(exportFileName(undefined, 'md') === 'artifact.md',
  `extracted exportFileName keeps its fallback (got \`${exportFileName(undefined, 'md')}\`)`)

// The base dirs are synthetic (resolved as data by the helper); this is the exact mac shape from
// the finding, so the assertions below read like the AX/tmp-path evidence.
const DL = '/Users/example/Downloads'
const DOC = '/Users/example/Documents'
const HOME = '/Users/example'
const ALL_OK = (name) => ({ downloads: DL, documents: DOC, home: HOME })[name]

// ── 1. base-dir resolution + fallback chain ──
assert(resolveExportDefaultDir(ALL_OK) === DL, 'downloads wins when it is available')
assert(resolveExportDefaultDir(() => { throw new Error('ENOENT: masked') }) === '',
  'every candidate throwing ⇒ no base dir (and no crash)')
const calls = []
const order = []
const getPathThrowDownloads = (name) => {
  order.push(name)
  if (name === 'downloads') throw new Error('downloads unavailable')
  if (name === 'documents') return ''
  return HOME
}
assert(resolveExportDefaultDir(getPathThrowDownloads) === HOME,
  'downloads throws AND documents is empty ⇒ home')
assert(order.join(',') === 'downloads,documents,home',
  `the chain walks downloads → documents → home in order (got ${order.join(' → ')})`)
assert(resolveExportDefaultDir((name) => (name === 'downloads' ? '' : DOC)) === DOC,
  'downloads returning an empty string falls back to documents')
assert(resolveExportDefaultDir((name) => (name === 'downloads' ? 'Downloads' : DOC)) === DOC,
  'a non-absolute downloads answer is rejected (it would leave the panel unanchored)')
assert(resolveExportDefaultDir((name) => (name === 'downloads' ? '/' : DOC)) === DOC,
  'the volume root "/" is rejected as a base dir (that IS the EROFS failure)')
assert(resolveExportDefaultDir((name) => (name === 'downloads' ? '/var/tmp' : DOC)) === '/var/tmp',
  'a non-Downloads absolute dir is still usable (downloads moved / redirected)')
void calls

// ── 2. resolved defaultPath: absolute, inside the base dir, never the root ──
function insideBase(resolved, base) {
  return isAbsolute(resolved) && dirname(resolved) === base && !resolved.split(/[\\/]/).includes('..')
}
for (const [label, title, ext] of [
  ['plain title', 'qa-report', 'md'],
  ['posix traversal title', '../../../../etc/passwd', 'md'],
  ['dotdot-inside title', 'a/../../b', 'pdf'],
  ['windows path title', 'C:\\Users\\example\\x.docx', 'docx'],
  ['mixed separators', 'C:\\a\\b/../../evil.md', 'md'],
  ['drive-letter only', 'C:', 'md'],
  ['empty title', '', 'md'],
  ['dots-only title', '...', 'md'],
]) {
  const name = exportFileName(title, ext)
  const resolved = exportDialogDefaultPath(name, ALL_OK)
  assert(insideBase(resolved, DL),
    `§3 title \`${label}\` → exportFileName=\`${name}\` resolves INSIDE the base dir (got \`${resolved}\`)`)
  assert(resolved !== name && resolved !== '/',
    `§3 title \`${label}\` is never a bare name and never the root`)
  assert(basename(resolved) === name,
    `§3 title \`${label}\` keeps the sanitised leaf untouched (got \`${basename(resolved)}\`)`)
}
// exportFileName itself is untouched: a plain leaf, extension replaced, traversal neutralised.
assert(exportFileName('../../etc/passwd', 'md') === 'passwd.md',
  'exportFileName still strips traversal (unchanged) — got ' + exportFileName('../../etc/passwd', 'md'))
assert(exportFileName('C:\\Users\\example\\x.docx', 'xlsx') === 'x.xlsx',
  'exportFileName still strips a Windows path (unchanged) — got ' + exportFileName('C:\\Users\\example\\x.docx', 'xlsx'))

// The anchor ALSO contains a raw, un-sanitised name (defence in depth if a future caller forgets).
for (const raw of ['../../etc/cron.d/x', '/etc/passwd', 'C:\\Windows\\system32\\evil.dll', `${DL}/deep/escape.md`]) {
  const resolved = exportDialogDefaultPath(raw, ALL_OK)
  assert(insideBase(resolved, DL) || resolved === join(DL, basename(raw)),
    `raw name \`${raw}\` cannot escape ${DL} (got \`${resolved}\`)`)
}
// Degenerate names must not prefill a directory-only path that silently loses the file name.
assert(exportDialogDefaultPath('', ALL_OK) === DL, 'an empty name still anchors to the base dir')
assert(exportDialogDefaultPath('notes.md', () => { throw new Error('no special folders at all') }) === 'notes.md',
  'when NO base dir resolves the bare name is kept (pre-fix behaviour, documented last resort)')
// The exact measured mac shape: /qa-report.md must never be what we hand the panel.
const macLike = exportDialogDefaultPath(exportFileName('qa-report', 'md'), (name) => ({ downloads: '/Users/example/Downloads' })[name] ?? HOME)
assert(macLike === '/Users/example/Downloads/qa-report.md' && isAbsolute(macLike) && dirname(macLike) !== '/',
  `the measured mac case resolves to \`${macLike}\` (was "/" → EROFS)`)
assert(!(macLike === '/qa-report.md'), 'the resolved path is not the EROFS path from the finding')

// ── 3. every dialog call site is anchored, freshly derived, and re-resolves per call ──
const anchoredSites = [...ipcSrc.matchAll(/defaultPath:\s*systemExportDefaultPath\(/g)]
assert(anchoredSites.length === 4, `all 4 export/save-as call sites are anchored (got ${anchoredSites.length})`)
assert(!/defaultPath:\s*(exportFileName\(|defaultName)/.test(ipcSrc),
  'no call site passes a BARE file name any more (the §3 defect)')
assert(/function systemExportDefaultPath\(fileName: string\): string \{\s*\n\s*return exportDialogDefaultPath\(fileName, \(name\) => app\.getPath\(name\)\)/.test(ipcSrc),
  'systemExportDefaultPath calls app.getPath inside the call (resolved fresh, never cached)')
// Two successive calls with a moving base dir prove nothing is memoised between exports.
let flip = 0
const moving = (name) => {
  if (name !== 'downloads') return HOME
  return ++flip % 2 === 1 ? DL : DOC
}
const first = exportDialogDefaultPath('a.md', moving)
const second = exportDialogDefaultPath('a.md', moving)
assert(first === join(DL, 'a.md') && second === join(DOC, 'a.md'),
  `the base dir is re-resolved per call — no cache (got \`${first}\` then \`${second}\`)`)

console.log(`\nRESULT: ok (${n} assertions) — §3 export default path is anchored, absolute, inside the base dir, fallback downloads→documents→home`)
