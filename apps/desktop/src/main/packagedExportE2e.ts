/**
 * P0-B5 · packaged (out-of-repo) export smoke — the Electron half.
 *
 * WHAT IT PROVES
 * A REAL packaged build still runs the three export roads end to end and leaves real bytes on
 * disk (not a self-consistent in-repo fixture):
 *   1. md  → pdf          the printToPDF road. `ensurePdfGenerated` builds a REAL hidden
 *                         BrowserWindow (src/main/artifact/pdf/generate.ts → getPdfWindow) and
 *                         prints it. Every in-repo selfcheck so far labelled this path
 *                         "requires a BrowserWindow, not covered headless" — this entry is the one
 *                         place that actually exercises it.
 *   2. csv → xlsx         the pure-JS writer (xlsxOoxml.sheetToXlsx), no renderer involved.
 *   3. deck(html) → pptx  the pure-JS writer (exportFormats.htmlToPptxBuffer), no renderer involved.
 *   4. docx → pdf         the HOST API road: officeEngine.convertWithEngine() → the staged
 *                         LibreOffice engine (P1-C4). This is the in-process path the import /
 *                         export / fidelity-PDF features use, and it must resolve its engine from
 *                         the packaged `resources/office/<platform>/` tree with no monorepo in
 *                         reach. Asserted here because only a real packaged Electron has
 *                         `app.isPackaged=true` + `process.resourcesPath` set, which is what the
 *                         engine-root discovery reads.
 *
 * HOW IT IS LAUNCHED — and why an env hook is needed at all
 *   FATIAO_E2E_ENTRY=packagedExportE2e <packaged-dir>/fatiao-desktop
 * A packaged Electron IGNORES an app-path argv argument: `fatiao-desktop <path>/entry.js` boots the
 * real product (Steam init, main window) instead of the requested entry — measured on the linux
 * `--linux dir` build. The dev runner (scripts/run-e2e-all.mjs) can keep passing the entry path
 * directly because it launches the DEV electron, which honours it. So the packaged smoke needs the
 * env hook in src/main/index.ts; see the comment there for the fail-closed allowlist.
 * This file is also an ordinary electron-vite main input, so the dev-tree invocation
 *   electron out/main/packagedExportE2e.js
 * keeps working unchanged.
 *
 * EXIT CONTRACT
 * 0 = all three exports produced valid bytes; 1 = anything else. There is deliberately NO SKIP
 * branch: this entry being unable to run is a FAILURE of the packaged smoke, never a silent pass.
 * A green run that verified nothing is the exact failure mode P0-B5 exists to prevent.
 *
 * ENV
 *   FATIAO_DATA_ROOT        data isolation (the smoke launcher points it at a mkdtemp dir)
 *   FATIAO_E2E_OUT_DIR      where the produced files + report are written (default <dataRoot>/e2e-exports)
 *   FATIAO_E2E_EXPORT_TIMEOUT_MS  per-export bound (default 120000) — a stalled printToPDF must
 *                                 fail this entry, not hang the smoke.
 */
import { app } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ArtifactDocumentType } from './artifact/schema'
import { exportArtifactFile, inspectPptxBuffer, withExportTimeout } from './artifact/export'
import { convertWithEngine, resolveEngineRoot, stagedKitEntry } from './artifact/officeEngine'
import { setArtifactDataRoot } from './artifact/store'
import type { SheetModel } from './artifact/officeModel'

type Result = { name: string; pass: boolean; detail: string; bytes: number }

const results: Result[] = []

