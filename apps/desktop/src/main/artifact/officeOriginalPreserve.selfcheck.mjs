#!/usr/bin/env node
/**
 * officeOriginalPreserve.selfcheck.mjs — 2026-10-01 decision: KEEP the original of an imported Office
 * file (a copy under `<dataRoot>/artifacts/<id>.orig.<ext>`) so a later PDF export can re-render it
 * with the engine, and NON-Office imports stay exactly as they were.
 *
 * run: node --import tsx apps/desktop/src/main/artifact/officeOriginalPreserve.selfcheck.mjs
 * (every module is loaded with the SAME relative, extensionless specifier the production code uses.)
 *
 * WHAT IS COVERED, AND WHY
 *   (a) an Office import KEEPS the source AND stores a 0600 copy whose bytes equal the source, with the
 *       ref recorded on the card (this is what makes the engine PDF road reachable at all);
 *   (b) a NON-Office import is UNCHANGED: same card format, no `originalRef`, no copy written, source
 *       left alone (an .md is the SoR — there is nothing to re-render);
 *   (f) the new field is ADDITIVE / backward compatible: an old card without `originalRef` still parses
 *       and round-trips, a card WITH it keeps it across save/load, and the `artifactUpdate` literal that
 *       re-writes a doc does not drop it (source-level pin — that literal has no unit boundary).
 *   (+ ) deleting the card removes the preserved copy, so we never leave somebody else's file behind.
 *
 * Fixtures: mkdtemp(<tmp>/fatiao-…), removed in a finally. No engine, no electron, no large payload.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const HERE = dirname(fileURLToPath(import.meta.url))

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

const { importSessionCwdFile } = await import('./tools')
const { loadArtifact, saveArtifact, deleteArtifact, setArtifactDataRoot } = await import('./store')
const { setSessionsDataRoot, ensureSessionDir } = await import('../session/store')
const { ArtifactDocument } = await import('./schema')
const { originalRefFor, OFFICE_SOURCE_EXTS } = await import('./officeIngest')
const { getImportRoute } = await import('./importRouting')

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-keep-orig-'))
const dataRoot = join(tmp, 'data')
mkdirSync(dataRoot, { recursive: true })
process.env['FATIAO_DATA_ROOT'] = dataRoot
setArtifactDataRoot(dataRoot)
setSessionsDataRoot(dataRoot)

const sessionId = 'sess-keep-orig-' + Date.now()
const sessionCwd = ensureSessionDir(sessionId).absolutePath

/** Minimal but REAL OOXML package (parseDoc accepts it). */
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

const origFilesIn = (dir) => {
  try {
    return readdirSync(dir).filter((f) => f.includes('.orig')).sort()
  } catch {
    return []
  }
}

