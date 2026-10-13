// A11 / QA11 F1 — an unsent composer draft must survive an app restart.
//
// Root cause: storage.ts persisted `draftAttachments` but NOT `draftText`, so the
// only in-memory copy of the typed text (ChatComposer.tsx `composerStash`, which
// dies with the renderer process) was the whole story — evidence: after kill +
// relaunch, localStorage 'fatiao.sessions.v1' carried no draftText key at all.
// This selfcheck drives the REAL storage.ts through a localStorage mock and pins
// the persistence contract round-trip by round-trip. The composer wiring (write /
// restore / send-clear) is pinned by chat/composerDraftRestore.selfcheck.mjs.
//
// Run: node --import tsx apps/desktop/src/renderer/src/state/draftPersist.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('.', import.meta.url))

// Minimal localStorage mock (same harness shape as storage.selfcheck.mjs)
class MemStorage {
  constructor() { this.m = new Map() }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null }
  setItem(k, v) { this.m.set(k, String(v)) }
  removeItem(k) { this.m.delete(k) }
  clear() { this.m.clear() }
}
globalThis.localStorage = new MemStorage()
// Some modules check import.meta.env.DEV; keep undefined
if (!globalThis.document) {
  globalThis.document = { body: { appendChild() {} }, createElement() { return { style: {}, remove() {}, set textContent(v) { this._t = v } } }, documentElement: { dir: 'ltr' } }
}
if (!globalThis.window) globalThis.window = globalThis

const mod = await import('./storage.ts')

let failures = 0
function check(name, fn) {
  try { fn(); console.log(`PASS ${name}`) } catch (e) { failures++; console.error(`FAIL ${name}: ${e.stack || e.message}`) }
}

