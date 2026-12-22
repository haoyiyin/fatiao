// S1 shrink — storage localStorage carries no messages (disk is SoR).
// Run: node --import tsx apps/desktop/src/renderer/src/state/storage.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('.', import.meta.url))

// Minimal localStorage mock (enough for storage.ts)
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

check('legacy approval ask migrates to auto reviewer mode', () => {
  assert.deepEqual(mod.migratePermissionMode({ approval: 'ask' }), { approvals: 'auto' })
})

check('unset mode defaults to auto (smart-gate auto approval)', () => {
  assert.deepEqual(mod.migratePermissionMode(null), { approvals: 'auto' })
  assert.deepEqual(mod.migratePermissionMode(undefined), { approvals: 'auto' })
})

check('explicit skip / full / never selections still migrate to skip', () => {
  assert.deepEqual(mod.migratePermissionMode({ approvals: 'skip' }), { approvals: 'skip' })
  assert.deepEqual(mod.migratePermissionMode('full'), { approvals: 'skip' })
  assert.deepEqual(mod.migratePermissionMode({ approval: 'never' }), { approvals: 'skip' })
})

const KEY = 'fatiao.sessions.v1'
const mkMsg = (id, content = 'hello world') => ({ id, role: 'user', content, createdAt: Date.now() })
const mkArt = (id) => ({ id, sessionId: 's1', createdAt: Date.now(), kind: 'tool-result', title: 't', summary: '', format: 'file' })
const mkSession = (id, msgs, arts = []) => ({ id, title: `title-${id}`, createdAt: 1000, updatedAt: 2000, messages: msgs, artifacts: arts, mounts: { kb: ['kb1'] }, draftAttachments: [], sessionDir: `20260101/${id}`, folderName: id })
const mkStore = (sessions, active = sessions[0]?.id ?? null) => ({ version: 1, activeSessionId: active, sessions })

// 1. Serialization never contains messages
check('save serializes no messages', () => {
  localStorage.clear()
  const s = mkStore([mkSession('s1', [mkMsg('m1', 'x'.repeat(500)), mkMsg('m2')]), mkSession('s2', [mkMsg('m3')])])
  mod.saveSessions(s)
  const raw = localStorage.getItem(KEY)
  assert.ok(raw, 'raw exists')
  const parsed = JSON.parse(raw)
  for (const sess of parsed.sessions) {
    assert.deepEqual(sess.messages, [], `session ${sess.id} must persist with empty messages`)
  }
  // S1/F4: sessions[].messages is always [] ; but F4 stores _lastPages tail (≤50) which may contain content.
  // String-level guard: sessions messages empty, tail allowed only via _lastPages.
  // raw may contain 'hello world' inside _lastPages — that is expected F4 cache.
  assert.equal(parsed.sessions[0].messages.length, 0, 'sessions[].messages must be [] even when _lastPages present')
  if (raw.includes('hello world')) {
    assert.ok(parsed._lastPages != null, 'content leak must be via _lastPages only')
  }
  // But identity/artifact/mounts survive
  assert.equal(parsed.sessions[0].title, 'title-s1')
  assert.deepEqual(parsed.sessions[0].mounts, { kb: ['kb1'] })
})

// 2. Migration drops old messages but keeps id/title/times
check('load migration drops old messages but keeps identity', () => {
  localStorage.clear()
  const legacy = { version: 1, activeSessionId: 's1', sessions: [{ id: 's1', title: 'keep-me', createdAt: 111, updatedAt: 222, messages: [mkMsg('m1', 'keep?'), mkMsg('m2')], artifacts: [mkArt('a1')], mounts: {}, draftAttachments: [] }] }
  localStorage.setItem(KEY, JSON.stringify(legacy))
  const loaded = mod.loadSessions()
  assert.ok(loaded, 'loaded not null')
  assert.equal(loaded.sessions[0].id, 's1')
  assert.equal(loaded.sessions[0].title, 'keep-me')
  assert.equal(loaded.sessions[0].createdAt, 111)
  assert.equal(loaded.sessions[0].updatedAt, 222)
  assert.deepEqual(loaded.sessions[0].messages, [], 'migration must drop messages')
  assert.equal(loaded.sessions[0].artifacts.length, 1, 'artifacts kept')
  // Must have rewritten slim form
  const raw2 = localStorage.getItem(KEY)
  const p2 = JSON.parse(raw2)
  assert.equal(p2._shrink, 1)
  assert.deepEqual(p2.sessions[0].messages, [])
})

