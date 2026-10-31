/**
 * issue #192 §0.4 — artifacts OUTLIVE their session.
 * Run: node --import tsx apps/desktop/src/main/artifact/deleteSessionAssets.selfcheck.mjs
 *
 * INVERTED from the Lane-E (#192 pre) contract: `session:deleteDir` used to take the
 * artifact cards with it (`deleteSessionAssets` counted them in `artifactsRemoved`).
 * Now the Library is the only owner of artifact deletion — deleting a session must
 * leave every card, blob and index row untouched, and `artifactsRemoved` stays 0
 * purely so no caller changes shape.
 *
 * Node only: temp dataRoot, no electron, no network.
 */
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs'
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

// ── A. wiring: the composed helper still exists and the IPC handler still calls it ──
let deleteSessionAssets = null
try {
  deleteSessionAssets = (await import('./store.ts')).deleteSessionAssets
} catch {
  /* not exported yet */
}
assert(typeof deleteSessionAssets === 'function', 'A0 store exports deleteSessionAssets')

const ipcSrc = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')
const handlerAt = ipcSrc.indexOf("ipcMain.handle('session:deleteDir'")
const handlerBody = handlerAt < 0 ? '' : ipcSrc.slice(handlerAt + 20).split('ipcMain.handle(')[0]
assert(
  handlerAt > -1 && handlerBody.includes('deleteSessionAssets(') && handlerBody.includes('deleteSessionDir('),
  'A0b session:deleteDir handler composes the folder delete with deleteSessionAssets',
)

// ── B. the composed delete keeps the cards ──
const b = sessionStore.ensureSessionDir('sess_192_composed', 'composed delete')
const bIds = [await seedCard(b.sessionId, 'composed-1'), await seedCard(b.sessionId, 'composed-2')]
// A different session's card must obviously survive too.
const other = sessionStore.ensureSessionDir('sess_192_other', 'other session')
const otherId = await seedCard(other.sessionId, 'other-card')
assert(store.listArtifactMeta({ sessionId: b.sessionId }).length === 2, 'B1 both cards listed before delete')

let out = null
if (typeof deleteSessionAssets === 'function') {
  // Exactly the handler's expression: folder delete first, then the (no-op) asset pass.
  out = await deleteSessionAssets(b.sessionId, sessionStore.deleteSessionDir(b.sessionId, b.relativeDir))
}
assert(!!out && out.removed === true, 'B2 composed delete reports removed')
assert(!!out && out.artifactsRemoved === 0, `B3 artifactsRemoved is 0 — the session delete no longer takes cards (got ${out ? out.artifactsRemoved : 'n/a'})`)
assert(store.listArtifactMeta({ sessionId: b.sessionId }).length === 2, 'B4 BOTH cards survive the session delete (#192 §0.4)')
assert(!existsSync(join(root, 'sessions', b.relativeDir)), 'B5 session folder is gone')
assert(
  readdirSync(store.artifactStoreDir()).filter((f) => bIds.some((id) => f.startsWith(`${id}.`))).length === bIds.length,
  'B6 card files still on disk (not just de-indexed)',
)
assert(store.listArtifactMeta({ sessionId: other.sessionId }).length === 1, 'B7 another session’s card untouched')
assert(existsSync(join(root, 'sessions', other.relativeDir)), 'B8 another session’s folder untouched')
assert(!!otherId && store.listArtifactMeta().some((m) => m.id === otherId), 'B9 survivor is the other card')

// ── C. the ghost case: folder already gone, cards still must not be touched ──
const ghostSession = 'sess_192_ghost_only'
const ghostId = await seedCard(ghostSession, 'ghost-card')
assert(store.listArtifactMeta({ sessionId: ghostSession }).length === 1, 'C1 ghost card exists')
let cOut = null
if (typeof deleteSessionAssets === 'function') {
  cOut = await deleteSessionAssets(ghostSession, sessionStore.deleteSessionDir(ghostSession))
}
assert(
  !!cOut && cOut.removed === false && cOut.artifactsRemoved === 0,
  `C2 removal of the (already gone) folder does NOT drop the card (got ${cOut ? JSON.stringify({ removed: cOut.removed, artifactsRemoved: cOut.artifactsRemoved }) : 'n/a'})`,
)
assert(store.listArtifactMeta({ sessionId: ghostSession }).length === 1, 'C3 ghost card SURVIVES (#192 §0.4)')
assert(
  !!ghostId && readdirSync(store.artifactStoreDir()).some((f) => f.startsWith(`${ghostId}.`)),
  'C4 ghost card file still on disk',
)

// ── D. idempotent: deleting an unknown session must not throw and must not touch other cards ──
let dError = null
let dOut = null
if (typeof deleteSessionAssets === 'function') {
  try {
    dOut = await deleteSessionAssets('sess_192_never_existed', sessionStore.deleteSessionDir('sess_192_never_existed'))
  } catch (e) {
    dError = e
  }
}
assert(dError === null, `D1 unknown session delete does not throw (${dError ? dError.message : 'ok'})`)
assert(!!dOut && dOut.removed === false && dOut.artifactsRemoved === 0, 'D2 unknown session deletes nothing')
assert(store.listArtifactMeta({ sessionId: other.sessionId }).length === 1, 'D3 survivor still intact')

// ── E. the Library alone deletes: deleteArtifact still works on a card whose session is gone ──
const before = store.listArtifactMeta().length
const gone = await store.deleteArtifact(bIds[0])
assert(gone === true, 'E1 deleteArtifact removes a card whose session is gone')
assert(store.listArtifactMeta().length === before - 1, 'E2 exactly one card removed')
assert(
  !readdirSync(store.artifactStoreDir()).some((f) => f.startsWith(`${bIds[0]}.`)),
  'E3 its blob file is unlinked from disk',
)

rmSync(root, { recursive: true, force: true })

if (failures) {
  console.error(`\ndelete-session-assets selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\ndelete-session-assets selfcheck: all checks passed')
