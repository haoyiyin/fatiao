#!/usr/bin/env node
/**
 * exportDialogTitle selfcheck — H50: the native save-dialog caption must follow the UI locale.
 *
 * Run (BOTH must work — the second is the point: it proves `exportDialogTitle.ts` →
 * `agent/bashGuard.ts` is electron-free / plain-node importable):
 *   node --import tsx apps/desktop/src/main/artifact/exportDialogTitle.selfcheck.mjs
 *   node             apps/desktop/src/main/artifact/exportDialogTitle.selfcheck.mjs
 *
 * Legs:
 *   [A] copy matrix — frozen strings; `FATIAO_UI_LOCALE` drives the default `locale` argument.
 *   [B] precedence — `<FATIAO_DATA_ROOT>/ui-locale` (file) beats a stale spawn-time env (mkdtemp).
 *   [C] source shape — `artifact/ipc.ts` keeps NO zh title literal and calls `exportDialogTitle(` at
 *       all 4 dialog sites; `workspaceExportDeliver.ts` has no literal and declares `title` as a
 *       REQUIRED option forwarded verbatim; `workspace/ipc.ts` supplies the localized title.
 *       Paths are env-overridable (`FATIAO_ARTIFACT_IPC_SRC` / `FATIAO_DELIVER_SRC` /
 *       `FATIAO_WORKSPACE_IPC_SRC`, mirroring
 *       `hooks/useAgentBridge.toolEndArtifacts.selfcheck.mjs`) so the guard can be pointed at a
 *       mutated copy and shown to go red.
 *   [D] negative control — each guard MUST reject an in-memory mutant (a guard that can only ever
 *       read one path proves nothing).
 */
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const agentDir = join(here, '..', 'agent')

// Plain-node loader: resolve extensionless relative specifiers inside apps/desktop to `.ts` (the
// hook shape already used by `agent/shellFloorLocale.selfcheck.mjs`). tsx/electron-vite do this
// themselves, so the same file runs unchanged under `node --import tsx`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') || context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})
// bashGuard.ts does `createRequire(__filename)`; that global does not exist in a plain-node ESM graph.
globalThis.__filename = join(agentDir, 'bashGuard.ts')
globalThis.__dirname = agentDir

const { exportDialogTitle } = await import('./exportDialogTitle.ts')

let failed = 0
let checks = 0
function check(label, cond) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const prevDr = process.env.FATIAO_DATA_ROOT
const prevLoc = process.env.FATIAO_UI_LOCALE
const setLocaleEnv = (v) => { if (v === undefined) delete process.env.FATIAO_UI_LOCALE; else process.env.FATIAO_UI_LOCALE = v }
const setDataRoot = (v) => { if (v === undefined) delete process.env.FATIAO_DATA_ROOT; else process.env.FATIAO_DATA_ROOT = v }

// ── [A] frozen copy matrix ────────────────────────────────────────────────────────────────────────
console.log('[A] copy matrix (explicit locale)')
check('A1 export/zh = 导出产物', exportDialogTitle('export', 'zh') === '导出产物')
check('A1 export/zh-CN = 导出产物', exportDialogTitle('export', 'zh-CN') === '导出产物')
check('A1 export/zh-Hant-TW = 导出产物', exportDialogTitle('export', 'zh-Hant-TW') === '导出产物')
check('A2 saveAs/zh = 另存文件', exportDialogTitle('saveAs', 'zh') === '另存文件')
check('A2 saveAs/zh-CN = 另存文件', exportDialogTitle('saveAs', 'zh-CN') === '另存文件')
check('A3 export/en = Export file', exportDialogTitle('export', 'en') === 'Export file')
check('A3 export/en-US = Export file', exportDialogTitle('export', 'en-US') === 'Export file')
check('A4 saveAs/en = Save as', exportDialogTitle('saveAs', 'en') === 'Save as')
check('A5 any non-zh locale falls back to en',
  exportDialogTitle('export', 'ja') === 'Export file' && exportDialogTitle('saveAs', 'de-DE') === 'Save as')
check('A6 en copy carries no CJK',
  !/[\u4e00-\u9fff]/.test(exportDialogTitle('export', 'en') + exportDialogTitle('saveAs', 'en')))