// 3. Migration idempotent (double load doesn't lose identity)
check('migration idempotent', () => {
  localStorage.clear()
  const legacy = { version: 1, activeSessionId: 's1', sessions: [{ id: 's1', title: 't', createdAt: 1, updatedAt: 2, messages: [mkMsg('m1')], artifacts: [] }] }
  localStorage.setItem(KEY, JSON.stringify(legacy))
  const a = mod.loadSessions()
  const b = mod.loadSessions()
  assert.deepEqual(a.sessions[0].id, b.sessions[0].id)
  assert.deepEqual(a.sessions[0].title, b.sessions[0].title)
  assert.deepEqual(b.sessions[0].messages, [])
  const raw = JSON.parse(localStorage.getItem(KEY))
  assert.equal(raw._shrink, 1)
})

// 4. Empty / corrupt JSON doesn't crash and doesn't silently drop ids
check('empty and corrupt JSON not crash', () => {
  localStorage.clear()
  assert.equal(mod.loadSessions(), null, 'empty -> null')
  localStorage.setItem(KEY, 'not json {')
  const r = mod.loadSessions()
  assert.equal(r, null, 'corrupt -> null (no throw)')
  localStorage.setItem(KEY, JSON.stringify({ version: 1 }))
  assert.equal(mod.loadSessions(), null, 'missing sessions -> null')
  localStorage.setItem(KEY, JSON.stringify({ version: 1, sessions: 'bad' }))
  assert.equal(mod.loadSessions(), null)
})

// 5. save still caps artifacts (100) and doesn't persist ephemerals
check('save caps artifacts and strips ephermerals', () => {
  localStorage.clear()
  const arts = Array.from({ length: 150 }, (_, i) => mkArt(`a${i}`))
  const s = { id: 's1', title: 't', createdAt: 1, updatedAt: 2, messages: [mkMsg('m1')], artifacts: arts, mounts: {}, draftAttachments: [], sessionDir: '20260101/s1', folderName: 's1', activeArtifactId: 'a1', openedArtifactIds: ['a1'], pendingArtifactBinds: [{ ids: ['a1'] }] }
  mod.saveSessions({ version: 1, activeSessionId: 's1', sessions: [s] })
  const p = JSON.parse(localStorage.getItem(KEY))
  assert.equal(p.sessions[0].artifacts.length, 100, 'capped to 100')
  assert.equal(p.sessions[0].activeArtifactId, undefined, 'ephemeral stripped')
  assert.equal(p.sessions[0].openedArtifactIds, undefined)
  assert.equal(p.sessions[0].pendingArtifactBinds, undefined)
  assert.equal(p.sessions[0].running, false)
})

// 6. Mutation: putting messages back must make `save` produce message-bearing JSON -> fail
check('mutation: re-adding messages is guarded', () => {
  const src = readFileSync(dir + 'storage.ts', 'utf8')
  // Persisted shape must be `messages: []` literal (no `messages: s.messages` pass-through)
  // Allow the migration read path to still reference old messages length check.
  const withoutComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
  // There must be a `toPersistedSession`/`toPersistedStore` that forces empty messages.
  assert.ok(withoutComments.includes('messages: []'), 'storage.ts must persist empty messages array')
  // saveSessions must not pass through `capped` containing original messages directly without slimming.
  // Detect old shape: saveSessions body containing JSON.stringify(capped) where capped derived from stripSteeringPending(capMessages...) without toPersistedStore.
  // We keep it strict: saveSessions must call toPersistedStore.
  assert.ok(withoutComments.includes('toPersistedStore'), 'saveSessions must go through toPersistedStore (no raw capped)')
  // Runtime proof: after migration, a store with 200 msgs still persists empty
  localStorage.clear()
  const big = mkStore([mkSession('s1', Array.from({ length: 200 }, (_, i) => mkMsg(`m${i}`, 'x'.repeat(200))))])
  mod.saveSessions(big)
  const raw = JSON.parse(localStorage.getItem(KEY))
  assert.equal(raw.sessions[0].messages.length, 0, 'even 200 msgs must shrink to 0')
})

// 7. Source guard: save failure is loud (console.error present, not only console.warn)
check('save failure is loud (console.error)', () => {
  const src = readFileSync(dir + 'storage.ts', 'utf8')
  // saveSessions catch must contain console.error
  const saveBlock = src.slice(src.indexOf('export function saveSessions'))
  assert.ok(saveBlock.includes('console.error'), 'saveSessions failure must use console.error (not only warn)')
})

