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

check('unset mode defaults to skip (跳过, user decision 2026-10-03)', () => {
  assert.deepEqual(mod.migratePermissionMode(null), { approvals: 'skip' })
  assert.deepEqual(mod.migratePermissionMode(undefined), { approvals: 'skip' })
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

if (failures) { console.error(`\n${failures} failed`); process.exit(1) }
console.log('\nAll storage selfchecks passed')
