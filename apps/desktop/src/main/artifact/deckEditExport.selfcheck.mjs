#!/usr/bin/env node
/**
 * deckEditExport.selfcheck.mjs — QA14 wave4 item 1: a slides-project deck card must export the
 * project, not the imported ORIGINAL.
 *
 * Measured defect (mac lane, MAC-D5 / MAC-C7): pptx import → card `format:'deck'` whose payload is
 * `sessions/<dir>/slides/<id>/index.tsx`; the user edits that page in the workspace, then exports
 * from the card header → `case 'pptx'` saw `content.format === 'file'` and returned
 * `originalOfficeBytes()` — the imported bytes. Raw evidence: the exported .pptx md5 was IDENTICAL
 * to the source fixture while the page carried `EDITED-DECK-TITLE-XYZ`, and the exported pdf still
 * showed the pre-edit title. The edit was silently thrown away behind a success toast.
 *
 * What this pins:
 *   A  an edited slides project is rendered through the workspace road (`workspaceDeckBytes`), for
 *      BOTH pptx and pdf, and those bytes are what leaves the export
 *   B  an UNEDITED project with no renderable page keeps the documented preserved-original road
 *      (byte identity) — the fix must not turn a plain export into a 60s dev-server job
 *   C  an EDITED project that cannot be rendered REFUSES with a coded error naming the workbench
 *      road — never the pre-edit original behind a success toast (that IS the defect)
 *   D  a non-slides file card (`archive.zip`) never consults the deck road (negative control, so A
 *      cannot pass by calling the seam unconditionally)
 *
 * "Edited" is `entry.mtime > original.mtime + DECK_EDIT_SLACK_MS` (both pinned with utimesSync here):
 * the preserved original is written once at import and never rewritten, while the project page is
 * rewritten by every workspace edit. `doc.updatedAt` is deliberately NOT the reference — lazy
 * hydrate and `artifactUpdate` bump it, which would hide a real edit.
 *
 * Run: node --import tsx apps/desktop/src/main/artifact/deckEditExport.selfcheck.mjs
 * NEGATIVE LEG: drop the `workspaceDeckBytes()` call from `case 'pptx'` in export.ts → leg A goes
 * red with "got the preserved original".
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const { exportArtifactFile, setWorkspaceDeckBytesForTest } = await import('./export')
const { setArtifactDataRoot } = await import('./store')
const { setSessionsDataRoot, ensureSessionDir } = await import('../session/store')
const { originalRefFor } = await import('./officeIngest')
const { FatiaoErrorCode, fatiaoCodeOf } = await import('@fatiao/shared')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}
async function rejection(p) {
  try {
    await p
  } catch (e) {
    return e
  }
  return null
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-deck-edit-'))
const dataRoot = join(tmp, 'data')
const ART = 'art_deck_edit_1'
const ENTRY_REL = 'sessions/20261017/120000/slides/rich-deck/index.tsx'
/** #214: id-named bytes live in the owner session's `.artifacts/`. */
const SESSION_ID = 'sess-deck-edit-1'
const ORIGINAL = Buffer.from('PK\x03\x04ORIGINAL-IMPORTED-PPTX-BYTES', 'latin1')
const EDITED = Buffer.from('PK\x03\x04RENDERED-FROM-EDITED-PROJECT', 'latin1')
const IMPORT_AT = 1_600_000_000_000

/** A deck card exactly as the importer stamps a `.pptx` (sourcePath .pptx, payload = project entry). */
const deckDoc = () => ({
  id: ART,
  sessionId: 'sess-deck-edit-1',
  status: 'draft',
  createdAt: IMPORT_AT,
  updatedAt: IMPORT_AT,
  format: 'deck',
  title: 'rich-deck',
  content: { format: 'file', path: ENTRY_REL, name: 'rich-deck.pptx' },
  sourcePath: 'rich-deck.pptx',
  originalRef: originalRefFor(ART, '.pptx', SESSION_ID),
})

const zipDoc = () => ({
  id: 'art_zip_2',
  sessionId: 'sess-deck-edit-1',
  status: 'draft',
  createdAt: IMPORT_AT,
  updatedAt: IMPORT_AT,
  format: 'file',
  title: 'archive.zip',
  content: { format: 'file', path: 'uploads/archive.zip', name: 'archive.zip' },
  sourcePath: 'uploads/archive.zip',
})