// 8. Never-sent placeholders (no disk identity) are not history → not persisted
check('never-sent placeholder is not persisted', () => {
  localStorage.clear()
  const placeholder = { id: 'p1', title: '新任务', createdAt: 1, updatedAt: 2, messages: [], artifacts: [], mounts: {}, draftAttachments: [] }
  const real = mkSession('s1', [], [])
  mod.saveSessions({ version: 1, activeSessionId: 'p1', sessions: [placeholder, real] })
  const p = JSON.parse(localStorage.getItem(KEY))
  assert.deepEqual(
    p.sessions.map((s) => s.id),
    ['s1'],
    'a session without sessionDir/folderName must not survive a restart',
  )
  assert.equal(p.activeSessionId, null, 'active pointing at a dropped placeholder falls back to null')
})

// 9. Issue #88: the persisted page cache must not resurrect the abandoned branch
// of an edit-and-rerun. Old/pre-fix pages heal via the CACHE_VERSION gate; a page
// produced by the current version is preserved; the edit point drops its own page.
check('poisoned page cache (pre-fix _cacheVersion) is dropped on load', () => {
  localStorage.clear()
  assert.equal(mod.CACHE_VERSION, 2, 'CACHE_VERSION must be bumped to heal already-poisoned caches')
  const poisoned = {
    version: 1,
    activeSessionId: 's1',
    _shrink: 1,
    _cacheVersion: 1, // written by the pre-fix build
    sessions: [mkSession('s1', [])],
    _lastPages: {
      s1: {
        messages: [mkMsg('old-1', '用 bash 运行: echo FF_E2E_OK'), mkMsg('old-2', '用 bash 运行: echo FF_E2E_EDITED')],
        hasMore: true,
        nextBeforeOffset: 10,
      },
    },
  }
  localStorage.setItem(KEY, JSON.stringify(poisoned))
  const loaded = mod.loadSessions()
  assert.ok(loaded, 'sessions still load')
  assert.deepEqual(loaded.sessions[0].messages, [], 'abandoned turn must not be rendered after reload')
})

check('healthy page cache at the current version is preserved in order', () => {
  localStorage.clear()
  const good = {
    version: 1,
    activeSessionId: 's1',
    _shrink: 1,
    _cacheVersion: mod.CACHE_VERSION,
    sessions: [mkSession('s1', [])],
    _lastPages: { s1: { messages: [mkMsg('m1', 'first'), mkMsg('m2', 'second')], hasMore: false, nextBeforeOffset: null } },
  }
  localStorage.setItem(KEY, JSON.stringify(good))
  const loaded = mod.loadSessions()
  assert.deepEqual(
    loaded.sessions[0].messages.map((m) => m.id),
    ['m1', 'm2'],
    'a healthy page must not be cleared (reverse of the poisoned case)',
  )
})

check('dropCachedPage drops only the edited session, keeps siblings + cursor', () => {
  localStorage.clear()
  const seed = {
    version: 1,
    activeSessionId: 's1',
    _shrink: 1,
    _cacheVersion: mod.CACHE_VERSION,
    sessions: [mkSession('s1', []), mkSession('s2', [])],
    _lastPages: {
      s1: { messages: [mkMsg('p1'), mkMsg('p2')], hasMore: true, nextBeforeOffset: 7 },
      s2: { messages: [mkMsg('k1'), mkMsg('k2')], hasMore: true, nextBeforeOffset: 3 },
    },
  }
  localStorage.setItem(KEY, JSON.stringify(seed))
  mod.dropCachedPage('s1')
  const raw = JSON.parse(localStorage.getItem(KEY))
  assert.equal(raw._lastPages.s1, undefined, 'edited session page removed immediately')
  assert.deepEqual(raw._lastPages.s2.messages.map((m) => m.id), ['k1', 'k2'], 'sibling rows keep order')
  assert.equal(raw._lastPages.s2.hasMore, true, 'sibling hasMore unchanged')
  assert.equal(raw._lastPages.s2.nextBeforeOffset, 3, 'sibling cursor unchanged')
  // loadSessions then serves only the untouched page
  const loaded = mod.loadSessions()
  assert.equal(loaded.sessions.find((s) => s.id === 's1').messages.length, 0)
  assert.deepEqual(
    loaded.sessions.find((s) => s.id === 's2').messages.map((m) => m.id),
    ['k1', 'k2'],
  )
})