check('A7 unknown kind throws instead of a blank caption', (() => {
  try { exportDialogTitle('nope', 'en'); return false } catch { return true }
})())

console.log('[A] default locale = readUiLocale() (FATIAO_UI_LOCALE)')
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-export-title-'))
try {
  setDataRoot(undefined)
  setLocaleEnv('en')
  check('A8 FATIAO_UI_LOCALE=en → "Export file"', exportDialogTitle('export') === 'Export file')
  check('A8 FATIAO_UI_LOCALE=en → "Save as"', exportDialogTitle('saveAs') === 'Save as')
  setLocaleEnv('zh-CN')
  check('A9 FATIAO_UI_LOCALE=zh-CN → 导出产物 / 另存文件',
    exportDialogTitle('export') === '导出产物' && exportDialogTitle('saveAs') === '另存文件')
  setLocaleEnv(undefined)
  check('A10 locale unset → zh (historical default)',
    exportDialogTitle('export') === '导出产物' && exportDialogTitle('saveAs') === '另存文件')

  // ── [B] the mirrored file beats a stale spawn-time env ────────────────────────────────────────────
  console.log('[B] <FATIAO_DATA_ROOT>/ui-locale beats env')
  setDataRoot(tmp)
  writeFileSync(join(tmp, 'ui-locale'), 'en', 'utf8')
  setLocaleEnv('zh')
  check('B1 file=en over env=zh → English captions',
    exportDialogTitle('export') === 'Export file' && exportDialogTitle('saveAs') === 'Save as')
  writeFileSync(join(tmp, 'ui-locale'), 'zh-CN', 'utf8')
  setLocaleEnv('en')
  check('B2 file=zh-CN over env=en → zh captions',
    exportDialogTitle('export') === '导出产物' && exportDialogTitle('saveAs') === '另存文件')
  writeFileSync(join(tmp, 'ui-locale'), '  \n', 'utf8')
  setLocaleEnv('en')
  check('B3 blank file falls through to env=en', exportDialogTitle('export') === 'Export file')
} finally {
  rmSync(tmp, { recursive: true, force: true })
  setLocaleEnv(prevLoc)
  setDataRoot(prevDr)
}

// ── [C] source-shape guards (throwing asserts → the named rule IS the failure) ─────────────────────
const ARTIFACT_IPC_SRC = process.env.FATIAO_ARTIFACT_IPC_SRC || join(here, 'ipc.ts')
const DELIVER_SRC = process.env.FATIAO_DELIVER_SRC || join(here, 'workspaceExportDeliver.ts')
const WORKSPACE_IPC_SRC = process.env.FATIAO_WORKSPACE_IPC_SRC || join(here, '..', 'workspace', 'ipc.ts')

