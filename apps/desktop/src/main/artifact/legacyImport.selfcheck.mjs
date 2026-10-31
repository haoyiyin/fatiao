#!/usr/bin/env node
/**
 * legacyImport.selfcheck.mjs — P1-D2: `.doc/.xls/.ppt` → engine normalizes to OOXML → EXISTING parsers.
 *
 * run: node --import tsx apps/desktop/src/main/artifact/legacyImport.selfcheck.mjs
 * (every module is loaded with the SAME relative, extensionless specifier the production code uses, so
 * this drives the very instances that ship.)
 *
 * WHAT IS COVERED, AND WHY EACH PART IS HERE
 * ------------------------------------------
 * A. the fixed chain, END TO END, ON REAL OLE FILES: a genuine BIFF8 `.doc`/`.xls`/`.ppt` (magic
 *    D0CF11E0A1B11AE1, NOT a renamed zip) is imported through `importSessionCwdFile` and the card's
 *    md / SheetModel / html is asserted to carry the fixture's own Chinese text, the FULL multi-sheet
 *    workbook, and the bold marker. The original is KEPT and a copy is preserved under the session's .artifacts/
 *    (2026-10-01: no delete-on-import), and the .doc digest then EXPORTS its PDF through the engine.
 * B. THE ANTI-`→txt` PROBE: the engine's own `.doc → .txt` product is generated next to ours and
 *    asserted to be MISSING the `**bold**` marker that our markdown carries. That is what makes "we
 *    took the OOXML detour, not the txt shortcut" a measured fact instead of a claim (plan §7.2).
 * C. fail-closed: with the engine root pinned at a non-existent directory, normalization returns
 *    `E_OFFICE_BINARY_MISSING` (and the callback never runs); `ingestOffice` — the road the ipc
 *    hydrate/reingest handlers use — still yields a usable file card and reports that code plus the
 *    explicit "这条文件需要引擎" sentence. Nothing throws.
 * C2. THE SAME CONTRACT ON THE FULL IMPORT ROAD: a text file named `.doc` is rejected by the engine
 *    (`invalid-document` → `E_OFFICE_ENGINE`), and `importSessionCwdFile` turns that into a file card,
 *    KEEPS the original, and puts the code on the warning channel.
 * D. blast radius: `.docx` and `.md` imports are UNAFFECTED by the engine being out of the picture.
 * E. `.wps` (engine cannot read it) → `E_OFFICE_UNSUPPORTED` + original kept; never a silent card.
 * F. no half-written products: no `fatiao-legacy-ooxml-*` dir survives any of the runs.
 * G. the pure tables stay honest: since 2026-10-01 OFFICE_SOURCE_EXTS is all SIX Office families (the
 *    engine-PDF road was widened by user decision together with "keep the original"), `planPdfExport`
 *    sends every legacy digest to the engine, and `importRouting` carries the normalize target /
 *    unsupported flag.
 *
 * FIXTURES: `mkdtempSync(<tmp>/fatiao-…)`, removed in a finally. The 145 MB payload is NOT copied —
 * the staged root under apps/desktop/resources/office/linux-x64 is used in place.
 *
 * WHERE THE OLE FIXTURES COME FROM: the bundled kit CANNOT WRITE `.doc/.xls/.ppt` (its
 * CONVERSION_FORMATS only lists OOXML/ODF/pdf/txt/csv outputs — verified against the installed kit), so
 * a GENUINE OLE container cannot be produced by the engine under test. The system LibreOffice, when
 * present, is used purely as a FIXTURE GENERATOR (`soffice --convert-to doc:"MS Word 97"`); the code
 * under test never invokes it. On a machine without `soffice` the OLE block A/B is SKIPPED loudly and
 * the negative/table assertions (C–G) still run against a synthetic OLE-magic stub.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../../../..')
const STAGED_ROOT = join(REPO, 'apps/desktop/resources/office/linux-x64')

let n = 0
let skipped = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}
function skip(label) {
  skipped++
  console.log('SKIP', label)
}

// ── what is under test (same specifiers as production) ────────────────────────────────────────────
const { importSessionCwdFile } = await import('./tools')
const { loadArtifact, setArtifactDataRoot } = await import('./store')
const { setSessionsDataRoot, ensureSessionDir } = await import('../session/store')
const { ingestOffice, OFFICE_SOURCE_EXTS, planPdfExport } = await import('./officeIngest')
const { disposeConverter, convertWithEngine } = await import('./officeEngine')
const { LEGACY_OFFICE_EXTS, isLegacyOfficeExt, legacyNormalizeTarget, isEngineUnsupportedOfficeExt, withNormalizedOoxml, WPS_NEEDS_ENGINE_MESSAGE } =
  await import('./legacyConvert')
const { getImportRoute } = await import('./importRouting')
const { exportArtifactFile } = await import('./export')
const { docToDocx } = await import('./docxOoxml')
const { sheetToXlsx } = await import('./xlsxOoxml')
const { deckToPptx } = await import('./pptxOoxml')

const OLE_MAGIC = 'd0cf11e0a1b11ae1'
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-d2-'))
const dataRoot = join(tmp, 'data')
const staging = join(tmp, 'staging')
const BAD_ROOT = join(tmp, 'not-staged', 'linux-x64')
const sessionId = 'sess-d2-' + Date.now()
mkdirSync(staging, { recursive: true })
process.env.FATIAO_DATA_ROOT = dataRoot
setArtifactDataRoot(dataRoot)
setSessionsDataRoot(dataRoot)
const sessionCwd = ensureSessionDir(sessionId).absolutePath
// Fixture dirs that predate this run: the "nothing left behind" assertions must not be tripped by an
// abandoned dir from an unrelated earlier run.
const beforeLegacyDirs = readdirSync(tmpdir()).filter((d) => d.startsWith('fatiao-legacy-ooxml-'))

// ── fixture builders (the app's own OOXML writers) ───────────────────────────────────────────────
async function writeOoxmlFixtures() {
  const doc = {
    version: 1,
    blocks: [
      { kind: 'heading', level: 1, runs: [{ text: '季度经营报告' }] },
      { kind: 'paragraph', runs: [{ text: '本季度营收' }, { text: '增长显著', bold: true }] },
      { kind: 'listItem', ordered: false, level: 0, runs: [{ text: '第一项要点' }] },
      { kind: 'table', rows: [[{ runs: [{ text: '区域' }], blocks: [] }, { runs: [{ text: '金额' }], blocks: [] }], [{ runs: [{ text: '华东' }], blocks: [] }, { runs: [{ text: '128' }], blocks: [] }]] },
    ],
  }
  writeFileSync(join(staging, 'src.docx'), await docToDocx(doc))

  const cell = (row, col, v, extra) => ({
    ref: `${String.fromCharCode(65 + col)}${row + 1}`,
    row,
    col,
    value: typeof v === 'number' ? { t: 'n', v } : { t: 's', v },
    ...(extra ?? {}),
  })
  const sheet = {
    version: 1,
    sheets: [
      {
        name: '概览',
        cells: [cell(0, 0, '指标'), cell(0, 1, '数值'), cell(1, 0, '营收'), cell(1, 1, 128), cell(2, 0, '合计'), cell(2, 1, 3, { formula: '=1+2' })],
        maxRow: 2,
        maxCol: 1,
      },
      { name: '明细', cells: [cell(0, 0, '项目'), cell(0, 1, '备注'), cell(1, 0, 'A'), cell(1, 1, '第二条工作表')], maxRow: 1, maxCol: 1 },
    ],
  }
  writeFileSync(join(staging, 'src.xlsx'), await sheetToXlsx(sheet))

  const deck = {
    version: 2,
    width: 1280,
    height: 720,
    slides: [
      { bg: '#ffffff', fg: '#111111', blocks: [{ x: 5, y: 5, w: 90, h: 15, lines: ['发条演示标题'], kind: 'text' }] },
      { bg: '#ffffff', fg: '#111111', blocks: [{ x: 5, y: 5, w: 90, h: 15, lines: ['第二页要点'], kind: 'text' }] },
    ],
  }
  writeFileSync(join(staging, 'src.pptx'), await deckToPptx(deck))
}

function sofficeAvailable() {
  try {
    execFileSync('soffice', ['--version'], { timeout: 30000, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

/** System LibreOffice as a FIXTURE GENERATOR only (see the header). Returns true when all three landed. */
function generateOleFixtures() {
  const profile = join(staging, 'lo-profile')
  mkdirSync(profile, { recursive: true })
  const common = ['--headless', `-env:UserInstallation=file://${profile}`, '--norestore']
  const specs = [
    ['src.docx', 'doc', 'MS Word 97'],
    ['src.xlsx', 'xls', 'MS Excel 97'],
    ['src.pptx', 'ppt', 'MS PowerPoint 97'],
  ]
  for (const [src, ext, filter] of specs) {
    try {
      execFileSync('soffice', [...common, '--convert-to', `${ext}:${filter}`, '--outdir', staging, join(staging, src)], {
        timeout: 120000,
        stdio: 'pipe',
      })
    } catch (e) {
      console.log(`  (soffice ${src} → ${ext} failed: ${String(e.message).slice(0, 120)})`)
    }
  }
  return specs.every(([, ext]) => existsSync(join(staging, `src.${ext}`)))
}