function record(name: string, pass: boolean, detail: string, bytes = 0): void {
  results.push({ name, pass, detail, bytes })
  const shown = detail.length > 400 ? detail.slice(0, 400) + '…' : detail
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | bytes=${bytes} | ${shown}`)
}

/** ZIP local-file header — both xlsx and pptx are OOXML (zip) packages. */
function hasPkMagic(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}

async function zipEntryNames(buf: Buffer): Promise<string[]> {
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buf)
  return Object.keys(zip.files).filter((n) => !zip.files[n].dir)
}

const OUT_NAMES = { mdPdf: 'notes.pdf', csvXlsx: 'data.xlsx', deckPptx: 'deck.pptx' } as const

/**
 * Assert one produced artifact. Returns the detail string on success; throws on the first
 * violation so the caller reports a single, actionable reason.
 */
async function assertArtifact(kind: keyof typeof OUT_NAMES, file: string, buf: Buffer): Promise<string> {
  if (!existsSync(file)) throw new Error(`file was not written: ${file}`)
  const size = statSync(file).size
  if (size <= 0) throw new Error(`file is empty: ${file}`)
  if (size !== buf.length) throw new Error(`file size ${size} != buffer length ${buf.length}`)

  if (kind === 'mdPdf') {
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error(`pdf magic missing (got ${JSON.stringify(buf.subarray(0, 8).toString('latin1'))})`)
    }
    const tail = buf.subarray(Math.max(0, buf.length - 1024)).toString('latin1')
    if (!tail.includes('%%EOF')) throw new Error('pdf trailer %%EOF missing (truncated file?)')
    // A printToPDF output of a non-empty markdown doc must carry at least one page object.
    const pageObjs = (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length
    if (pageObjs < 1) throw new Error('pdf has no /Type /Page object')
    return `pdf header+trailer ok, pageObjects=${pageObjs}`
  }

  if (!hasPkMagic(buf)) {
    throw new Error(`zip magic missing (got ${JSON.stringify(buf.subarray(0, 8).toString('hex'))})`)
  }
  const names = await zipEntryNames(buf)
  if (!names.includes('[Content_Types].xml')) throw new Error('[Content_Types].xml missing from package')

  if (kind === 'csvXlsx') {
    if (!names.includes('xl/workbook.xml')) throw new Error('xl/workbook.xml missing (not an xlsx)')
    const sheets = names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    if (sheets.length < 1) throw new Error('no xl/worksheets/sheetN.xml in package')
    return `zip ok, sheets=${sheets.length}, entries=${names.length}`
  }

  // deckPptx
  if (!names.includes('ppt/presentation.xml')) throw new Error('ppt/presentation.xml missing (not a pptx)')
  const slides = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
  if (slides.length < 1) throw new Error('no ppt/slides/slideN.xml in package')
  // Reuse the product's own pptx census (jszip) as an independent second reading of the bytes.
  const inspection = await inspectPptxBuffer(buf)
  if (inspection.pages < 1) throw new Error(`pptx census saw 0 slides (entries=${names.length})`)
  if (inspection.textObjects === 0) throw new Error('pptx has no text objects (rasterised to pictures?)')
  return `zip ok, slides=${slides.length}, textObjects=${inspection.textObjects}, imageOnly=${inspection.imageOnly}`
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// Every fixture is self-contained (no repo-local fixture file, no network): the packaged smoke must
// not depend on files under the repo it is supposed to stay independent of.

function mdDocument(): ArtifactDocumentType {
  return {
    id: 'e2e-md-pdf',
    sessionId: 'e2e-packaged-smoke',
    format: 'document',
    title: 'packaged-smoke-notes',
    status: 'final',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    content: {
      format: 'document',
      markdown:
        '# 打包导出冒烟标题\n\n' +
        'P0-B5: 在真 Electron 里跑 printToPDF 这条路，产物必须是真文件。\n\n' +
        '**粗体文本** 与普通段落混排。\n\n' +
        '- 第一项\n- 第二项\n',
    },
  } as unknown as ArtifactDocumentType
}

function sheetDocument(): ArtifactDocumentType {
  const sheet: SheetModel = {
    version: 1,
    sheets: [
      {
        name: 'Smoke',
        cells: [
          { ref: 'A1', row: 0, col: 0, value: { t: 's', v: '标题 Title' } },
          { ref: 'B1', row: 0, col: 1, value: { t: 's', v: '' } },
          { ref: 'C1', row: 0, col: 2, value: { t: 's', v: '' } },
          { ref: 'A2', row: 1, col: 0, value: { t: 's', v: 'widget' } },
          { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 2 } },
          { ref: 'C2', row: 1, col: 2, value: { t: 'n', v: 3.5 } },
        ],
        maxRow: 1,
        maxCol: 2,
        merges: [{ r1: 0, c1: 0, r2: 0, c2: 2 }],
      },
    ],
  }
  return {
    id: 'e2e-csv-xlsx',
    sessionId: 'e2e-packaged-smoke',
    format: 'sheet',
    title: 'packaged-smoke-sheet',
    status: 'final',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    content: { format: 'sheet', sheet },
  } as unknown as ArtifactDocumentType
}

function deckHtmlDocument(): ArtifactDocumentType {
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><style>' +
    'body{margin:0;font-family:sans-serif}' +
    '.slide{width:1280px;height:720px;padding:48px;box-sizing:border-box;page-break-after:always}' +
    '</style></head><body>' +
    '<section class="slide"><h1>冒烟标题一 CJK</h1><p>bullet one</p><p>bullet two</p></section>' +
    '<section class="slide" style="background:#112233;color:#fff"><h1>冒烟标题二 CJK</h1></section>' +
    '</body></html>'
  return {
    id: 'e2e-deck-pptx',
    sessionId: 'e2e-packaged-smoke',
    format: 'html',
    title: 'packaged-smoke-deck',
    status: 'final',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    content: { format: 'html', html },
  } as unknown as ArtifactDocumentType
}

// ── Runner ──────────────────────────────────────────────────────────────────

/**
 * Minimal but valid .docx (the same shape the CLI layer synthesizes): a zip with
 * [Content_Types].xml, _rels/.rels and word/document.xml. Built here rather than read from the
 * repo so the packaged smoke keeps proving "no repo files needed".
 */
async function docxFixture(): Promise<Buffer> {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
  )
  zip.folder('_rels')!.file(
    '.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  )
  zip.folder('word')!.file(
    'document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:t>Fatiao packaged host-API smoke 宿主引擎冒烟</w:t></w:r></w:p>' +
      '<w:sectPr/></w:body></w:document>',
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

/**
 * Road 4 — the HOST API. `convertWithEngine` is the in-process path the product uses; it must find
 * the staged engine from `process.resourcesPath` alone. The assertion also pins that the host
 * loaded the STAGED kit tree (`stagedKitEntry`), not a copy bundled into app.asar: that is the
 * exact difference between "works in the repo" and "works in an install".
 */
async function runEngineJob(outDir: string, timeoutMs: number): Promise<void> {
  const name = 'docx→pdf (host convertWithEngine)'
  const inPath = join(outDir, 'engine-in.docx')
  const outPath = join(outDir, 'engine.pdf')
  try {
    try {
      // convertWithEngine refuses to overwrite an existing output path.
      rmSync(outPath, { force: true })
    } catch {
      /* nothing to remove */
    }
    writeFileSync(inPath, await docxFixture())

    const resolved = resolveEngineRoot()
    const kit = stagedKitEntry(resolved.root)
    if (!resolved.root) throw new Error('the packaged app found no staged engine root')
    if (!kit) throw new Error(`no staged kit under ${resolved.root}/node_modules/@deepseek-ai/libreoffice-kit`)

    const started = Date.now()
    const res = await withExportTimeout(convertWithEngine({ inputPath: inPath, outputPath: outPath }), timeoutMs)
    if (!res.ok) throw new Error(`convertWithEngine failed: ${res.code} ${res.message}`)
    const buf = readFileSync(outPath)
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('output has no %PDF- header')
    if (!buf.subarray(Math.max(0, buf.length - 1024)).toString('latin1').includes('%%EOF')) {
      throw new Error('output has no %%EOF trailer (truncated?)')
    }
    record(name, true, `backend=${res.backend} missingFonts=${JSON.stringify(res.missingFonts)} stagedKit=${kit.replace(outDir, '<out>')} in ${Date.now() - started} ms`, buf.length)
  } catch (e) {
    record(name, false, `${name} failed: ${e instanceof Error ? e.message : String(e)}`, 0)
  }
}

interface Job {
  name: keyof typeof OUT_NAMES
  doc: ArtifactDocumentType
  opts: { ext: string; binary?: boolean }
  label: string
}

async function runJob(job: Job, outDir: string, timeoutMs: number): Promise<void> {
  const file = join(outDir, OUT_NAMES[job.name])
  try {
    const res = await withExportTimeout(exportArtifactFile(job.doc, job.opts), timeoutMs)
    writeFileSync(file, res.buffer)
    const detail = await assertArtifact(job.name, file, res.buffer)
    // P0-B4: degradations are labels, never failures — but the smoke prints them so a silently
    // degraded export (fonts/media dropped) is visible in the smoke log instead of hidden.
    const deg = res.degradations.length ? ` degradations=${JSON.stringify(res.degradations)}` : ' degradations=[]'
    record(job.label, true, `${res.ext} ← ${detail}${deg}`, res.buffer.length)
  } catch (e) {
    record(job.label, false, `${job.name} export/assert failed: ${e instanceof Error ? e.message : String(e)}`, 0)
  }
}

async function main(): Promise<number> {
  // FATIAO_DATA_ROOT is set by the smoke launcher so nothing touches the user's real data root;
  // the mkdtemp fallback keeps this entry runnable by hand without exporting anything.
  const dataRoot =
    (process.env['FATIAO_DATA_ROOT'] ?? '').trim() || mkdtempSync(join(tmpdir(), 'fatiao-packaged-export-e2e-'))
  setArtifactDataRoot(dataRoot)
  const outDir = (process.env['FATIAO_E2E_OUT_DIR'] ?? '').trim() || join(dataRoot, 'e2e-exports')
  mkdirSync(outDir, { recursive: true })

  const envTimeout = Number(process.env['FATIAO_E2E_EXPORT_TIMEOUT_MS'])
  const timeoutMs = Number.isInteger(envTimeout) && envTimeout > 0 ? envTimeout : 120_000

  console.log(`[packagedExportE2e] dataRoot=${dataRoot}`)
  console.log(`[packagedExportE2e] outDir=${outDir}`)
  console.log(`[packagedExportE2e] app.isPackaged=${app.isPackaged} electron=${process.versions.electron}`)

  const jobs: Job[] = [
    { name: 'mdPdf', doc: mdDocument(), opts: { ext: 'pdf', binary: true }, label: 'md→pdf (printToPDF)' },
    { name: 'csvXlsx', doc: sheetDocument(), opts: { ext: 'xlsx', binary: true }, label: 'sheet→xlsx (pure JS)' },
    { name: 'deckPptx', doc: deckHtmlDocument(), opts: { ext: 'pptx', binary: true }, label: 'deck(html)→pptx (pure JS)' },
  ]

  for (const job of jobs) {
    await runJob(job, outDir, timeoutMs)
  }

  // Road 4: the host API against the staged engine (P1-C4).
  await runEngineJob(outDir, timeoutMs)

  const failed = results.filter((r) => !r.pass)
  const report = {
    ok: failed.length === 0,
    isPackaged: app.isPackaged,
    dataRoot,
    outDir,
    total: results.length,
    pass: results.length - failed.length,
    fail: failed.length,
    results,
  }
  try {
    writeFileSync(join(outDir, 'e2e-report.json'), JSON.stringify(report, null, 2), 'utf8')
  } catch {
    /* the report is a convenience; the PASS/FAIL lines are the contract */
  }

  console.log(`\n=== SUMMARY pass=${report.pass} fail=${report.fail} total=${report.total}`)
  if (failed.length) {
    console.log('FAILED:')
    for (const f of failed) console.log(` - ${f.name}: ${f.detail.slice(0, 300)}`)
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
    console.error('packagedExportE2e crashed', e)
    code = 1
  } finally {
    // app.exit overrides the close-to-tray keep-alive behaviour of the product shell.
    app.exit(code)
  }
})

app.on('window-all-closed', () => {
  /* keep alive; app.exit(code) in finally */
})