try {
  mkdirSync(join(dataRoot, dirname(ENTRY_REL)), { recursive: true })
  mkdirSync(join(dataRoot, 'uploads'), { recursive: true })
  setArtifactDataRoot(dataRoot)
  setSessionsDataRoot(dataRoot)
  ensureSessionDir(SESSION_ID)
  const origAbs = join(dataRoot, originalRefFor(ART, '.pptx', SESSION_ID))
  const entryAbs = join(dataRoot, ENTRY_REL)
  mkdirSync(dirname(origAbs), { recursive: true })
  writeFileSync(origAbs, ORIGINAL)
  writeFileSync(entryAbs, 'export default function Slide() { return null }\n')
  const zipBytes = Buffer.from('PK\x03\x04zip-card', 'latin1')
  writeFileSync(join(dataRoot, 'uploads/archive.zip'), zipBytes)

  /** Pin both mtimes: `edited` ⇒ the page is an hour newer than the preserved original. */
  function stamp(edited) {
    const importSec = IMPORT_AT / 1000
    utimesSync(origAbs, importSec, importSec)
    const entrySec = edited ? importSec + 3600 : importSec + 1
    utimesSync(entryAbs, entrySec, entrySec)
  }

  // ── A. the edited project wins, for pptx AND pdf ─────────────────────────────────────────────
  {
    stamp(true)
    const seen = []
    setWorkspaceDeckBytesForTest(async (doc, format) => {
      seen.push({ id: doc.id, format })
      return EDITED
    })
    const rPptx = await exportArtifactFile(deckDoc(), { binary: true, ext: 'pptx' })
    ok(rPptx.ext === 'pptx', `pptx export resolves pptx (got ${rPptx.ext})`)
    ok(rPptx.buffer.equals(EDITED), 'pptx export is the RENDERED PROJECT, not the imported original')
    ok(!rPptx.buffer.equals(ORIGINAL), 'the preserved original is not what leaves the export')
    const rPdf = await exportArtifactFile(deckDoc(), { binary: true, ext: 'pdf' })
    ok(rPdf.ext === 'pdf', `pdf export resolves pdf (got ${rPdf.ext})`)
    ok(rPdf.buffer.equals(EDITED), 'pdf export is the RENDERED PROJECT too (both roads, not just pptx)')
    ok(
      seen.length === 2 && seen.every((c) => c.id === ART) && seen.map((c) => c.format).join(',') === 'pptx,pdf',
      `the deck road was asked once per export, in order (got ${JSON.stringify(seen)})`,
    )
  }

  // ── B. unedited + no road → documented preserved-original fallback, NOT a new failure ───────
  {
    stamp(false)
    setWorkspaceDeckBytesForTest(async () => null)
    const r = await exportArtifactFile(deckDoc(), { binary: true, ext: 'pptx' })
    ok(r.ext === 'pptx' && r.buffer.equals(ORIGINAL), 'unedited + unrenderable → the preserved original (unchanged fallback)')
  }

  // ── C. edited + no road → refuse, naming the workbench road (never the pre-edit original) ───
  {
    stamp(true)
    setWorkspaceDeckBytesForTest(async () => null)
    const e = await rejection(exportArtifactFile(deckDoc(), { binary: true, ext: 'pptx' }))
    ok(
      e !== null && fatiaoCodeOf(e) === FatiaoErrorCode.ARTIFACT_EXPORT_FAILED,
      `edited + unrenderable is a coded error (got ${e ? fatiaoCodeOf(e) : 'no error'})`,
    )
    ok(/工作台/.test(String(e?.message ?? '')), 'its copy names the road that works (the workbench export button)')
  }

  // ── D. negative control: a non-slides card never reaches the deck road ───────────────────────
  {
    let called = 0
    setWorkspaceDeckBytesForTest(async () => {
      called++
      return EDITED
    })
    const r = await exportArtifactFile(zipDoc(), { binary: true, ext: 'pdf' })
    ok(r.ext === 'zip' && r.buffer.equals(zipBytes), `a .zip card still passes its own bytes through (got ${r.ext})`)
    ok(called === 0, `the deck road was not consulted for a non-slides card (calls=${called})`)
  }

  // ── E. production road, no seam: unedited page → byte-identical original, no dev server ─────
  {
    stamp(false)
    setWorkspaceDeckBytesForTest(null)
    const r = await exportArtifactFile(deckDoc(), { binary: true, ext: 'pptx' })
    ok(r.ext === 'pptx', `no live tab + unedited page still exports pptx (got ${r.ext})`)
    ok(r.buffer.equals(ORIGINAL), 'an untouched deck is not re-rendered (no 60s dev-server start on a plain export)')
  }

  console.log(`\nALL PASS (${n} assertions)`)
} finally {
  setWorkspaceDeckBytesForTest(null)
  rmSync(tmp, { recursive: true, force: true })
}
