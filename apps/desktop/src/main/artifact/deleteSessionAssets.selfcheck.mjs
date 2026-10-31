/**
 * Lane E (E1 / QA14 M23) — deleting a session must take its artifact cards with it.
 * Run: node --import tsx apps/desktop/src/main/artifact/deleteSessionAssets.selfcheck.mjs
 *
 * Reported on the arm box: `session:deleteDir` returned `{removed:true}`, then `artifact:list` still
 * listed a draft card for that session — a card that can never open (its session folder is gone) and
 * that the user cannot delete either. The IPC handler removed the folder only.
 *
 * Node only: temp dataRoot, no electron, no network.
 */
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'fatiao-delete-session-assets-'))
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

const now = Date.now()
/** A card that is alive (parses, loads) and owned by `sessionId`. */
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

// ── A. the leak itself: the primitive folder delete leaves the card behind ──
// This is the wiring the IPC handler had, so it stays asserted: the composed entry point below is
// the only thing that closes the gap, and a future caller reaching for the primitive must fail here.
const a = sessionStore.ensureSessionDir('sess_e1_primitive', 'primitive delete')
const aId = await seedCard(a.sessionId, 'primitive-card')
assert(store.listArtifactMeta({ sessionId: a.sessionId }).length === 1, 'A1 card listed before delete')
const aDir = sessionStore.deleteSessionDir(a.sessionId, a.relativeDir)
assert(aDir.removed === true, 'A2 primitive delete reports removed')
assert(!existsSync(a.relativeDir ? join(root, 'sessions', a.relativeDir) : ''), 'A3 session folder is gone')
assert(
  store.listArtifactMeta({ sessionId: a.sessionId }).length === 1,
  'A4 DOCUMENTED LEAK: the primitive folder delete alone leaves the card (why the composed helper exists)',
)
// leftovers from A are cleaned below so part B is measured on a clean slate
await store.deleteArtifactsBySession(a.sessionId)
assert(store.listArtifactMeta({ sessionId: a.sessionId }).length === 0, 'A5 cleanup clears part A')

// ── B. the entry point the IPC handler must use ──
let deleteSessionAssets = null
try {
  deleteSessionAssets = (await import('./store.ts')).deleteSessionAssets
} catch {
  /* not exported yet */
}
assert(typeof deleteSessionAssets === 'function', 'B0 store exports deleteSessionAssets (the cards half)')

// The handler must actually use it — otherwise this whole selfcheck proves a helper nobody calls.
const ipcSrc = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')
const handlerAt = ipcSrc.indexOf("ipcMain.handle('session:deleteDir'")
const handlerBody = handlerAt < 0 ? '' : ipcSrc.slice(handlerAt + 20).split('ipcMain.handle(')[0]
assert(
  handlerAt > -1 && handlerBody.includes('deleteSessionAssets(') && handlerBody.includes('deleteSessionDir('),
  'B0b session:deleteDir handler composes the folder delete with deleteSessionAssets',
)

const b = sessionStore.ensureSessionDir('sess_e1_composed', 'composed delete')
const bIds = [await seedCard(b.sessionId, 'composed-1'), await seedCard(b.sessionId, 'composed-2')]
// #214: id-named bytes live in the owning session's `.artifacts/` — the delete must take them, not
// only the index rows. Seed one real blob per card so B6 is not vacuous.
mkdirSync(store.bytesDirForSession(b.sessionId), { recursive: true })
for (const id of bIds) writeFileSync(join(store.bytesDirForSession(b.sessionId), `${id}.pdf`), 'pdf bytes')
// A different session's card must survive: the delete is scoped by sessionId, not by "everything".
const other = sessionStore.ensureSessionDir('sess_e1_other', 'other session')
const otherId = await seedCard(other.sessionId, 'other-card')
assert(store.listArtifactMeta({ sessionId: b.sessionId }).length === 2, 'B1 both cards listed before delete')

