/**
 * QA-1029c #200 — a session delete must not leave an artifact blob with no index row.
 * Run: node --import tsx apps/desktop/src/main/artifact/orphanBlobs.selfcheck.mjs
 *
 * Reported in the three-machine sweep: after deleting a session that held a corrupt
 * PDF upload, `library/index.json` was empty and the session's `…/<id>.pdf` was still on
 * disk — nothing pointed at it, so no UI path could ever delete it. The ingest copies
 * the bytes to `<id>.pdf` BEFORE the index row exists, so a delete racing that import
 * (or a crash between the two) produces exactly that shape.
 *
 * Layout (#214): the store root `<dataRoot>/library/` holds ONLY `index.json` +
 * `<id>.json` doc cards. Every id-named byte file lives in the OWNING SESSION's
 * `<session storage dir>/.artifacts/<id>.<ext>`. So there are two sweeps with two
 * different scopes, and this file proves both.
 *
 * Node only: temp dataRoot, no electron, no network.
 *
 * Negative controls (break this and the named check goes red):
 *  - drop the `sweepSessionArtifactBlobs(sessionId, 60_000)` call from `deleteSessionAssets` → A2/A3
 *  - sweep without reading the index (`live` empty)                               → B1/B2
 *  - drop the `startsWith('.')` skip                                             → C1
 *  - drop the `minAgeMs` grace window                                            → D1
 *  - drop the `index.json` skip                                                  → E1
 *  - sweep the session dir one level too high (session root, not `.artifacts/`)   → H1/H2/H3 (data loss)
 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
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

/** `<dataRoot>/library` — docs + index only. */
const storeDir = store.artifactStoreDir()
mkdirSync(storeDir, { recursive: true })
/** `<session storage dir>/.artifacts` — the only place id-named bytes live. */
const bytesDir = (sessionId) => store.bytesDirForSession(sessionId)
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
const sessBytes = bytesDir(sess.sessionId)
mkdirSync(sessBytes, { recursive: true })
const liveId = await seedCard(sess.sessionId, 'live-card')
writeFileSync(join(sessBytes, `${liveId}.pdf`), 'live pdf bytes')
// The orphan: bytes copied by an import that never got its index row. Old enough
// to be past the grace window the delete path uses.
const orphanId = store.genArtifactId()
writeFileSync(join(sessBytes, `${orphanId}.pdf`), 'corrupt pdf')
const old = new Date(now - 10 * 60_000)
const { utimesSync } = await import('node:fs')
utimesSync(join(sessBytes, `${orphanId}.pdf`), old, old)

assert(existsSync(join(sessBytes, `${orphanId}.pdf`)), 'A0 orphan blob exists before the delete')
await store.deleteSessionAssets(sess.sessionId, sessionStore.deleteSessionDir(sess.sessionId, sess.relativeDir))
assert(!existsSync(join(sessBytes, `${orphanId}.pdf`)), 'A2 the orphan blob is gone after the session delete')
assert(
  !existsSync(sessBytes) || !readdirSync(sessBytes).some((f) => f.startsWith(orphanId)),
  'A3 nothing for that id survives on disk (index was already empty)',
)

// ── B. the sweep must not touch an indexed blob ──
const keepSess = sessionStore.ensureSessionDir('sess_200_keep', 'keep')
const keepBytes = bytesDir(keepSess.sessionId)
mkdirSync(keepBytes, { recursive: true })
const keepId = await seedCard(keepSess.sessionId, 'keep-card')
writeFileSync(join(keepBytes, `${keepId}.pdf`), 'keep pdf')
assert(store.sweepOrphanArtifactBlobs(0) === 0, 'B1 a fully indexed store root sweeps nothing')
assert(store.sweepSessionArtifactBlobs(keepSess.sessionId, 0) === 0, 'B1b a fully indexed session sweeps nothing')
assert(
  existsSync(join(storeDir, `${keepId}.json`)) && existsSync(join(keepBytes, `${keepId}.pdf`)),
  'B2 indexed doc (library/) + blob (.artifacts/) untouched',
)

// ── C. atomic-write temps are not blobs ──
writeFileSync(join(storeDir, '.index.json.4242.1.tmp'), '{"version":1,"items":[]}')
store.sweepOrphanArtifactBlobs(0)
assert(existsSync(join(storeDir, '.index.json.4242.1.tmp')), 'C1 a dot-prefixed temp is never swept')
rmSync(join(storeDir, '.index.json.4242.1.tmp'), { force: true })

