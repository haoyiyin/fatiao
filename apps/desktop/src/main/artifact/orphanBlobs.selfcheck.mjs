/**
 * QA-1029c #200 — an artifact blob with no index row must not leak forever.
 * Run: node --import tsx apps/desktop/src/main/artifact/orphanBlobs.selfcheck.mjs
 *
 * Reported in the three-machine sweep: after deleting a session that held a corrupt
 * PDF upload, the artifact index was empty and `<id>.pdf` was still on
 * disk — nothing pointed at it, so no UI path could ever delete it. The ingest copies
 * the bytes to `<id>.pdf` BEFORE the index row exists, so a delete racing that import
 * (or a crash between the two) produces exactly that shape.
 *
 * #192 §0.4 changed WHERE the sweep runs: artifacts outlive their session, so
 * `deleteSessionAssets` no longer sweeps (sweeping there would delete live blobs of
 * sessions that were just deleted). The boot pass owns blob hygiene, and the
 * post-delete pass stays available for callers that want it — asserted as an
 * explicit call below, not as a side effect of a session delete.
 *
 * Node only: temp dataRoot, no electron, no network.
 *
 * Negative controls (break this and the named check goes red):
 *  - sweep without reading the index (`live` empty)                              → B1/B2
 *  - drop the `startsWith('.')` skip                                             → C1
 *  - drop the `minAgeMs` grace window                                            → D1
 *  - drop the `index.json` skip                                                  → E1
 *  - make the session delete touch blobs again                                   → A0b
 *  - drop the boot sweep from `index.ts`                                          → F1
 *  - make `deleteSessionAssets` sweep again                                      → F2
 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'fatiao-orphan-blobs-'))
process.env.FATIAO_DATA_ROOT = root

const store = await import('./store.ts')
const sessionStore = await import('../session/store.ts')
store.setArtifactDataRoot(root)
sessionStore.setSessionsDataRoot(root)

let failures = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    failures++
  } else {
    console.log('PASS:', label)
  }
}

// #192: the artifact store lives at <dataRoot>/library — resolved through the store
// itself so this file never hardcodes the old directory name.
const artDir = store.artifactStoreDir()
mkdirSync(artDir, { recursive: true })
const now = Date.now()

async function seedCard(sessionId, title) {
  const id = store.genArtifactId()
  await store.saveArtifact({
    id,
    sessionId,
    format: 'document',
    title,
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    content: { format: 'document', markdown: `body of ${title}` },
  })
  return id
}

// ── A. the reported shape: an orphan blob next to a live card ──
const sess = sessionStore.ensureSessionDir('sess_200_race', 'race delete')
const liveId = await seedCard(sess.sessionId, 'live-card')
writeFileSync(join(artDir, `${liveId}.pdf`), 'live pdf bytes')
// The orphan: bytes copied by an import that never got its index row. Old enough
// to be past the grace window a post-delete sweep uses.
const orphanId = store.genArtifactId()
writeFileSync(join(artDir, `${orphanId}.pdf`), 'corrupt pdf')
const old = new Date(now - 10 * 60_000)
const { utimesSync } = await import('node:fs')
utimesSync(join(artDir, `${orphanId}.pdf`), old, old)

assert(existsSync(join(artDir, `${orphanId}.pdf`)), 'A0 orphan blob exists before the delete')
const delOut = await store.deleteSessionAssets(sess.sessionId, sessionStore.deleteSessionDir(sess.sessionId, sess.relativeDir))
// #192 §0.4: the session delete leaves the artifact store completely alone — the
// orphan survives it (blob hygiene is the boot sweep's job, see D/F).
assert(delOut.removed === true && delOut.artifactsRemoved === 0, 'A0b the session delete removes the folder and nothing else')
assert(existsSync(join(artDir, `${orphanId}.pdf`)), 'A0c the orphan blob survives the session delete (#192)')
assert(existsSync(join(artDir, `${liveId}.json`)) && existsSync(join(artDir, `${liveId}.pdf`)), 'A0d the live card and its blob survive too (#192)')
// The explicit sweep (what the boot path runs) is what removes the orphan.
const swept = store.sweepOrphanArtifactBlobs(0)
assert(swept === 1, `A1 the sweep removes exactly the orphan blob (got ${swept})`)
assert(!existsSync(join(artDir, `${orphanId}.pdf`)), 'A2 the orphan blob is gone after the sweep')
assert(
  !readdirSync(artDir).some((f) => f.startsWith(orphanId)),
  'A3 nothing for that id survives on disk (index was already empty)',
)

// ── B. the sweep must not touch an indexed blob ──
const keepSess = sessionStore.ensureSessionDir('sess_200_keep', 'keep')
const keepId = await seedCard(keepSess.sessionId, 'keep-card')
writeFileSync(join(artDir, `${keepId}.pdf`), 'keep pdf')
assert(store.sweepOrphanArtifactBlobs(0) === 0, 'B1 a fully indexed artifacts dir sweeps nothing')
assert(existsSync(join(artDir, `${keepId}.json`)) && existsSync(join(artDir, `${keepId}.pdf`)), 'B2 indexed doc + blob untouched')

// ── C. atomic-write temps are not blobs ──
writeFileSync(join(artDir, `.index.json.4242.1.tmp`), '{"version":1,"items":[]}')
store.sweepOrphanArtifactBlobs(0)
assert(existsSync(join(artDir, '.index.json.4242.1.tmp')), 'C1 a dot-prefixed temp is never swept')
rmSync(join(artDir, '.index.json.4242.1.tmp'), { force: true })

// ── D. the grace window protects a blob an in-flight import is about to index ──
const freshId = store.genArtifactId()
writeFileSync(join(artDir, `${freshId}.pdf`), 'fresh bytes')
assert(store.sweepOrphanArtifactBlobs(60_000) === 0, 'D1 a fresh orphan is left alone inside the grace window')
assert(existsSync(join(artDir, `${freshId}.pdf`)), 'D2 …and its file is still there')
assert(store.sweepOrphanArtifactBlobs(0) === 1, 'D3 the same file is swept with no grace window (boot pass)')
assert(!existsSync(join(artDir, `${freshId}.pdf`)), 'D4 …and is gone')

// ── E. index.json itself is never a candidate ──
const before = readdirSync(artDir).sort().join('|')
store.sweepOrphanArtifactBlobs(0)
assert(existsSync(join(artDir, 'index.json')), 'E1 index.json survives a sweep')
assert(store.listArtifactMeta().some((m) => m.id === keepId), 'E2 the index still resolves the live card')

// ── H. #192: `library/files/` and `library/slides/` are NOT blobs ──
// The store root also holds the session work trees and the slides projects. They
// have no index row, so a sweep that only asked "is this id in the index?" would
// recursively delete every session's output and every deck at boot.
{
  const workTree = join(artDir, 'files', 'sess_work', 'uploads', 'keep.png')
  mkdirSync(join(artDir, 'files', 'sess_work', 'uploads'), { recursive: true })
  writeFileSync(workTree, 'session output')
  mkdirSync(join(artDir, 'slides', 'demo', 'slides'), { recursive: true })
  writeFileSync(join(artDir, 'slides', 'demo', 'open-slide.config.ts'), 'export default {}')
  const n = store.sweepOrphanArtifactBlobs(0)
  assert(n === 0, `H1 the sweep never removes library/files or library/slides (removed ${n})`)
  assert(existsSync(workTree), 'H2 the session work tree survives a sweep')
  assert(existsSync(join(artDir, 'slides', 'demo', 'open-slide.config.ts')), 'H3 the slides project survives a sweep')
  rmSync(join(artDir, 'files'), { recursive: true, force: true })
  rmSync(join(artDir, 'slides'), { recursive: true, force: true })
}

// ── F. source guard: the boot pass and the delete path both call the sweep ──
const fs = await import('node:fs')
const indexSrc = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
const storeSrc = fs.readFileSync(new URL('./store.ts', import.meta.url), 'utf8')
assert(/sweepOrphanArtifactBlobs\(0\)/.test(indexSrc), 'F1 boot runs the sweep')
// #192 §0.4: the session delete must NOT sweep any more — sweeping there would
// delete blobs of artifacts that outlive the session.
assert(!/deleteSessionAssets[\s\S]{0,600}?sweepOrphanArtifactBlobs/.test(storeSrc), 'F2 the session delete never sweeps (artifacts outlive sessions)')

// ── G. idempotent + never throws on a missing dir ──
rmSync(artDir, { recursive: true, force: true })
let threw = null
let n = -1
try {
  n = store.sweepOrphanArtifactBlobs(0)
} catch (e) {
  threw = e
}
assert(threw === null && n === 0, `G1 a missing artifacts dir is a no-op (${threw ? threw.message : 'ok'})`)

rmSync(root, { recursive: true, force: true })
if (before.length === 0) console.log('note: empty artifacts dir at E')

if (failures) {
  console.error(`\norphanBlobs.selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\norphanBlobs.selfcheck: all checks passed')
