#!/usr/bin/env node
/**
 * officeFidelityPdf.selfcheck.mjs — P1-D1: "别人给的 Office 文件 → 引擎保真 PDF".
 *
 * run: node --import tsx apps/desktop/src/main/artifact/officeFidelityPdf.selfcheck.mjs
 * (plain `node` cannot strip .ts; the runner's first attempt is the documented invocation.) Every
 * artifact module is loaded with the SAME relative specifier the production code uses, so this test
 * drives the very instances (store state, the degradation AsyncLocalStorage) that ship — see the
 * note above the imports for the measured reason that matters.
 *
 * What is covered, and why each part is here rather than in a unit test:
 *   A the bypass gate (default OFF, opt-in by env) — silent behaviour change is the thing to avoid
 *   B the road predicate `planPdfExport`: only a RECORDED imported-Office source takes the engine —
 *     all SIX Office families since 2026-10-01 (`.doc/.xls/.ppt` included)
 *   C the main road still works on the same fixture (baseline for D/E)
 *   D THE REAL THING: a hand-made minimal .docx rendered by the staged wasm engine → real `%PDF-`
 *     bytes on disk at `artifacts/<id>.fidelity.pdf`, and a second call reuses instead of re-rendering
 *   E fail-closed: an unstaged root → `E_OFFICE_BINARY_MISSING`, the bypass does NOT throw, and the
 *     main road (.docx → md/DocModel) STILL SUCCEEDS — the bypass must never drag the import down
 *   F the export-side byte resolver, every branch, through injectable seams (no Electron, no engine)
 *   G the export DISPATCH end-to-end: an imported-Office digest exports the engine's bytes without
 *     ever reaching Chromium (a self-produced digest would have fallen through to printToPDF and
 *     thrown here), plus the `engine` degradation is recorded when the engine road fails
 *   H the negative half of the same predicate: a self-produced md keeps the Chromium road, and a
 *     planted `artifacts/<id>.fidelity.pdf` is NOT consumed for it
 *   I (2026-10-01) the PRESERVED-ORIGINAL road with the bypass OFF: a card carrying only `originalRef`
 *     exports the ENGINE's PDF of that copy (the user flow "import 别人的 docx → export PDF"), and the
 *     copy is preferred over a session source (seam-level ordering proof)
 *   J fail-closed when that copy is gone: `E_OFFICE_BINARY_MISSING`, exactly ONE `engine` degradation,
 *     and the dispatch falls through to Chromium without surfacing an engine error
 *
 * Fixtures: mkdtemp(<tmp>/fatiao-…), removed in a finally. The 146 MB payload is NOT copied — the
 * staged root under apps/desktop/resources/office/linux-x64 is pointed at directly.
 */
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

// Loaded with RELATIVE, extensionless specifiers exactly as the production modules load each other.
// MEASURED (tsx + node ESM): a specifier that differs from the production one — an absolute path, or
// a trailing `.ts` where the importer wrote none — resolves to a SECOND instance of the module. Two
// `AsyncLocalStorage` instances mean the degradation tally written by export.ts is invisible to the
// `collectDegradations` called here, and the test would pass/fail for the wrong reason. Keeping one
// instance per module is therefore a correctness requirement of this harness, not a style choice.
const {
  OFFICE_SOURCE_EXTS,
  fidelityPdfBytesForExport,
  fidelityPdfEnabled,
  fidelityPdfRefFor,
  ingestOffice,
  originalRefFor,
  planPdfExport,
  renderFidelityPdf,
} = await import('./officeIngest')
const { exportArtifactFile, exportImportedOfficePdf, resolveExportFormat } = await import('./export')
const { collectDegradations } = await import('./exportFormats')
const { disposeConverter } = await import('./officeEngine')
const { setArtifactDataRoot } = await import('./store')
const { ensureSessionDir, setSessionsDataRoot } = await import('../session/store')

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../../../..')
const STAGED_ROOT = join(REPO, 'apps/desktop/resources/office/linux-x64')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-fidelity-'))
const dataRoot = join(tmp, 'data')
const BAD_ROOT = join(tmp, 'not-staged', 'linux-x64')
const FIXTURE = join(tmp, '别人给的报告.docx')

