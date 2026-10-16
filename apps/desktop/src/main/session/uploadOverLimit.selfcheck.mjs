/**
 * Cross-lane wiring guard (QA13 §6): an over-limit .docx driven through the REAL
 * `ingestSessionFiles` (the session:ingestFiles path the composer upload uses) must
 * deliver the import-degradation reason on the result's `warnings` channel — the same
 * channel the renderer shows as a toast — while the card stays openable.
 *
 * Without this seam, Lane A's reason only reached console/diag and the user saw a
 * silent downgrade (uploadWarnings.selfcheck covers the empty/skipped-name cases;
 * importGuard.selfcheck covers importSessionCwdFile directly).
 *
 * Run: cd apps/desktop && node --import tsx src/main/session/uploadOverLimit.selfcheck.mjs
 * Node only: temp dataRoot, fixture generated in-process, no electron, no network.
 */
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'fatiao-upload-overlimit-'))
process.env.FATIAO_DATA_ROOT = root
process.env.FATIAO_OFFICE_ENGINE_DIR = join(root, 'no-engine') // .docx→md is pure OOXML

const { ingestSessionFiles } = await import('./ingest.ts')
const { setSessionsDataRoot } = await import('./store.ts')
const { setArtifactDataRoot, loadArtifact } = await import('../artifact/store.ts')
const { docToDocx } = await import('../artifact/docxOoxml.ts')

setSessionsDataRoot(root)
setArtifactDataRoot(root)

let failed = 0
function check(name, cond) {
  if (cond) console.log('PASS:', name)
  else { console.error('FAIL:', name); failed++ }
}

// Over-limit fixture generated in-process (600k chars of text → markdown > 524288 cap).
const big = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'A'.repeat(600000) }] }] })

const r = await ingestSessionFiles('sess-over-limit', [{ name: 'huge.docx', bytes: new Uint8Array(big) }])
check('result ok:true', r.ok === true)
const entry = r.ok ? r.value.find((v) => v.name === 'huge.docx') : null
check('entry lands', !!entry)
check(
  'warnings channel carries the degradation reason',
  Array.isArray(r.warnings) && r.warnings.some((w) => w.includes('E_ARTIFACT_OUTPUT_TOO_LARGE')),
)
check(
  'warning is attributed to the file',
  Array.isArray(r.warnings) && r.warnings.some((w) => w.includes('huge.docx')),
)
const alive = entry?.artifactId ? (await loadArtifact(entry.artifactId)) !== null : false
check('card loads back (alive)', alive)
check(
  'no quarantine file on disk',
  !readdirSync(join(root, 'artifacts')).some((f) => f.includes('.corrupt.')),
)

// Regression: a small file keeps the no-warnings path.
const small = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hello wiring' }] }] })
const r2 = await ingestSessionFiles('sess-small', [{ name: 'small.docx', bytes: new Uint8Array(small) }])
check('small file ok + no warnings', r2.ok === true && r2.warnings === undefined)
const entry2 = r2.ok ? r2.value.find((v) => v.name === 'small.docx') : null
check('small file got a live document card', entry2?.artifactId ? (await loadArtifact(entry2.artifactId)) !== null : false)

rmSync(root, { recursive: true, force: true })
console.log(failed === 0 ? '\nuploadOverLimit.selfcheck: all passed' : `\nuploadOverLimit.selfcheck: ${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