let out = null
if (typeof deleteSessionAssets === 'function') {
  // Exactly the handler's expression: folder delete first, then its artifact cards.
  out = await deleteSessionAssets(b.sessionId, sessionStore.deleteSessionDir(b.sessionId, b.relativeDir))
}
assert(!!out && out.removed === true, 'B2 composed delete reports removed')
assert(!!out && out.artifactsRemoved === 2, `B3 artifactsRemoved counts the cards (got ${out ? out.artifactsRemoved : 'n/a'})`)
assert(store.listArtifactMeta({ sessionId: b.sessionId }).length === 0, 'B4 no card survives the session delete')
assert(!existsSync(join(root, 'sessions', b.relativeDir)), 'B5 session folder is gone')
assert(
  !existsSync(store.bytesDirForSession(b.sessionId)) ||
    !readdirSync(store.bytesDirForSession(b.sessionId)).some((f) => bIds.some((id) => f.startsWith(`${id}.`))),
  'B6 card bytes unlinked from the session’s .artifacts/ (not just de-indexed)',
)
assert(
  !bIds.some((id) => existsSync(join(root, 'library', `${id}.json`))),
  'B6b the doc cards left <dataRoot>/library/ too',
)
assert(store.listArtifactMeta({ sessionId: other.sessionId }).length === 1, 'B7 another session’s card untouched')
assert(
  existsSync(join(root, 'sessions', other.relativeDir)),
  'B8 another session’s folder untouched',
)
assert(!!otherId && store.listArtifactMeta().some((m) => m.id === otherId), 'B9 survivor is the other card')

// ── C. the aftermath of dirLeftBehind / an earlier partial delete ──
// The folder and the index entry are already gone (rmdir blocked by an external holder last round,
// or the folder was removed by hand) and only the card is left. `deleteSessionDir` reports
// `removed:false` here, so the cards must NOT be conditioned on it — otherwise the ghost is forever.
const ghostSession = 'sess_e1_ghost_only'
const ghostId = await seedCard(ghostSession, 'ghost-card')
// Bytes without a session folder: the store must still resolve the owner (index row) and unlink them.
mkdirSync(store.bytesDirForSession(ghostSession), { recursive: true })
writeFileSync(join(store.bytesDirForSession(ghostSession), `${ghostId}.pdf`), 'ghost bytes')
assert(store.listArtifactMeta({ sessionId: ghostSession }).length === 1, 'C1 ghost card exists')
let cOut = null
if (typeof deleteSessionAssets === 'function') {
  cOut = await deleteSessionAssets(ghostSession, sessionStore.deleteSessionDir(ghostSession))
}
assert(
  !!cOut && cOut.removed === false && cOut.artifactsRemoved === 1,
  `C2 removal of the (already gone) folder still drops its card (got ${cOut ? JSON.stringify({ removed: cOut.removed, artifactsRemoved: cOut.artifactsRemoved }) : 'n/a'})`,
)
assert(store.listArtifactMeta({ sessionId: ghostSession }).length === 0, 'C3 ghost card is gone')
assert(
  !!ghostId &&
    (!existsSync(store.bytesDirForSession(ghostSession)) ||
      !readdirSync(store.bytesDirForSession(ghostSession)).some((f) => f.startsWith(`${ghostId}.`))),
  'C4 ghost card bytes unlinked from the session’s .artifacts/',
)

// ── D. idempotent: deleting an unknown session must not throw and must not touch other cards ──
let dError = null
let dOut = null
if (typeof deleteSessionAssets === 'function') {
  try {
    dOut = await deleteSessionAssets('sess_e1_never_existed', sessionStore.deleteSessionDir('sess_e1_never_existed'))
  } catch (e) {
    dError = e
  }
}
assert(dError === null, `D1 unknown session delete does not throw (${dError ? dError.message : 'ok'})`)
assert(!!dOut && dOut.removed === false && dOut.artifactsRemoved === 0, 'D2 unknown session deletes nothing')
assert(store.listArtifactMeta({ sessionId: other.sessionId }).length === 1, 'D3 survivor still intact')

rmSync(root, { recursive: true, force: true })

if (failures) {
  console.error(`\ndelete-session-assets selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\ndelete-session-assets selfcheck: all checks passed')