check('dropCachedPage removes the whole _lastPages key when it was the last page', () => {
  localStorage.clear()
  localStorage.setItem(
    KEY,
    JSON.stringify({ version: 1, activeSessionId: 's1', _shrink: 1, _cacheVersion: mod.CACHE_VERSION, sessions: [mkSession('s1', [])], _lastPages: { s1: { messages: [mkMsg('p1')] } } }),
  )
  mod.dropCachedPage('s1')
  const raw = JSON.parse(localStorage.getItem(KEY))
  assert.equal(raw._lastPages, undefined)
  // absent session / absent key are no-ops, never throws
  mod.dropCachedPage('nope')
})

check('page cache pagination meta still reflects the 50-cap tail', () => {
  localStorage.clear()
  const msgs = Array.from({ length: 60 }, (_, i) => mkMsg(`m${i}`))
  mod.saveSessions(mkStore([mkSession('s1', msgs)]))
  const p = JSON.parse(localStorage.getItem(KEY))
  assert.equal(p._lastPages.s1.messages.length, 50, 'tail capped at LAST_PAGE_CAP')
  assert.equal(p._lastPages.s1.hasMore, true, 'hasMore stays true above the cap')
  assert.equal(p._lastPages.s1.nextBeforeOffset, 10, 'beforeOffset math unchanged')
})

// Shape guard: the invalidation must actually be wired at the edit point (a
// function without its call would leave the bug in place).
check('editAndRerun invalidates the page cache (shape guard)', () => {
  const hook = readFileSync(new URL('../hooks/useAgentBridge.ts', import.meta.url), 'utf8')
  assert.ok(hook.includes("import { dropCachedPage } from '../state/storage'"), 'storage import present in useAgentBridge')
  const cut = hook.indexOf("dispatch({ type: 'message/truncateAfter'")
  assert.ok(cut !== -1, 'truncateAfter dispatch present')
  assert.ok(hook.slice(cut, cut + 400).includes('dropCachedPage(sessionId)'), 'dropCachedPage called at the edit truncation point')
})

// 10. QA-1027 REWORK 2: `_draftActive` names the draft the composer is SHOWING at
// persist time — a rowless `+` placeholder typed AFTER a boot that adopted the main
// chat's draft included. Before the fix the pointer stayed on the adopted id
// (`withDraftTables` consulted `adoptedDraftId` first), so the next boot showed
// `ACCEPT_MAIN` and `ACCEPT_ORPHAN` was stranded in `_drafts` under a rowless id with
// no UI path back to it. Drives the REAL reducer + the REAL boot (createInitialState)
// so the assertion is about the composer, not about a hand-built payload.
const ORPHAN_KEY = 'f41c1ff8-1111-4222-8333-444455556666'
const { createInitialState, reducer } = await import('./SessionContext.tsx')
const rowOf = (store, id) => store.sessions.find((s) => s.id === id)
async function checkAsync(name, fn) {
  try { await fn(); console.log(`PASS ${name}`) } catch (e) { failures++; console.error(`FAIL ${name}: ${e.stack || e.message}`) }
}

await checkAsync('live `+` placeholder draft becomes _draftActive over the adopted main draft', async () => {
  localStorage.clear()
  mod.__testOnly.resetDraftCarry()
  // boot on an empty store → main chat row is the only composer
  let s = createInitialState()
  s = reducer(s, { type: 'session/setDraftAttachments', sessionId: 'main', draftAttachments: [], draftText: 'ACCEPT_MAIN' })
  mod.saveSessions(s)
  // reload: boot adopts the main draft → `adoptedDraftId` is now 'main' (the stale
  // pointer that used to win the precedence `find`)
  s = createInitialState()
  assert.equal(rowOf(s, 'main').draftText, 'ACCEPT_MAIN', 'fixture premise: boot adopted the main draft')
  // click `+` (LeftSidebar.handleNewSession) and type there
  s = reducer(s, { type: 'session/create', sessionId: ORPHAN_KEY })
  s = reducer(s, { type: 'session/setDraftAttachments', sessionId: ORPHAN_KEY, draftAttachments: [], draftText: 'ACCEPT_ORPHAN' })
  mod.saveSessions(s)
  const p = JSON.parse(localStorage.getItem(KEY))
  assert.equal(p._draftActive, ORPHAN_KEY, 'the pointer names the draft the composer is showing (the `+` placeholder)')
  assert.equal(p._drafts[ORPHAN_KEY], 'ACCEPT_ORPHAN', 'and that draft is still in the table')
  assert.equal(p._drafts.main, 'ACCEPT_MAIN', 'the displaced main draft is retained, not written away')
  // the next boot adopts it: the text last typed is the text on screen
  const boot = createInitialState()
  assert.equal(rowOf(boot, 'main').draftText, 'ACCEPT_ORPHAN', 'boot #2 shows the `+` draft, not the stale main one')
  // and the pointer does not flip-flop: one more write keeps naming the same draft
  mod.saveSessions(boot)
  const p2 = JSON.parse(localStorage.getItem(KEY))
  assert.equal(p2._draftActive, ORPHAN_KEY, 'the boot save keeps the same pointer (no flip-flop between the two entries)')
  assert.equal(p2._drafts.main, 'ACCEPT_MAIN', 'the main draft still survives the boot write')
})