/** Minimal but REAL OOXML package — LibreOffice (and parseDoc) both accept it. */
async function writeMinimalDocx(abs, text) {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  )
  zip
    .folder('_rels')
    .file(
      '.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    )
  zip
    .folder('word')
    .file(
      'document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    )
  writeFileSync(abs, await zip.generateAsync({ type: 'nodebuffer' }))
}

function docOf(partial) {
  return {
    id: partial.id,
    sessionId: 'sess-fidelity',
    format: partial.format ?? 'document',
    title: partial.title ?? '报告',
    status: 'draft',
    createdAt: 1,
    updatedAt: 1,
    content: partial.content,
    ...(partial.sourcePath !== undefined ? { sourcePath: partial.sourcePath } : {}),
    ...(partial.fidelityPdfRef !== undefined ? { fidelityPdfRef: partial.fidelityPdfRef } : {}),
    ...(partial.originalRef !== undefined ? { originalRef: partial.originalRef } : {}),
  }
}

try {
  mkdirSync(dataRoot, { recursive: true })
  // #214: id-named bytes live in the owner session's `.artifacts/`, so a real session row must exist
  // or every ref falls back to the deterministic unknown-id bucket (still dataRoot-relative).
  const SESSION_ID = 'sess-fidelity'
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)
  ensureSessionDir(SESSION_ID)

  // ── A. the bypass gate ────────────────────────────────────────────────────────────────────────
  ok(fidelityPdfEnabled({}) === false, 'the fidelity bypass is OFF by default (no silent import cost)')
  ok(fidelityPdfEnabled({ FATIAO_OFFICE_FIDELITY_PDF: '0' }) === false, 'any value other than 1 is off')
  ok(fidelityPdfEnabled({ FATIAO_OFFICE_FIDELITY_PDF: '1' }) === true, 'FATIAO_OFFICE_FIDELITY_PDF=1 turns it on')
  ok(
    fidelityPdfRefFor('art_1', SESSION_ID) === `sessions/${ensureSessionDir(SESSION_ID).relativeDir}/.artifacts/art_1.fidelity.pdf`,
    `the ref follows the session .artifacts/ convention (${fidelityPdfRefFor('art_1', SESSION_ID)})`,
  )

  // ── B. which digest may take the engine road (pure, from the card's own record) ───────────────
  ok(OFFICE_SOURCE_EXTS.join(',') === '.docx,.xlsx,.pptx,.doc,.xls,.ppt', `the office-source set is all six Office families (${OFFICE_SOURCE_EXTS.join(',')})`)
  const docxRoad = planPdfExport({ sourcePath: '别人给的报告.docx' })
  ok(docxRoad.road === 'engine' && docxRoad.sourceExt === '.docx', "an imported .docx takes the engine road")
  ok(planPdfExport({ sourcePath: 'slides.PPTX' }).road === 'engine', 'the recorded extension is matched case-insensitively')
  ok(planPdfExport({ sourcePath: 'sub/dir/账本.xlsx' }).road === 'engine', 'a recorded source in a subdirectory is still an office source')
  // (d) the legacy families are on the engine road too (2026-10-01 decision: .doc/.xls/.ppt ARE "别人给的")
  ok(planPdfExport({ sourcePath: '别人给的旧稿.doc' }).road === 'engine', 'a .doc digest takes the engine road')
  ok(planPdfExport({ sourcePath: '别人给的旧账.xls' }).road === 'engine', 'a .xls digest takes the engine road')
  ok(planPdfExport({ sourcePath: '别人给的旧演示.ppt' }).road === 'engine', 'a .ppt digest takes the engine road')
  ok(planPdfExport({ sourcePath: 'notes.md' }).road === 'chromium', 'an imported .md stays on printToPDF (md IS the SoR)')
  ok(planPdfExport({ sourcePath: 'deck.html' }).road === 'chromium', 'an html digest stays on printToPDF')
  ok(planPdfExport({}).road === 'chromium', 'an agent-authored card (no sourcePath) is self-produced by construction')
  ok(planPdfExport({ sourcePath: '' }).road === 'chromium', 'an empty sourcePath is not an office source')

  // ── C. the same fixture on the main road (baseline) ───────────────────────────────────────────
  await writeMinimalDocx(FIXTURE, 'Hello Fatiao engine')
  const main = await ingestOffice({ abs: FIXTURE, ext: '.docx', relPath: '别人给的报告.docx' })
  ok(main.format === 'doc' && main.content.format === 'doc' && main.content.doc.blocks.length > 0, `the main road (.docx → DocModel) works on the fixture (${main.format})`)

  // ── D. THE BYPASS: a real engine render of the ORIGINAL ───────────────────────────────────────
  ok(existsSync(join(STAGED_ROOT, 'node_modules', '@deepseek-ai', 'libreoffice-kit-wasm')), 'the wasm payload is staged under apps/desktop/resources/office/linux-x64')
  const t0 = Date.now()
  const made = await renderFidelityPdf({
    abs: FIXTURE,
    ext: '.docx',
    artifactId: 'art_fidelity_1',
    sessionId: SESSION_ID,
    dataRoot,
    engineRoot: STAGED_ROOT,
    timeoutMs: 180_000,
  })
  ok(made.ok === true, `the import bypass rendered the original with the engine in ${Date.now() - t0} ms (${made.ok ? '' : `${made.code} ${made.message}`})`)
  const fidelityAbs = join(dataRoot, fidelityPdfRefFor('art_fidelity_1', SESSION_ID))
  const bytes = readFileSync(fidelityAbs)
  ok(bytes.length > 0, `the bypass produced a non-empty file (${bytes.length} bytes)`)
  ok(bytes.subarray(0, 5).toString('latin1') === '%PDF-', `the bypass product is a real PDF (magic ${bytes.subarray(0, 5).toString('latin1')})`)
  ok(made.bytes === bytes.length && made.reused === false, 'the outcome reports the bytes it wrote')

  const again = await renderFidelityPdf({ abs: FIXTURE, ext: '.docx', artifactId: 'art_fidelity_1', sessionId: SESSION_ID, dataRoot, engineRoot: STAGED_ROOT })
  ok(again.ok === true && again.reused === true && again.bytes === bytes.length, 'a re-import reuses the render instead of calling the engine again (the engine refuses an existing output path)')

  // ── E. fail-closed: unstaged engine, main road untouched ──────────────────────────────────────
  const unavailable = await renderFidelityPdf({
    abs: FIXTURE,
    ext: '.docx',
    artifactId: 'art_fidelity_2',
    sessionId: SESSION_ID,
    dataRoot,
    engineRoot: BAD_ROOT,
  })
  ok(unavailable.ok === false && unavailable.code === 'E_OFFICE_BINARY_MISSING', `an unstaged engine is E_OFFICE_BINARY_MISSING, not a throw (${unavailable.ok ? 'ok' : unavailable.code})`)
  ok(!existsSync(join(dataRoot, fidelityPdfRefFor('art_fidelity_2', SESSION_ID))), 'a failed bypass writes no file')
  const mainAfterFailure = await ingestOffice({ abs: FIXTURE, ext: '.docx', relPath: '别人给的报告.docx' })
  ok(
    mainAfterFailure.format === 'doc' && mainAfterFailure.content.format === 'doc' && mainAfterFailure.content.doc.blocks.length > 0,
    'the main road still succeeds after the bypass failed (旁路失败绝不拖垮导入)',
  )

  // the export-side entry point labels that failure instead of throwing
  const missingDoc = docOf({ id: 'art_fidelity_never', sourcePath: '别人给的报告.docx', content: { format: 'document', markdown: '# x' } })
  const accounted = await collectDegradations(() => exportImportedOfficePdf(missingDoc))
  ok(accounted.result.ok === false && accounted.result.code === 'E_OFFICE_BINARY_MISSING', `the export-side engine road returns the E_OFFICE_* code (${accounted.result.ok ? 'ok' : accounted.result.code})`)
  const engineDegs = accounted.degradations.filter((d) => d.kind === 'engine' && d.count > 0)
  ok(engineDegs.length === 1 && accounted.degradations.length === 1, `a failed engine road records exactly one 'engine' degradation (${JSON.stringify(accounted.degradations)})`)

  // ── F. the byte resolver: every branch, via injectable seams ──────────────────────────────────
  const fakePdf = Buffer.from('%PDF-1.4\nfake engine product\n%%EOF\n', 'latin1')
  const calls = []
  const seams = {
    sourceAbsOf: (d) => (d.sourcePath === '别人给的报告.docx' ? FIXTURE : null),
    render: async (req) => {
      calls.push(req)
      // the engine refuses an existing output path — assert the helper handed us a fresh one
      ok(!existsSync(req.outPath), `the resolver hands the engine a path that does not exist yet (${req.outPath.replace(tmp, '<tmp>')})`)
      writeFileSync(req.outPath, fakePdf)
      return { ok: true, backend: 'wasm', missingFonts: [], outputPath: req.outPath }
    },
  }
  const live = await fidelityPdfBytesForExport({ id: 'art_live', sessionId: 'sess-fidelity', sourcePath: '别人给的报告.docx' }, { seams })
  ok(live.ok === true && live.from === 'engine' && live.buffer.equals(fakePdf), 'no stored preview → the ORIGINAL is rendered live and its bytes are returned')
  ok(calls.length === 1 && calls[0].abs === FIXTURE && calls[0].ext === '.docx', 'the live render is handed the recorded source file and its real extension')

  const storedSeams = { ...seams, readStored: () => Buffer.from('%PDF-1.4\nstored\n', 'latin1') }
  const stored = await fidelityPdfBytesForExport({ id: 'art_live', sessionId: 'sess-fidelity', sourcePath: '别人给的报告.docx' }, { seams: storedSeams })
  ok(stored.ok === true && stored.from === 'stored' && stored.buffer.toString('latin1').includes('stored'), 'a stored fidelity preview is preferred (and costs no engine run)')

  const noSource = await fidelityPdfBytesForExport({ id: 'art_live', sessionId: 'sess-fidelity', sourcePath: 'gone.docx' }, { seams })
  ok(noSource.ok === false && noSource.code === 'E_OFFICE_BINARY_MISSING', `a deleted original with no stored preview is E_OFFICE_BINARY_MISSING (${noSource.ok ? 'ok' : noSource.code})`)

  const failingSeams = {
    sourceAbsOf: () => FIXTURE,
    render: async () => ({ ok: false, code: 'E_OFFICE_UNSUPPORTED', message: 'engine says no' }),
  }
  const refused = await fidelityPdfBytesForExport({ id: 'art_live', sessionId: 'sess-fidelity', sourcePath: '别人给的报告.docx' }, { seams: failingSeams })
  ok(refused.ok === false && refused.code === 'E_OFFICE_UNSUPPORTED', `an engine refusal is passed through unchanged (${refused.ok ? 'ok' : refused.code})`)

  // ── G. the export DISPATCH, end to end, without Chromium ─────────────────────────────────────
  setArtifactDataRoot(dataRoot)
  const engineDoc = docOf({
    id: 'art_fidelity_1',
    sourcePath: '别人给的报告.docx',
    fidelityPdfRef: fidelityPdfRefFor('art_fidelity_1', SESSION_ID),
    content: { format: 'document', markdown: '# 报告\n\n（我们的 md SoR）' },
  })
  const fmt = resolveExportFormat(engineDoc, true, 'pdf')
  ok(fmt.ext === 'pdf' && fmt.binary === true, `resolveExportFormat now answers pdf for a document digest (${fmt.ext})`)
  const exported = await exportArtifactFile(engineDoc, { ext: 'pdf' })
  ok(exported.ext === 'pdf' && exported.buffer.subarray(0, 5).toString('latin1') === '%PDF-', 'the imported digest exports a PDF')
  ok(exported.buffer.equals(bytes), "the exported bytes ARE the bypass render — the engine road ran (printToPDF would have thrown without a BrowserWindow)")
  ok(exported.degradations.length === 0, `a clean engine export carries no degradation (${JSON.stringify(exported.degradations)})`)

  // ── H. the other half of the predicate: self-produced stays on Chromium ───────────────────────
  const selfDoc = docOf({ id: 'art_self', content: { format: 'document', markdown: '# 自产' } })
  ok(planPdfExport(selfDoc).road === 'chromium', 'a self-produced md digest is NOT eligible for the engine road')
  // Plant a file where the engine product WOULD live: a self-produced digest must ignore it.
  const selfRef = fidelityPdfRefFor('art_self', SESSION_ID)
  mkdirSync(join(dataRoot, dirname(selfRef)), { recursive: true })
  writeFileSync(join(dataRoot, selfRef), fakePdf)
  const attempts = await Promise.race([
    exportArtifactFile(selfDoc, { ext: 'pdf' })
      .then((r) => (r.buffer.equals(fakePdf) ? 'engine' : 'other'))
      .catch(() => 'error'),
    new Promise((r) => setTimeout(() => r('timeout'), 8000)),
  ])
  ok(attempts !== 'engine', `a self-produced digest never ships the engine route (outcome=${attempts}; printToPDF needs a BrowserWindow and is not exercised headless)`)

  // ── I. (c) the PRESERVED-ORIGINAL road with the bypass OFF — the user flow this round exists for ─
  // "Import somebody's .docx, then export PDF" must take the ENGINE even though the fidelity bypass
  // (FATIAO_OFFICE_FIDELITY_PDF) is off, so the bytes have to come from the copy the importer stores
  // under artifacts/. printToPDF is the reverse probe again: headless it THROWS, so a real `%PDF-` here
  // can only be the engine rendering that copy.
  {
    const artId = 'art_preserved_1'
    const ref = originalRefFor(artId, '.docx', SESSION_ID)
    ok(
      ref === `sessions/${ensureSessionDir(SESSION_ID).relativeDir}/.artifacts/${artId}.orig.docx`,
      `originalRefFor names the copy consistently (${ref})`,
    )
    mkdirSync(join(dataRoot, dirname(ref)), { recursive: true })
    copyFileSync(FIXTURE, join(dataRoot, ref))
    const preservedDoc = docOf({
      id: artId,
      sourcePath: '别人给的报告.docx',
      originalRef: ref,
      content: { format: 'document', markdown: '# 报告\n\n（我们的 md SoR）' },
    })
    const exported = await exportArtifactFile(preservedDoc, { ext: 'pdf' })
    ok(
      exported.ext === 'pdf' && exported.buffer.subarray(0, 5).toString('latin1') === '%PDF-' && exported.buffer.length > 0,
      `the preserved-original road exports a real engine PDF (${exported.buffer.length} bytes)`,
    )
    ok(exported.degradations.length === 0, `the preserved-original export is clean (${JSON.stringify(exported.degradations)})`)
  }

  // ordering, via injectable seams: the PRESERVED COPY is consulted and the session source is not
  {
    const seen = []
    const ordered = await fidelityPdfBytesForExport(
      { id: 'art_order', sessionId: 'sess-fidelity', sourcePath: 'session.docx', originalRef: 'artifacts/copy.docx' },
      {
        seams: {
          readStored: () => null,
          originalAbsOf: () => FIXTURE,
          sourceAbsOf: () => {
            seen.push('session')
            return null
          },
          render: async (req) => {
            seen.push(req.abs)
            writeFileSync(req.outPath, fakePdf)
            return { ok: true, backend: 'wasm', missingFonts: [], outputPath: req.outPath }
          },
        },
      },
    )
    ok(
      ordered.ok === true && ordered.from === 'engine' && seen.length === 1 && seen[0] === FIXTURE,
      'the preserved copy is used and the session source is never consulted',
    )
  }

  // ── J. (e) preserved copy GONE: fail-closed, exactly one engine degradation, Chromium fall-through ─
  {
    const goneDoc = docOf({
      id: 'art_preserved_gone',
      sourcePath: '会话里也没有.docx',
      originalRef: originalRefFor('art_preserved_gone', '.docx', SESSION_ID), // deliberately never written
      content: { format: 'document', markdown: '# x' },
    })
    const accountedGone = await collectDegradations(() => exportImportedOfficePdf(goneDoc))
    ok(
      accountedGone.result.ok === false && accountedGone.result.code === 'E_OFFICE_BINARY_MISSING',
      `a missing preserved copy is E_OFFICE_BINARY_MISSING (${accountedGone.result.ok ? 'ok' : accountedGone.result.code})`,
    )
    const goneDegs = accountedGone.degradations.filter((d) => d.kind === 'engine' && d.count > 0)
    ok(
      goneDegs.length === 1 && accountedGone.degradations.length === 1,
      `exactly one 'engine' degradation is recorded (${JSON.stringify(accountedGone.degradations)})`,
    )
    // The DISPATCH must not surface an engine error: it labels the miss and falls through to the
    // Chromium road (which, headless, throws for its OWN unrelated reason — no BrowserWindow). An
    // E_OFFICE message escaping here would be a real bug.
    const fall = await exportArtifactFile(goneDoc, { ext: 'pdf' }).then(
      (r) => ({ ok: true, msg: `pdf ${r.buffer.length}B` }),
      (e) => ({ ok: false, msg: e instanceof Error ? e.message : String(e) }),
    )
    ok(!(fall.ok === false && /E_OFFICE/.test(fall.msg)), `the export falls through to Chromium instead of failing on the engine (${fall.msg})`)
  }

  console.log(`\nALL PASS (${n} assertions)`)
} finally {
  // The engine owns a child/worker: dispose it so the process can exit on its own.
  await disposeConverter().catch(() => {})
  try {
    rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* the runner's fixture sweep is the backstop */
  }
}