/** A stand-in for the negative cases when LibreOffice is absent: right magic, right name, junk body. */
function syntheticOle(name) {
  const buf = Buffer.alloc(2048)
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(buf, 0)
  writeFileSync(join(staging, name), buf)
}

/** Capture console.warn — the import path's visible "never silent" channel for converter degradations. */
function captureWarn(fn) {
  const orig = console.warn
  const lines = []
  console.warn = (...args) => {
    lines.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '))
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.warn = orig
    })
    .then((value) => ({ value, lines }))
}

/** Import a copy of `name` from the staging dir into the session cwd and return the saved artifact. */
async function importFixture(name, asName) {
  const target = join(sessionCwd, asName ?? name)
  copyFileSync(join(staging, name), target)
  const meta = await importSessionCwdFile({ absPath: target, sessionCwd, sessionId })
  return { meta, target }
}

const legacyTmpDirs = () => readdirSync(tmpdir()).filter((d) => d.startsWith('fatiao-legacy-ooxml-'))

try {
  mkdirSync(dataRoot, { recursive: true })
  await writeOoxmlFixtures()

  // ── G. the pure tables (run first: they need nothing) ───────────────────────────────────────────
  ok(LEGACY_OFFICE_EXTS.join(',') === '.doc,.xls,.ppt', 'the legacy set is exactly the three OLE families')
  ok(isLegacyOfficeExt('.DOC') && isLegacyOfficeExt('.xls') && isLegacyOfficeExt('.ppt'), 'legacy detection is case-insensitive')
  ok(!isLegacyOfficeExt('.docx'), 'a native OOXML ext is NOT a legacy normalize target')
  ok(legacyNormalizeTarget('.doc') === '.docx' && legacyNormalizeTarget('.xls') === '.xlsx' && legacyNormalizeTarget('.ppt') === '.pptx', 'each legacy family maps to its OOXML sibling')
  ok(legacyNormalizeTarget('.csv') === null, 'an unsupported ext has no normalize target')
  ok(isEngineUnsupportedOfficeExt('.wps') && !isEngineUnsupportedOfficeExt('.doc'), '.wps is the declared unsupported family')
  ok(
    OFFICE_SOURCE_EXTS.join(',') === '.docx,.xlsx,.pptx,.doc,.xls,.ppt',
    `the engine-PDF road IS widened to all six Office families (2026-10-01 decision) (${OFFICE_SOURCE_EXTS.join(',')})`,
  )
  // (d) legacy digests now take the ENGINE road, not the Chromium re-set
  ok(planPdfExport({ sourcePath: '别人给的.doc' }).road === 'engine', 'a .doc digest exports its PDF through the engine now')
  ok(
    planPdfExport({ sourcePath: '别人给的.xls' }).road === 'engine' && planPdfExport({ sourcePath: '别人给的.ppt' }).road === 'engine',
    'same for .xls/.ppt',
  )
  ok(getImportRoute('.doc', true).legacyTo === '.docx' && getImportRoute('.xls', true).legacyTo === '.xlsx' && getImportRoute('.ppt', true).legacyTo === '.pptx', 'the routing table carries the OOXML normalize target')
  ok(getImportRoute('.docx', true).legacyTo === null, 'a native import has no normalize step')
  ok(getImportRoute('.wps', true).unsupportedOffice === true && getImportRoute('.wps', true).office === false, '.wps is flagged unsupported AND never deleteable')
  ok(getImportRoute('.wps', true).deleteSource === false, '.wps can never have its original deleted')

  // ── real OLE fixtures ──────────────────────────────────────────────────────────────────────────
  const haveSoffice = sofficeAvailable() && generateOleFixtures()
  if (!haveSoffice) {
    skip('system soffice absent → the REAL OLE end-to-end block (A/B) cannot run; negative cases use a synthetic OLE-magic stub')
    for (const name of ['src.doc', 'src.xls', 'src.ppt']) if (!existsSync(join(staging, name))) syntheticOle(name)
  } else {
    for (const ext of ['doc', 'xls', 'ppt']) {
      const bytes = readFileSync(join(staging, `src.${ext}`))
      ok(bytes.subarray(0, 8).toString('hex') === OLE_MAGIC, `the .${ext} fixture is a real OLE container, not a renamed zip`)
      ok(bytes.subarray(0, 2).toString('latin1') !== 'PK', `the .${ext} fixture is NOT a zip (so a zip parser must fail on it)`)
    }
  }

  // ── A. THE FIXED CHAIN, end to end, on the real files ──────────────────────────────────────────
  if (haveSoffice) {
    // .doc → engine → .docx → convertToMd → markdown
    const docImport = await importFixture('src.doc', '季度报告.doc')
    ok(docImport.meta && docImport.meta.format === 'document', `a .doc imports as a document card (${docImport.meta?.format})`)
    const docArt = await loadArtifact(docImport.meta.id)
    ok(docArt.content.format === 'document' && typeof docArt.content.markdown === 'string', 'the card content is markdown')
    const md = docArt.content.markdown
    ok(md.includes('季度经营报告'), `the markdown carries the fixture heading (${JSON.stringify(md.slice(0, 40))})`)
    ok(md.includes('第一项要点'), 'the markdown carries the fixture list item')
    ok(md.includes('**增长显著**'), 'the markdown keeps the **bold** MARKER (our convertToMd output, not engine →txt)')
    ok(existsSync(docImport.target), 'the original .doc is KEPT after import (no delete-on-import since 2026-10-01)')
    ok(
      typeof docArt.originalRef === 'string' && existsSync(join(dataRoot, docArt.originalRef)),
      `the preserved copy is stored under the session's .artifacts/ (${docArt.originalRef})`,
    )
    ok(
      readFileSync(join(dataRoot, docArt.originalRef)).subarray(0, 8).toString('hex') === OLE_MAGIC,
      'the preserved copy is the ORIGINAL OLE bytes, not the normalized OOXML',
    )
    // (d) end-to-end: a PDF export of the .doc digest goes through the ENGINE on the preserved copy —
    // printToPDF would THROW headless, so real `%PDF-` bytes here prove the engine road was taken.
    const docPdf = await exportArtifactFile(docArt, { ext: 'pdf' })
    ok(
      docPdf.ext === 'pdf' && docPdf.buffer.subarray(0, 5).toString('latin1') === '%PDF-',
      `a .doc digest exports a real engine PDF (${docPdf.buffer.length} bytes)`,
    )
    ok(docPdf.degradations.length === 0, `the .doc engine PDF export carries no degradation (${JSON.stringify(docPdf.degradations)})`)

    // ── B. the anti-`→txt` probe: the engine CAN emit txt, and its txt LOSES the marker ───────────
    const txtOut = join(staging, 'engine-probe.txt')
    const txt = await convertWithEngine({ inputPath: join(staging, 'src.doc'), outputPath: txtOut, op: 'convert', engineRoot: STAGED_ROOT, timeoutMs: 180000 })
    ok(txt.ok === true, `the engine can be asked for a .doc → .txt product directly (${txt.ok ? '' : txt.code})`)
    const txtText = txt.ok ? readFileSync(txtOut, 'utf8') : ''
    ok(txtText.length > 0, `the engine txt probe wrote ${txtText.length} chars`)
    ok(!txtText.includes('**'), 'the engine txt drops the **bold** marker — so the marker in our markdown PROVES we did not take the →txt road')
    ok(txtText.includes('季度经营报告'), 'both roads see the same words, only one keeps the structure (the point of the detour)')

    // .xls → engine → .xlsx → convertXlsxToSheets → multi-sheet SheetModel
    const xlsImport = await importFixture('src.xls', '台账.xls')
    ok(xlsImport.meta && xlsImport.meta.format === 'sheet', `a .xls imports as a full workbook card (${xlsImport.meta?.format})`)
    const xlsArt = await loadArtifact(xlsImport.meta.id)
    ok(xlsArt.content.format === 'sheet', 'the card content is a SheetModel')
    const sheets = xlsArt.content.sheet.sheets
    ok(sheets.length === 2, `EVERY worksheet survives normalization (got ${sheets.length})`)
    ok(sheets.map((s) => s.name).join(',') === '概览,明细', `worksheet names survive (${sheets.map((s) => s.name).join(',')})`)
    const allValues = sheets.flatMap((s) => s.cells.map((c) => String(c.value.v)))
    ok(allValues.includes('营收') && allValues.includes('128'), 'sheet 1 content is present')
    ok(allValues.includes('第二条工作表'), 'sheet 2 content is present (NOT reduced to sheets[0])')
    ok(
      sheets.some((s) => s.cells.some((c) => c.formula === '=1+2')),
      `formulas survive the .xls → .xlsx round trip (${JSON.stringify(sheets.flatMap((s) => s.cells.filter((c) => c.formula).map((c) => c.formula)))})`,
    )
    ok(existsSync(xlsImport.target), 'the original .xls is KEPT after import')
    ok(
      typeof xlsArt.originalRef === 'string' && existsSync(join(dataRoot, xlsArt.originalRef)),
      `the .xls preserved copy is stored (${xlsArt.originalRef})`,
    )

    // .ppt → engine → .pptx → convertPptxToWorkspace → editable open-slide page (RULING R1-A)
    const pptImport = await importFixture('src.ppt', '演示.ppt')
    ok(pptImport.meta && pptImport.meta.format === 'deck', `a .ppt imports as a workspace DECK card (${pptImport.meta?.format})`)
    const pptArt = await loadArtifact(pptImport.meta.id)
    ok(pptArt.content.format === 'file' && typeof pptArt.content.path === 'string', 'the card content is a file payload')
    ok(
      /(^|\/)slides\/[^/]+\/index\.tsx$/.test(String(pptArt.content.path).replace(/\\/g, '/')),
      `the payload path is the generated slides/<id>/index.tsx page (${pptArt.content.path})`,
    )
    const pptPageAbs = join(dataRoot, pptArt.content.path)
    ok(
      existsSync(pptPageAbs) && pptPageAbs.split(/[\\/]/).includes('slides'),
      `the generated open-slide page is on disk (${pptArt.content.path})`,
    )
    const pptPage = existsSync(pptPageAbs) ? readFileSync(pptPageAbs, 'utf8') : ''
    ok(pptPage.includes('发条演示标题'), 'slide 1 text is in the generated page')
    ok(pptPage.includes('第二页要点'), 'slide 2 text is in the generated page (every slide kept)')
    ok(existsSync(pptImport.target), 'the original .ppt is KEPT after import')
    ok(
      typeof pptArt.originalRef === 'string' && existsSync(join(dataRoot, pptArt.originalRef)),
      `the .ppt preserved copy is stored (${pptArt.originalRef})`,
    )

    ok(legacyTmpDirs().length === 0, `no fatiao-legacy-ooxml-* dir survives a successful run (${legacyTmpDirs().length})`)
  }

  // ── C. fail-closed: the engine root points at a directory that is not staged ───────────────────
  // HOW “no engine” IS FORCED, and why not via `setEngineRootOverride`: that process-global seam is
  // defeated by any caller that passes an explicit `engineRoot` key, because `resolveEngineRoot`
  // merges `{...override, ...opts}` and `{root: undefined}` overwrites it — `convertWithEngine` is
  // exactly such a caller, so the override is inert on this road. The D2 entry points are therefore
  // driven with the explicit bad root the override would have supplied. (Flagged in the report as an
  // officeEngine wart; officeEngine.ts is out of P1-D2's write scope.)
  {
    const absDoc = join(staging, 'src.doc')
    let ran = false
    const res = await withNormalizedOoxml({ abs: absDoc, ext: '.doc', engineRoot: BAD_ROOT }, async () => {
      ran = true
      return null
    })
    ok(res.ok === false && res.code === 'E_OFFICE_BINARY_MISSING', `an unstaged root is E_OFFICE_BINARY_MISSING, not a throw (${res.ok ? 'ok' : res.code})`)
    ok(ran === false, 'the callback never runs when normalization failed (nothing half-parsed)')

    // the road the ipc hydrate/reingest handlers use reports the same code
    const direct = await ingestOffice({ abs: absDoc, ext: '.doc', relPath: '需要引擎.doc', engine: { engineRoot: BAD_ROOT } })
    ok(direct.content.format === 'file', 'ingestOffice degrades to a file card (never throws)')
    ok(direct.failure && direct.failure.code === 'E_OFFICE_BINARY_MISSING', `ingestOffice carries the code for ipc callers (${direct.failure?.code})`)
    ok(direct.failure && direct.failure.message.includes('需要 Office 引擎'), 'and says the file NEEDS the engine, not just “失败”')
    ok(legacyTmpDirs().length === beforeLegacyDirs.length, 'no fatiao-legacy-ooxml-* dir survives an unstaged-engine run')
  }

  // ── D. the SAME contract on the FULL import road, with a real engine rejection ─────────────────
  {
    // A text file named `.doc`: the engine answers `invalid-document` → `E_OFFICE_ENGINE`. This is the
    // engine-failure branch of `importSessionCwdFile` end to end (no root faking involved at all).
    const junk = join(sessionCwd, '其实是文本.doc')
    writeFileSync(junk, '这不是 OLE 容器，只是一段文本\n', 'utf8')
    const { value: meta, lines } = await captureWarn(() => importSessionCwdFile({ absPath: junk, sessionCwd, sessionId }))
    ok(meta !== null && meta.format === 'file', `an engine-rejected legacy file still produces a card (${meta?.format})`)
    ok(existsSync(junk), 'the original is KEPT when normalization fails (误判风险显式兜住)')
    const art = await loadArtifact(meta.id)
    ok(art.content.format === 'file', 'the card content is the file payload — the import never crashed')
    const joined = lines.join('\n')
    ok(joined.includes('E_OFFICE_ENGINE'), `the visible warning carries E_OFFICE_ENGINE (${joined.slice(0, 170)})`)
    ok(joined.includes('需要 Office 引擎'), 'and says the file needs the engine instead of a generic failure')
    ok(legacyTmpDirs().length === beforeLegacyDirs.length, 'no fatiao-legacy-ooxml-* dir survives an engine rejection')
  }

  // ── D2. blast radius: other formats are UNAFFECTED by the engine being out of the picture ──────
  {
    const docx = await importFixture('src.docx', '普通.docx')
    ok(docx.meta && docx.meta.format === 'document', `a .docx import still converts (${docx.meta?.format})`)
    const docxArt = await loadArtifact(docx.meta.id)
    ok(docxArt.content.format === 'document' && docxArt.content.markdown.includes('季度经营报告'), '.docx → markdown unchanged')
    writeFileSync(join(sessionCwd, '笔记.md'), '# 手写笔记\n\n正文\n')
    const mdImport = await importSessionCwdFile({ absPath: join(sessionCwd, '笔记.md'), sessionCwd, sessionId })
    ok(mdImport && mdImport.format === 'document', 'a .md import is unaffected')
  }

  // ── E. .wps → E_OFFICE_UNSUPPORTED, original kept ─────────────────────────────────────────────
  {
    const wpsPath = join(sessionCwd, 'WPS 文件.wps')
    writeFileSync(wpsPath, Buffer.from('d0cf11e0a1b11ae1' + '00'.repeat(64), 'hex'))
    const { value: wpsMeta, lines: wpsLines } = await captureWarn(() => importSessionCwdFile({ absPath: wpsPath, sessionCwd, sessionId }))
    ok(wpsMeta && wpsMeta.format === 'file', `a .wps still gets a card (${wpsMeta?.format})`)
    ok(existsSync(wpsPath), 'the .wps original is kept')
    ok(wpsLines.join('\n').includes('E_OFFICE_UNSUPPORTED'), `the .wps warning carries E_OFFICE_UNSUPPORTED (${wpsLines.join(' ').slice(0, 170)})`)
    ok(wpsLines.join('\n').includes('不支持 .wps'), 'and names .wps as unsupported instead of pretending to support it')
    ok(WPS_NEEDS_ENGINE_MESSAGE.includes('.wps') && WPS_NEEDS_ENGINE_MESSAGE.includes('不支持 .wps'), 'the shared .wps sentence is the one surfaced')
    ok(legacyTmpDirs().length === beforeLegacyDirs.length, 'no fatiao-legacy-ooxml-* dir survives the .wps path')
  }

  console.log(`\nALL PASS (${n} assertions${skipped ? `, ${skipped} skipped` : ''})`)
} finally {
  await disposeConverter().catch(() => {})
  try {
    rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* the runner's fixture sweep is the backstop */
  }
}
