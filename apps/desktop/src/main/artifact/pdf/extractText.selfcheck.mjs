#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/pdf/extractText.selfcheck.mjs
//
// QA-149 lane B: importing a `.pdf` used to copy the bytes and hand the card `markdown: ''`, so the
// agent could not read the file. `extractText` must pull the text layer with the already-installed
// pdfjs-dist and stay FAIL-OPEN: a scan (no text layer), a non-PDF, a truncated file, an over-cap
// file, an abort or a timeout all mean "empty text", never "failed import".
//
// The fixtures are built here from a page's own content stream, so there is no committed binary and
// no download.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const mod = await jiti.import('./extractText.ts')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

/**
 * Minimal but structurally valid single-page PDF: real object table + real xref offsets, so pdfjs
 * parses it the normal way instead of exercising its damaged-file recovery.
 */
function buildPdf(contentStream) {
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\nstream\n${contentStream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  bodies.forEach((body, i) => {
    offsets[i] = Buffer.byteLength(out, 'latin1')
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefAt = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

const TEXT_STREAM = 'BT\n/F1 24 Tf\n20 120 Td\n(Hello PDF text layer) Tj\nET'
const NO_TEXT_STREAM = '0 0 300 200 re\n0 0 0 rg\nf'
const FIXTURE_TEXT = 'Hello PDF text layer'

const dir = mkdtempSync(join(tmpdir(), 'fatiao-pdftext-'))
try {
  const textPdf = join(dir, 'text.pdf')
  writeFileSync(textPdf, buildPdf(TEXT_STREAM))
  const scanPdf = join(dir, 'scan.pdf')
  writeFileSync(scanPdf, buildPdf(NO_TEXT_STREAM))
  const notPdf = join(dir, 'not-a.pdf')
  writeFileSync(notPdf, 'this is definitely not a pdf\n')
  const truncated = join(dir, 'truncated.pdf')
  writeFileSync(truncated, buildPdf(TEXT_STREAM).subarray(0, 220))
  const huge = join(dir, 'huge.pdf')
  writeFileSync(huge, '')
  truncateSync(huge, mod.PDF_TEXT_MAX_FILE_BYTES + 1)

  // ── the real thing: a text layer comes out, with the real page count ──
  const started = Date.now()
  const got = await mod.extractText(textPdf)
  const elapsedMs = Date.now() - started
  console.log(`TIMING extractText(1-page fixture) = ${elapsedMs} ms`)
  ok(got.text.length > 0, 'text layer: a real 1-page PDF yields non-empty text')
  ok(got.text.includes(FIXTURE_TEXT), `text layer: the text contains ${JSON.stringify(FIXTURE_TEXT)} (got ${JSON.stringify(got.text)})`)
  ok(got.pageCount === 1, `text layer: pageCount reports the real page count (got ${got.pageCount})`)

  // ── a scan has no text layer: empty text, NO throw, page count still real ──
  const scan = await mod.extractText(scanPdf)
  ok(scan.text === '', `scan-like PDF: text-less page yields empty text (got ${JSON.stringify(scan.text)})`)
  ok(scan.pageCount === 1, `scan-like PDF: pageCount still reported (got ${scan.pageCount})`)

  // ── fail-open: broken inputs never throw, so the import can never turn into a failure ──
  const garbage = await mod.extractText(notPdf)
  ok(garbage.text === '' && garbage.pageCount === 0, 'fail-open: non-PDF bytes yield empty text, no throw')
  const cut = await mod.extractText(truncated)
  ok(cut.text === '' && cut.pageCount === 0, 'fail-open: truncated PDF yields empty text, no throw')
  const missing = await mod.extractText(join(dir, 'does-not-exist.pdf'))
  ok(missing.text === '' && missing.pageCount === 0, 'fail-open: missing file yields empty text, no throw')
  const overCap = await mod.extractText(huge)
  ok(overCap.text === '' && overCap.pageCount === 0,
    `skip: a file above PDF_TEXT_MAX_FILE_BYTES (${mod.PDF_TEXT_MAX_FILE_BYTES}) is not parsed`)
  const aborted = new AbortController()
  aborted.abort()
  const afterAbort = await mod.extractText(textPdf, aborted.signal)
  ok(afterAbort.text === '', 'abort: an already-aborted signal skips extraction (empty text, no throw)')
  await assert.doesNotReject(() => mod.extractText(truncated), 'fail-open: extractText() rejects on nothing')

  // ── the card content the import branch hands to the store ──
  // The legacy ref `artifacts/<id>.pdf` no longer resolves (byte files live in the owning
  // session's `.artifacts/`), so a card carrying it made `artifactGetPdf` regenerate the PDF
  // from markdown and overwrite the imported bytes. Assert the ref is session-scoped AND resolves.
  const SESSION_ID = 'sess_pdf_import'
  const store = await jiti.import('../store.ts')
  const sessionStore = await jiti.import('../../session/store.ts')
  sessionStore.setSessionsDataRoot(dir)
  store.setArtifactDataRoot(dir)
  const ensured = sessionStore.ensureSessionDir(SESSION_ID)
  // The card builder stays pure; the import branch computes the byte ref and passes it in.
  const cardRef = store.artifactByteRef('abc123', 'abc123.pdf', SESSION_ID)
  const card = mod.pdfImportContent(`  ${FIXTURE_TEXT}\n`, 1, cardRef)
  ok(card.markdown === FIXTURE_TEXT, `import card: markdown carries the extracted text, trimmed (got ${JSON.stringify(card.markdown)})`)
  ok(card.pageCount === 1, 'import card: pageCount carried when the schema allows it')
  ok(card.pdfFile === `sessions/${ensured.relativeDir}/.artifacts/abc123.pdf`,
    `import card: pdfFile is the session-scoped byte ref (got ${card.pdfFile})`)
  ok(card.pdfFile !== 'artifacts/abc123.pdf', 'import card: pdfFile is NOT the dead legacy store-root ref')
  const expectedAbs = store.pdfPath('abc123', SESSION_ID)
  mkdirSync(dirname(expectedAbs), { recursive: true })
  writeFileSync(expectedAbs, 'imported bytes')
  ok(store.resolveArtifactPath(card.pdfFile) === expectedAbs,
    `import card: the ref RESOLVES to the bytes the import branch copied (${expectedAbs})`)
  ok(readFileSync(store.resolveArtifactPath(card.pdfFile), 'utf8') === 'imported bytes',
    'import card: resolveArtifactPath + read returns the imported bytes, not a regenerated PDF')
  ok(card.format === 'pdf', 'import card: format is pdf')
  const noPage = mod.pdfImportContent('x', 0, cardRef)
  ok(!('pageCount' in noPage), 'import card: pageCount 0 is omitted (the schema requires a positive int)')
  const long = mod.pdfImportContent('x'.repeat(mod.PDF_TEXT_MAX_CHARS + 500), 2, cardRef)
  ok(long.markdown.length === mod.PDF_TEXT_MAX_CHARS,
    `import card: text is capped at the schema's markdown limit (${mod.PDF_TEXT_MAX_CHARS})`)

  // ── wiring: the `.pdf` branch of artifact/tools.ts must use the extraction ──
  const toolsSrc = readFileSync(join(here, '..', 'tools.ts'), 'utf8')
  const branch = toolsSrc.slice(toolsSrc.indexOf("if (ext === '.pdf') {"))
  const branchBody = branch.slice(0, branch.indexOf('\n  }'))
  ok(branchBody.includes('await extractText(abs, signal)'),
    "wiring: the .pdf import branch calls extractText(abs, signal)")
  ok(branchBody.includes('artifactByteRef(artifactId, `${artifactId}.pdf`, sessionId)') &&
    branchBody.includes('pdfImportContent('),
    'wiring: the .pdf import branch feeds the extracted text + a session-scoped byte ref into the card')
  ok(!branchBody.includes("markdown: ''"),
    "wiring: the .pdf import branch no longer hard-codes an empty markdown")

  console.log(`\nALL PASS (${n} assertions)`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