try {
  // ── (a) Office import: source kept + a 0600 copy equal to the source, ref on the card ───────────
  ok(OFFICE_SOURCE_EXTS.join(',') === '.docx,.xlsx,.pptx,.doc,.xls,.ppt', `the preserved-original set is the six Office families (${OFFICE_SOURCE_EXTS.join(',')})`)
  const docxPath = join(sessionCwd, '别人的报告.docx')
  await writeMinimalDocx(docxPath, 'Hello preserved original')
  const sourceBytes = readFileSync(docxPath)

  const meta = await importSessionCwdFile({ absPath: docxPath, sessionCwd, sessionId })
  ok(!!meta, `an Office import still yields a card (${meta?.format})`)
  ok(existsSync(docxPath), 'the session-cwd original is KEPT (no delete-on-import since 2026-10-01)')

  const doc = await loadArtifact(meta.id)
  ok(doc && typeof doc.originalRef === 'string' && doc.originalRef.length > 0, `the card records originalRef (${doc?.originalRef})`)
  ok(
    doc.originalRef === originalRefFor(meta.id, '.docx') && doc.originalRef === `library/${meta.id}.orig.docx`,
    `the ref follows the library/<id>.orig.<ext> convention (${doc.originalRef})`,
  )
  // #192 left `originalRef` (and the copy's destination) on the stored
  // `artifacts/<id>.orig.<ext>` convention; this file therefore still reads
  // `dataRoot/<originalRef>` — #192 moved the store to `library/`, so the ref reads
  // `library/<id>.orig.<ext>` and must be the ONE durable home (no `artifacts/` leftover).
  const copyAbs = join(dataRoot, doc.originalRef)
  ok(existsSync(copyAbs), `the preserved copy exists under the store directory (${doc.originalRef})`)
  ok(readFileSync(copyAbs).equals(sourceBytes), 'the copy bytes are identical to the imported source')
  if (process.platform !== 'win32') {
    ok((statSync(copyAbs).mode & 0o777) === 0o600, `the copy is 0600 (got ${(statSync(copyAbs).mode & 0o777).toString(8)})`)
  } else {
    console.log('SKIP the copy-mode assertion on Windows (mode is not meaningful there)')
  }

  const officeOrigAfter = origFilesIn(join(dataRoot, 'library'))
  ok(officeOrigAfter.length === 1, `exactly one preserved copy for this import (${officeOrigAfter.join(',')})`)

  // ── (b) NON-Office import: behaviour unchanged (no copy, no ref, source untouched) ──────────────
  ok(getImportRoute('.md', true).deleteSource === false, 'a non-Office route still never deletes (unchanged)')
  const mdPath = join(sessionCwd, '笔记.md')
  writeFileSync(mdPath, '# 手写笔记\n\n正文\n')
  const mdMeta = await importSessionCwdFile({ absPath: mdPath, sessionCwd, sessionId })
  ok(mdMeta && mdMeta.format === 'document', `a .md import is unchanged (got ${mdMeta?.format})`)
  const mdDoc = await loadArtifact(mdMeta.id)
  ok(mdDoc && mdDoc.originalRef === undefined, `a .md card carries NO originalRef (got ${String(mdDoc?.originalRef)})`)
  ok(existsSync(mdPath), 'the .md source is left where it was')
  ok(origFilesIn(join(dataRoot, 'library')).length === officeOrigAfter.length, 'a non-Office import writes no preserved copy')

  const txtPath = join(sessionCwd, 'notes.txt')
  writeFileSync(txtPath, 'plain text')
  const txtMeta = await importSessionCwdFile({ absPath: txtPath, sessionCwd, sessionId })
  ok(txtMeta && txtMeta.format === 'document', `a .txt import is unchanged (got ${txtMeta?.format})`)
  ok((await loadArtifact(txtMeta.id)).originalRef === undefined, 'a .txt card carries NO originalRef')

  // ── (f) additive / backward compatible ─────────────────────────────────────────────────────────
  const legacyJson = {
    id: 'art_legacy_no_orig',
    sessionId,
    format: 'document',
    title: 'old.md',
    status: 'draft',
    createdAt: 1,
    updatedAt: 1,
    content: { format: 'document', markdown: '# old' },
    sourcePath: 'old.md',
  }
  const parsedLegacy = ArtifactDocument.safeParse(legacyJson)
  ok(parsedLegacy.success && parsedLegacy.data.originalRef === undefined, 'an OLD card without originalRef still parses (field optional)')
  const legacyWith = ArtifactDocument.parse({ ...legacyJson, id: 'art_legacy_with_orig', originalRef: 'artifacts/art_legacy_with_orig.orig.docx' })
  ok(legacyWith.originalRef === 'artifacts/art_legacy_with_orig.orig.docx', 'the schema does not strip originalRef')

  // round-trip through the real store: save → load keeps the field
  await saveArtifact({ ...legacyWith, updatedAt: 2 })
  const reloaded = await loadArtifact('art_legacy_with_orig')
  ok(reloaded?.originalRef === legacyWith.originalRef, 'save → load round-trips originalRef')

  // the artifactUpdate literal does not spread `existing`, so it MUST name the field explicitly or an
  // agent edit would silently drop it (source-level pin — there is no unit boundary for that handler).
  const ipcSrc = readFileSync(join(HERE, 'ipc.ts'), 'utf8')
  ok(ipcSrc.includes('originalRef: existing.originalRef'), 'ipc.ts artifactUpdate preserves originalRef across an edit')

  // ── (+) deleting the card removes the preserved copy ──────────────────────────────────────────
  await deleteArtifact(meta.id)
  ok(!existsSync(copyAbs), 'deleting the card removes the preserved copy (no orphan of somebody else\x27s file)')

  console.log(`\nALL PASS (${n} assertions)`)
} finally {
  try {
    rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* the runner's fixture sweep is the backstop */
  }
}