// ── D. the grace window protects a blob an in-flight import is about to index ──
const freshId = store.genArtifactId()
writeFileSync(join(keepBytes, `${freshId}.pdf`), 'fresh bytes')
assert(store.sweepSessionArtifactBlobs(keepSess.sessionId, 60_000) === 0, 'D1 a fresh orphan is left alone inside the grace window')
assert(existsSync(join(keepBytes, `${freshId}.pdf`)), 'D2 …and its file is still there')
assert(store.sweepSessionArtifactBlobs(keepSess.sessionId, 0) === 1, 'D3 the same file is swept with no grace window (boot pass)')
assert(!existsSync(join(keepBytes, `${freshId}.pdf`)), 'D4 …and is gone')

// ── E. index.json itself is never a candidate ──
const before = readdirSync(storeDir).sort().join('|')
store.sweepOrphanArtifactBlobs(0)
assert(existsSync(join(storeDir, 'index.json')), 'E1 index.json survives a sweep')
assert(store.listArtifactMeta().some((m) => m.id === keepId), 'E2 the index still resolves the live card')

// ── F. source guard: the boot pass and the delete path both call the sweep ──
const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
const storeSrc = readFileSync(new URL('./store.ts', import.meta.url), 'utf8')
assert(/setArtifactDataRoot\(dataRoot\)[\s\S]{0,400}?sweepOrphanArtifactBlobs\(0\)/.test(indexSrc), 'F1 boot runs the sweep right after the data root is set')
assert(/deleteArtifactsBySession\(sessionId\)[\s\S]{0,400}?sweepSessionArtifactBlobs\(sessionId/.test(storeSrc), 'F2 the session delete sweeps THAT session with a grace window')

// ── G. idempotent + never throws on a missing dir ──
rmSync(storeDir, { recursive: true, force: true })
let threw = null
let n = -1
try {
  n = store.sweepOrphanArtifactBlobs(0)
} catch (e) {
  threw = e
}
assert(threw === null && n === 0, `G1 a missing store dir is a no-op (${threw ? threw.message : 'ok'})`)

// ── H. DATA-SAFETY GUARD: a sweep never eats a session's own deliverables ──
// The id-named bytes are one level DOWN in `.artifacts/`; `report.md`, `deck/` and
// `uploads/` are the user's work and sit in the session root. A sweep that walked one
// level too high would delete them — the worst bug this module could ever have.
const guardSess = sessionStore.ensureSessionDir('sess_200_guard', 'guard')
const guardRoot = sessionStore.resolveSessionAbsolutePath(guardSess.sessionId)
assert(typeof guardRoot === 'string' && guardRoot.length > 0, 'H0 the session storage dir resolves')
mkdirSync(join(guardRoot, 'uploads'), { recursive: true })
mkdirSync(join(guardRoot, 'deck'), { recursive: true })
writeFileSync(join(guardRoot, 'report.md'), '# my work\n')
writeFileSync(join(guardRoot, 'uploads', 'input.xlsx'), 'user upload')
writeFileSync(join(guardRoot, 'deck', 'slide-1.html'), '<html></html>')
const guardBytes = bytesDir(guardSess.sessionId)
mkdirSync(guardBytes, { recursive: true })
const guardOrphan = store.genArtifactId()
writeFileSync(join(guardBytes, `${guardOrphan}.pdf`), 'orphan in guard session')
store.sweepOrphanArtifactBlobs(0)
store.sweepSessionArtifactBlobs(guardSess.sessionId, 0)
assert(!existsSync(join(guardBytes, `${guardOrphan}.pdf`)), 'H1 the guard session’s orphan blob IS swept')
assert(existsSync(join(guardRoot, 'report.md')), 'H2 report.md (session deliverable) survives both sweeps')
assert(existsSync(join(guardRoot, 'uploads', 'input.xlsx')), 'H3 uploads/ survives both sweeps')
assert(existsSync(join(guardRoot, 'deck', 'slide-1.html')), 'H4 deck/ survives both sweeps')

rmSync(root, { recursive: true, force: true })
if (before.length === 0) console.log('note: empty store dir at E')

if (failures) {
  console.error(`\norphanBlobs.selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\norphanBlobs.selfcheck: all checks passed')