/** artifact/ipc.ts: no hardcoded dialog title left, and every save-dialog site is locale-driven. */
export function assertArtifactIpcShape(src) {
  assert.ok(/import\s*\{\s*exportDialogTitle\s*\}\s*from\s*'\.\/exportDialogTitle'/.test(src),
    'IPC_IMPORTS_HELPER: artifact/ipc.ts must import exportDialogTitle')
  assert.ok(!src.includes("title: '导出产物'"),
    'IPC_NO_HARDCODED_EXPORT_TITLE: artifact/ipc.ts must not hardcode title: \'导出产物\'')
  assert.ok(!src.includes("title: '另存文件'"),
    'IPC_NO_HARDCODED_SAVEAS_TITLE: artifact/ipc.ts must not hardcode title: \'另存文件\'')
  assert.ok(!src.includes('导出产物') && !src.includes('另存文件'),
    'IPC_NO_ZH_TITLE_LITERAL_ANYWHERE: artifact/ipc.ts must contain no zh dialog-title literal')
  const exportSites = (src.match(/title:\s*exportDialogTitle\('export'\)/g) ?? []).length
  const saveAsSites = (src.match(/title:\s*exportDialogTitle\('saveAs'\)/g) ?? []).length
  assert.equal(exportSites, 2,
    `IPC_EXPORT_SITES_USE_HELPER: artifact/ipc.ts must call exportDialogTitle('export') at 2 sites, saw ${exportSites}`)
  assert.equal(saveAsSites, 2,
    `IPC_SAVEAS_SITES_USE_HELPER: artifact/ipc.ts must call exportDialogTitle('saveAs') at 2 sites, saw ${saveAsSites}`)
  const dialogCalls = (src.match(/runExportSaveDialog\(\s*win,/g) ?? []).length
  const localeTitles = (src.match(/title:\s*exportDialogTitle\(/g) ?? []).length
  assert.equal(dialogCalls, localeTitles,
    `IPC_EVERY_DIALOG_IS_LOCALIZED: every runExportSaveDialog call must pass a localized title (calls=${dialogCalls} titles=${localeTitles})`)
}

/** workspaceExportDeliver.ts: `title` is a REQUIRED caller-supplied field, forwarded verbatim. */
export function assertDeliverShape(src) {
  assert.ok(!src.includes('导出产物'),
    'DELIVER_NO_ZH_TITLE_LITERAL: workspaceExportDeliver.ts must not contain the 导出产物 literal')
  assert.ok(/\n {4}title: string\n/.test(src),
    'DELIVER_TITLE_REQUIRED_FIELD: deliverWorkspaceExport opts must declare a required `title: string`')
  assert.ok(!/title\?\s*:/.test(src),
    'DELIVER_TITLE_NOT_OPTIONAL: deliverWorkspaceExport title must be required, not optional')
  assert.ok(/showSaveDialog\(\{[\s\S]{0,160}?title: opts\.title,/.test(src),
    'DELIVER_TITLE_PASSED_THROUGH: the caller-supplied title must reach deps.showSaveDialog verbatim')
}

/** workspace/ipc.ts: the deliverWorkspaceExport call site supplies the localized title. */
export function assertWorkspaceIpcShape(src) {
  assert.ok(/import\s*\{\s*exportDialogTitle\s*\}\s*from\s*'\.\.\/artifact\/exportDialogTitle'/.test(src),
    'WS_IPC_IMPORTS_HELPER: workspace/ipc.ts must import exportDialogTitle')
  const call = src.indexOf('await deliverWorkspaceExport(')
  assert.ok(call > 0, 'WS_IPC_CALLS_DELIVER: workspace/ipc.ts must call deliverWorkspaceExport')
  assert.ok(/title:\s*exportDialogTitle\('export'\)/.test(src.slice(call, call + 400)),
    "WS_IPC_PASSES_TITLE: the deliverWorkspaceExport call site must pass title: exportDialogTitle('export')")
}

console.log('[C] source shape')
// The three paths are env-overridable so a mutated COPY can be pointed at them (see the lane report's
// falsification leg). A throw here is reported as a named FAIL instead of crashing the run.
const srcLeg = (label, path, fn) => {
  try {
    fn(readFileSync(path, 'utf8'))
    check(`${label} (${path})`, true)
  } catch (err) {
    console.error(`  source under test: ${path}`)
    check(`${label} — ${String(err.message ?? err).split('\n')[0]}`, false)
  }
}
srcLeg('C1 artifact/ipc.ts has no hardcoded title and 4 locale-driven sites', ARTIFACT_IPC_SRC, assertArtifactIpcShape)
srcLeg('C2 workspaceExportDeliver.ts requires the caller title and forwards it', DELIVER_SRC, assertDeliverShape)
srcLeg('C3 workspace/ipc.ts passes title: exportDialogTitle(\'export\')', WORKSPACE_IPC_SRC, assertWorkspaceIpcShape)

// ── [D] negative control: the guards must be able to go RED ────────────────────────────────────────
console.log('[D] negative control (guards must reject mutants)')
// [D] deliberately reads the PRISTINE default paths (ignoring the [C] env overrides): its job is to
// prove the rules have teeth, so pointing a [C] leg at a mutated copy can never silence a control.
const realArtifactIpc = readFileSync(join(here, 'ipc.ts'), 'utf8')
const realDeliver = readFileSync(join(here, 'workspaceExportDeliver.ts'), 'utf8')
const realWorkspaceIpc = readFileSync(join(here, '..', 'workspace', 'ipc.ts'), 'utf8')

const red = (label, fn, expectedName) => {
  checks++
  try {
    fn()
  } catch (err) {
    const name = String(err.message ?? err).split('\n')[0]
    if (expectedName.test(name)) {
      console.log(`PASS: ${label} → RED by assertion \`${name}\``)
      return
    }
    failed++
    console.error(`FAIL: ${label} threw an unexpected rule: ${name}`)
    return
  }
  failed++
  console.error(`FAIL: ${label} — the guard stayed GREEN on a mutant (toothless)`)
}

// Baselines are normalized to the shape the guards REQUIRE, so every control mutates exactly ONE
// known-good site and reports precisely the rule it is meant to break.
const normalizeArtifactSites = (s) => s
  .replace(/title:\s*'导出产物'/g, "title: exportDialogTitle('export')")
  .replace(/title:\s*'另存文件'/g, "title: exportDialogTitle('saveAs')")
const baseArtifactIpc = normalizeArtifactSites(realArtifactIpc)
const baseDeliver = realDeliver.includes('title: opts.title,')
  ? realDeliver
  : realDeliver.replace(/title:\s*'[^']*'/, 'title: opts.title')
const baseWorkspace = realWorkspaceIpc.includes("title: exportDialogTitle('export')")
  ? realWorkspaceIpc
  : realWorkspaceIpc.replace('await deliverWorkspaceExport(\n    { ', "await deliverWorkspaceExport(\n    { title: exportDialogTitle('export'), ")

// `mutate` refuses to report a green mutant when the pattern did not apply (that would be a silent
// toothless leg), and otherwise feeds the mutant to the guard it is supposed to break.
const mutate = (label, base, guard, pattern, replacement, expectedName) => {
  const mutated = base.replace(pattern, replacement)
  if (mutated === base) {
    checks++
    failed++
    console.error(`FAIL: ${label} — mutant pattern ${pattern} did not match the source under test`)
    return
  }
  red(label, () => guard(mutated), expectedName)
}

mutate('D1 artifact/ipc.ts with one hardcoded 导出产物 title restored', baseArtifactIpc, assertArtifactIpcShape,
  /title: exportDialogTitle\('export'\)/, "title: '导出产物'",
  /^IPC_NO_HARDCODED_EXPORT_TITLE/)
mutate('D2 artifact/ipc.ts with one hardcoded 另存文件 title restored', baseArtifactIpc, assertArtifactIpcShape,
  /title: exportDialogTitle\('saveAs'\)/, "title: '另存文件'",
  /^IPC_NO_HARDCODED_SAVEAS_TITLE/)
mutate('D3 artifact/ipc.ts with one site not calling the helper', baseArtifactIpc, assertArtifactIpcShape,
  /title: exportDialogTitle\('saveAs'\)/, 'title: legacyTitle',
  /^IPC_SAVEAS_SITES_USE_HELPER|^IPC_EVERY_DIALOG_IS_LOCALIZED/)
mutate('D4 deliver re-introduces the 导出产物 literal', baseDeliver, assertDeliverShape,
  'title: opts.title,', "title: '导出产物',",
  /^DELIVER_NO_ZH_TITLE_LITERAL/)
mutate('D5 deliver makes title optional again', baseDeliver, assertDeliverShape,
  '\n    title: string\n', '\n    title?: string\n',
  /^DELIVER_TITLE_REQUIRED_FIELD|^DELIVER_TITLE_NOT_OPTIONAL/)
mutate('D6 deliver stops forwarding the caller title', baseDeliver, assertDeliverShape,
  'title: opts.title,', "title: 'whatever',",
  /^DELIVER_TITLE_PASSED_THROUGH/)
mutate('D7 workspace/ipc.ts stops passing the title', baseWorkspace, assertWorkspaceIpcShape,
  /title: exportDialogTitle\('export'\), /, '',
  /^WS_IPC_PASSES_TITLE/)

console.log(`\nexportDialogTitle.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`exportDialogTitle.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('exportDialogTitle.selfcheck: ALL PASSED')