const KEY = 'fatiao.sessions.v1'
// The exact shape of the A11 evidence strings: CJK + a newline, so a silent
// JSON/trim collapse would be visible.
const DRAFT = 'A11-DRAFT-RESTART 中文草稿串\nsecond line'
const mkMsg = (id, content = 'hello world') => ({ id, role: 'user', content, createdAt: 1 })
const mkSession = (id, extra = {}) => ({
  id,
  title: `title-${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  messages: [],
  artifacts: [],
  mounts: { kb: ['kb1'] },
  draftAttachments: [],
  sessionDir: `20260101/${id}`,
  folderName: id,
  ...extra,
})
const mkStore = (sessions, active = sessions[0]?.id ?? null) => ({ version: 1, activeSessionId: active, sessions })
const rowOf = (store, id) => store.sessions.find((s) => s.id === id)

// ── Leg (a): the write path — draftText reaches localStorage and round-trips ──
check('F1 write path: saveSessions puts "draftText" into the localStorage JSON', () => {
  localStorage.clear()
  mod.saveSessions(mkStore([mkSession('s1', { draftText: DRAFT })]))
  const raw = localStorage.getItem(KEY)
  assert.ok(raw, 'the store was persisted at all')
  assert.ok(
    raw.includes('"draftText"'),
    `NEGATIVE-CONTROL ANCHOR: raw JSON must carry a draftText key (A11 evidence: it carried none)`,
  )
  assert.ok(
    raw.includes(JSON.stringify(DRAFT)),
    `raw JSON must carry the exact draft value, got ${raw.slice(0, 240)}`,
  )
  const p = JSON.parse(raw)
  assert.equal(p.sessions[0].draftText, DRAFT, 'parsed persisted draftText equals what was typed')
})

check('F1 read path: loadSessions returns the persisted draft byte-identical', () => {
  localStorage.clear()
  mod.saveSessions(mkStore([mkSession('s1', { draftText: DRAFT })]))
  const loaded = mod.loadSessions()
  assert.ok(loaded, 'loadSessions returned a store')
  assert.equal(rowOf(loaded, 's1').draftText, DRAFT, 'the restored draft must be exactly the unsent text')
})

check('F1 restart simulation: save -> load -> save keeps the draft stable (no drift, no loss)', () => {
  localStorage.clear()
  mod.saveSessions(mkStore([mkSession('s1', { draftText: DRAFT })]))
  const reloaded = mod.loadSessions()
  mod.saveSessions(reloaded)
  const twice = mod.loadSessions()
  assert.equal(twice.sessions.length, 1, 'no row was lost by the round trip')
  assert.equal(rowOf(twice, 's1').draftText, DRAFT, 'a second save of the reloaded store must not drop the draft')
  assert.equal(rowOf(twice, 's1').title, 'title-s1', 'identity survives the extra cycle')
})

// ── Leg (c): empty draft stays empty (a cleared draft must not resurrect) ──
check('draftText "" round-trips to "" (cleared draft does not come back)', () => {
  localStorage.clear()
  mod.saveSessions(mkStore([mkSession('s1', { draftText: '' })]))
  const raw = localStorage.getItem(KEY)
  assert.ok(raw.includes('"draftText":""'), `an explicit empty draft must be written as "", got ${raw.slice(0, 240)}`)
  assert.equal(mod.loadSessions().sessions[0].draftText, '', 'loads back as empty string')
})

check('overwriting a draft deletes the previous text (send clear path)', () => {
  localStorage.clear()
  mod.saveSessions(mkStore([mkSession('s1', { draftText: DRAFT })]))
  mod.saveSessions(mkStore([mkSession('s1', { draftText: '' })]))
  const raw = localStorage.getItem(KEY)
  assert.ok(!raw.includes('A11-DRAFT-RESTART'), 'the sent/deleted draft must not linger anywhere in the dump')
  assert.equal(mod.loadSessions().sessions[0].draftText, '', 'composer starts empty after a send')
})

// ── Leg (b): NEGATIVE control for older data — a dump with NO draftText key ──
check('legacy dump WITHOUT any draftText key loads without throwing and yields an empty draft', () => {
  localStorage.clear()
  const legacy = {
    version: 1,
    activeSessionId: 's1',
    _shrink: 1,
    _cacheVersion: mod.CACHE_VERSION,
    // exactly the pre-fix persisted shape: draftAttachments present, draftText absent
    sessions: [{ id: 's1', title: 'legacy', createdAt: 1, updatedAt: 2, messages: [], artifacts: [], mounts: {}, draftAttachments: [], sessionDir: '20260101/s1', folderName: 's1' }],
  }
  assert.ok(!JSON.stringify(legacy).includes('draftText'), 'the fixture really has no draftText key')
  localStorage.setItem(KEY, JSON.stringify(legacy))
  let loaded
  assert.doesNotThrow(() => { loaded = mod.loadSessions() }, 'an older dump must still load (no throw, no null)')
  assert.ok(loaded, 'legacy dump produced a store')
  const row = rowOf(loaded, 's1')
  assert.equal(row.draftText ?? '', '', 'a legacy row yields an empty draft (normalised), never a crash on undefined')
  assert.equal(row.title, 'legacy', 'the legacy identity is intact')
  assert.deepEqual(row.draftAttachments, [], 'legacy attachments untouched')
  // re-saving the loaded legacy store writes the new shape
  mod.saveSessions(loaded)
  assert.equal(JSON.parse(localStorage.getItem(KEY)).sessions[0].draftText, '', 'legacy dump is upgraded to an explicit empty draft')
})

check('fully keyless legacy row (no draftAttachments either) still loads', () => {
  localStorage.clear()
  localStorage.setItem(KEY, JSON.stringify({ version: 1, activeSessionId: 's1', sessions: [{ id: 's1', title: 't', createdAt: 1, updatedAt: 2, messages: [], artifacts: [] }] }))
  let loaded
  assert.doesNotThrow(() => { loaded = mod.loadSessions() }, 'the oldest dump must load')
  assert.equal(rowOf(loaded, 's1').draftText ?? '', '', 'missing draft collapses to empty')
})

// ── the migration-slim write site (storage.ts reclaim path) ──
check('shrink-migration reclaim write carries draftText (migrated store must not re-lose it)', () => {
  localStorage.clear()
  // A pre-S1 dump (messages inline, no _shrink) triggers applyShrinkMigrationInPlace
  // + the immediate slim rewrite; that write is a SECOND persist site and had to be
  // updated too, or a migrated store would drop the draft on the next restart.
  const fat = {
    version: 1,
    activeSessionId: 's1',
    sessions: [{ ...mkSession('s1', { draftText: DRAFT }), messages: [mkMsg('m1'), mkMsg('m2')] }],
  }
  localStorage.setItem(KEY, JSON.stringify(fat))
  const loaded = mod.loadSessions()
  assert.ok(loaded, 'migration produced a store')
  const raw = JSON.parse(localStorage.getItem(KEY))
  assert.equal(raw._shrink, 1, 'the shrink migration ran and rewrote the key')
  assert.deepEqual(raw.sessions[0].messages, [], 'messages were slimmed')
  assert.equal(raw.sessions[0].draftText, DRAFT, 'the migrated write must keep the unsent draft')
  assert.equal(mod.loadSessions().sessions[0].draftText, DRAFT, 'and the next load restores it')
})

// ── Leg (d): neighbours and other fields are unaffected ──
check('sibling sessions and other fields are unaffected by the new key', () => {
  localStorage.clear()
  const withDraft = mkSession('s1', { draftText: DRAFT, pinned: true, modelOverride: { providerId: 'p', modelId: 'm' } })
  const withoutDraft = mkSession('s2', {})
  const withAtts = mkSession('s3', { draftAttachments: [{ id: 'a1', name: 'x.txt', relPath: 'uploads/x.txt', size: 3 }], draftText: 'keep me' })
  mod.saveSessions(mkStore([withDraft, withoutDraft, withAtts], 's3'))
  const raw = JSON.parse(localStorage.getItem(KEY))
  assert.deepEqual(raw.sessions.map((s) => s.id), ['s1', 's2', 's3'], 'row order/count unchanged')
  assert.equal(raw.sessions[1].draftText, '', 'a session with no draft persists an explicit empty one')
  const loaded = mod.loadSessions()
  assert.equal(rowOf(loaded, 's1').draftText, DRAFT, 's1 draft intact')
  assert.equal(rowOf(loaded, 's2').draftText, '', 's2 has no draft')
  assert.equal(rowOf(loaded, 's3').draftText, 'keep me', 's3 draft intact')
  assert.deepEqual(rowOf(loaded, 's3').draftAttachments.map((a) => a.id), ['a1'], 'attachment semantics did not change')
  assert.equal(rowOf(loaded, 's1').title, 'title-s1', 'title untouched')
  assert.deepEqual(rowOf(loaded, 's1').mounts, { kb: ['kb1'] }, 'mounts untouched')
  assert.equal(rowOf(loaded, 's1').pinned, true, 'pinned untouched')
  assert.deepEqual(rowOf(loaded, 's1').modelOverride, { providerId: 'p', modelId: 'm' }, 'modelOverride untouched')
  assert.equal(loaded.activeSessionId, 's3', 'active session untouched')
  assert.deepEqual(rowOf(loaded, 's1').messages, [], 'S1: still no messages in sessions[]')
})

check('explicit-pick contract holds: draftText is persisted, ephemerals still are not', () => {
  localStorage.clear()
  mod.saveSessions(mkStore([mkSession('s1', { draftText: DRAFT, activeArtifactId: 'a1', openedArtifactIds: ['a1'], workspaceTabOrder: [{ kind: 'artifact', id: 'a1' }], activeWorkspaceRoot: '/tmp/x' })]))
  const p = JSON.parse(localStorage.getItem(KEY))
  assert.equal(p.sessions[0].draftText, DRAFT, 'draft persisted')
  assert.equal(p.sessions[0].activeArtifactId, undefined, 'ephemeral activeArtifactId still stripped')
  assert.equal(p.sessions[0].openedArtifactIds, undefined, 'ephemeral openedArtifactIds still stripped')
  assert.equal(p.sessions[0].workspaceTabOrder, undefined, 'ephemeral workspaceTabOrder still stripped')
  assert.equal(p.sessions[0].activeWorkspaceRoot, undefined, 'ephemeral activeWorkspaceRoot still stripped')
})

check('__testOnly.toPersistedSession collapses a missing draft to "" (no undefined on the wire)', () => {
  const a = mod.__testOnly.toPersistedSession(mkSession('s1'))
  assert.equal(a.draftText, '', 'missing → empty string, same collapse shape as draftAttachments')
  const b = mod.__testOnly.toPersistedSession(mkSession('s1', { draftText: 'typed' }))
  assert.equal(b.draftText, 'typed', 'present → passed through')
})

// ── Documented limitation (F1b, de-scoped by fix-plan F1 item 2) ──
check('F1b limitation is real: a never-sent row (no disk identity) cannot carry a draft', () => {
  localStorage.clear()
  const hero = { id: 'h1', title: '新任务', createdAt: 1, updatedAt: 2, messages: [], artifacts: [], mounts: {}, draftAttachments: [], draftText: 'hero text not sent yet' }
  mod.saveSessions({ version: 1, activeSessionId: 'h1', sessions: [hero] })
  const raw = JSON.parse(localStorage.getItem(KEY))
  assert.equal(
    raw.sessions.find((s) => s.id === 'h1'),
    undefined,
    'toPersistedStore drops never-sent placeholders — so a hero draft without a session row is NOT restart-persistent in this wave (honest degradation, see F1.md §4)',
  )
})

// ── Shape guard: both write sites + the load backfill stay wired ──
// Comments are stripped first, so a pinned line cannot be "satisfied" by a comment
// that merely quotes it (found while running the Gate A negative control).
check('storage.ts writes draftText at BOTH persist sites and normalises on load (shape guard)', () => {
  const src = readFileSync(dir + 'storage.ts', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
  const pick = src.slice(src.indexOf('function toPersistedSession'), src.indexOf('function toPersistedStore'))
  assert.match(pick, /draftText: s\.draftText \?\? ''/, 'toPersistedSession must persist draftText (Gate A anchor)')
  const migStart = src.indexOf('const slim: PersistedStore')
  const migEnd = src.indexOf('localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(slim))', migStart)
  const mig = src.slice(migStart, migEnd)
  assert.match(mig, /draftText: \(s as Session\)\.draftText \?\? ''/, 'the shrink-migration reclaim write must carry draftText too')
  assert.match(src, /if \(s\.draftText == null\)/, 'loadSessions normalises a keyless legacy draft')
})

if (failures) { console.error(`\n${failures} failed`); process.exit(1) }
console.log('\nAll draftPersist selfchecks passed')