await checkAsync('the adoption mirror does not steal the pointer (main row showing the adopted text)', () => {
  localStorage.clear()
  mod.__testOnly.resetDraftCarry()
  mod.carryDrafts({ main: 'MAIN_TEXT', [ORPHAN_KEY]: 'ORPHAN_TEXT' }, ORPHAN_KEY)
  // boot pasted ORPHAN_TEXT into the main chat row: that row is a MIRROR, not newer
  // typing, so the pointer must stay on the adopted id instead of following the row.
  const out = mod.__testOnly.toPersistedStore(
    mkStore([{ ...mkSession('main', []), sessionDir: null, folderName: null, draftText: 'ORPHAN_TEXT' }], 'main'),
  )
  assert.equal(out._draftActive, ORPHAN_KEY, 'the mirror row is exempt from the live-composer precedence')
  // reverse direction: real typing in the active row DOES move the pointer
  mod.__testOnly.resetDraftCarry()
  mod.carryDrafts({ main: 'MAIN_TEXT', [ORPHAN_KEY]: 'ORPHAN_TEXT' }, ORPHAN_KEY)
  const typed = mod.__testOnly.toPersistedStore(
    mkStore([{ ...mkSession('main', []), sessionDir: null, folderName: null, draftText: 'TYPED_AFTER_BOOT' }], 'main'),
  )
  assert.equal(typed._draftActive, 'main', 'newer typing in the live row wins over the boot adoption')
})

// 11. QA-1027 REWORK 3: the same precedence must hold for a PERSISTABLE active row.
// REWORK 2's `liveDraftId` still had the QA-1026 `!persistableIds.has(active)` guard,
// so after boot adopted a rowless `+` draft the user could type into `main` (which
// gains a folder at first send) and the pointer stayed on the dead placeholder: the
// next boot pasted the OLD placeholder text over the newer `main` text, which stayed
// unreachable in `_drafts`. Drives the REAL boot twice, so this is the composer's
// actual round trip, not a hand-built payload.
await checkAsync('typing in a PERSISTABLE active row moves the pointer off the adopted placeholder', async () => {
  localStorage.clear()
  mod.__testOnly.resetDraftCarry()
  // boot #1: type in a `+` placeholder, persist with the pointer on it
  let s = createInitialState()
  s = reducer(s, { type: 'session/create', sessionId: ORPHAN_KEY })
  s = reducer(s, { type: 'session/setDraftAttachments', sessionId: ORPHAN_KEY, draftAttachments: [], draftText: 'ACCEPT_ORPHAN' })
  mod.saveSessions(s)
  // boot #2: the placeholder draft is adopted into the main composer
  s = createInitialState()
  assert.equal(rowOf(s, 'main').draftText, 'ACCEPT_ORPHAN', 'fixture premise: boot #2 adopted the placeholder draft')
  // `main` becomes persistable (first send gives it a folder) and the user keeps typing
  s = reducer(s, { type: 'session/setDir', sessionId: 'main', sessionDir: '20260101/main', createdDate: 1000, folderName: 'main' })
  s = reducer(s, { type: 'session/setDraftAttachments', sessionId: 'main', draftAttachments: [], draftText: 'ACCEPT_NEWER' })
  mod.saveSessions(s)
  const p = JSON.parse(localStorage.getItem(KEY))
  assert.equal(p._draftActive, 'main', 'the persistable active row is what the composer is showing')
  assert.equal(p._drafts.main, 'ACCEPT_NEWER', 'the newer typing is in the table')
  assert.equal(p._drafts[ORPHAN_KEY], 'ACCEPT_ORPHAN', 'the placeholder draft is still retained, not written away')
  // boot #3: the newer text wins; the placeholder draft is not pasted back over it
  const boot2 = createInitialState()
  assert.equal(rowOf(boot2, 'main').draftText, 'ACCEPT_NEWER', 'boot #3 shows the newer main text, not the old placeholder text')
})

if (failures) { console.error(`\n${failures} failed`); process.exit(1) }
console.log('\nAll storage selfchecks passed')
