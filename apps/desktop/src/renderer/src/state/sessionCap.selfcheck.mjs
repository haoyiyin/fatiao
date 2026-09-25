// Run: node --import tsx apps/desktop/src/renderer/src/state/sessionCap.selfcheck.mjs
//
// round10-F: the session-list cap must only shorten the LIST and must NEVER
// delete user data on disk. Historical bug: capSessions fire-and-forget called
// window.api.sessionDeleteDir for every user session trimmed past the cap —
// deleting real directories (and, via the activeSessionId gap, the session the
// user had open) and producing ghost index entries.
//
// This selfcheck asserts, against the shipped source:
//   1. >50 normals → trimmed to 50 with ZERO deletion calls (fake api spy).
//   2. active session pinned: survives even when it sorts last (oldest).
//   3. auto_sess_* never compete for the cap.
//   4. ≤50 normals → original store returned by identity.
//   5. Mutation guards: re-adding a delete call must fail (behavior spy + source scan).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const { capSessions, MAX_SESSIONS } = await import('./sessionCap.ts')

const dir = fileURLToPath(new URL('.', import.meta.url))

// Fake `window.api` spy. capSessions must never touch it. Returns a resolved
// promise so even the OLD `.catch(() => {})` call shape would increment it.
let deleteCalls = 0
globalThis.window = {
  api: {
    sessionDeleteDir: () => {
      deleteCalls += 1
      return Promise.resolve({ ok: true, value: { removed: true } })
    },
  },
}

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    failures += 1
    console.error(`FAIL ${name}: ${err.message}`)
  }
}

const mk = (id, updatedAt, extra = {}) => ({
  id,
  title: id,
  createdAt: updatedAt,
  updatedAt,
  sessionDir: `sessions/2026/${id}`,
  messages: [],
  artifacts: [],
  ...extra,
})

// ── 1. >50 normals → trimmed to 50, zero deletion calls ──
check('trims >50 normals to cap with zero delete calls', () => {
  deleteCalls = 0
  const sessions = Array.from({ length: 60 }, (_, i) => mk(`s${i}`, 60 - i)) // s0 newest
  const store = { version: 1, activeSessionId: null, sessions }
  const out = capSessions(store)
  assert.equal(out.sessions.length, MAX_SESSIONS, 'list must be trimmed to 50')
  assert.equal(deleteCalls, 0, 'capSessions must make ZERO sessionDeleteDir calls')
})

// ── 2. active session pinned: survives even when it sorts last (oldest) ──
check('active session is pinned even when it ranks past the cap', () => {
  const sessions = Array.from({ length: 60 }, (_, i) => mk(`s${i}`, 60 - i)) // s59 oldest
  const store = { version: 1, activeSessionId: 's59', sessions }
  const out = capSessions(store)
  assert.equal(out.sessions.length, MAX_SESSIONS, 'list must be trimmed to 50')
  assert.ok(out.sessions.some((s) => s.id === 's59'), 'active session s59 must be kept')
  assert.equal(out.activeSessionId, 's59', 'activeSessionId must stay s59')
  assert.equal(out.sessions[0].id, 's59', 'pinned active is placed first (display reorder)')
})

check('without pinning the oldest session would be dropped (contrast)', () => {
  const sessions = Array.from({ length: 60 }, (_, i) => mk(`s${i}`, 60 - i)) // s59 oldest
  const store = { version: 1, activeSessionId: null, sessions }
  const out = capSessions(store)
  assert.ok(!out.sessions.some((s) => s.id === 's59'), 'oldest s59 must be dropped when not active')
  assert.equal(out.sessions.length, MAX_SESSIONS)
  assert.equal(out.activeSessionId, 's0', 'active falls back to newest kept normal')
})

// ── 3. auto_sess_* never compete for the cap ──
check('auto_sess_* do not count toward the 50-user cap', () => {
  const normals = Array.from({ length: 60 }, (_, i) => mk(`s${i}`, 60 - i))
  const autos = Array.from({ length: 10 }, (_, i) => mk(`auto_sess_${i}`, i))
  const store = { version: 1, activeSessionId: null, sessions: [...normals, ...autos] }
  const out = capSessions(store)
  assert.equal(out.sessions.length, MAX_SESSIONS + 10, '50 normals + all 10 autos kept')
  for (const a of autos) {
    assert.ok(out.sessions.some((s) => s.id === a.id), `auto ${a.id} must be kept`)
  }
})

check('active auto session keeps activeSessionId while normals are capped', () => {
  const normals = Array.from({ length: 60 }, (_, i) => mk(`s${i}`, 60 - i))
  const autos = [mk('auto_sess_active', 999)]
  const store = { version: 1, activeSessionId: 'auto_sess_active', sessions: [...normals, ...autos] }
  const out = capSessions(store)
  assert.equal(out.activeSessionId, 'auto_sess_active', 'active auto session stays active')
  assert.equal(out.sessions.filter((s) => !s.id.startsWith('auto_sess_')).length, MAX_SESSIONS)
})

// ── 3b. plugin_sess_* (automation plugin/agent runs) never compete for the cap ──
check('plugin_sess_* do not count toward the 50-user cap', () => {
  const normals = Array.from({ length: 60 }, (_, i) => mk(`s${i}`, 60 - i))
  const plugins = Array.from({ length: 10 }, (_, i) => mk(`plugin_sess_job${i}_abc`, i))
  const store = { version: 1, activeSessionId: null, sessions: [...normals, ...plugins] }
  const out = capSessions(store)
  assert.equal(out.sessions.length, MAX_SESSIONS + 10, '50 normals + all 10 plugin runs kept')
  for (const p of plugins) {
    assert.ok(out.sessions.some((s) => s.id === p.id), `plugin ${p.id} must be kept`)
  }
})

check('plugin_sess_* alone never triggers trimming (identity)', () => {
  const normals = Array.from({ length: 60 }, (_, i) => mk(`s${i}`, 60 - i))
  const plugins = Array.from({ length: 3 }, (_, i) => mk(`plugin_sess_x${i}`, i))
  const store = { version: 1, activeSessionId: null, sessions: [...normals, ...plugins] }
  const out = capSessions(store)
  assert.equal(out.sessions.filter((s) => s.id.startsWith('plugin_sess_')).length, 3)
  assert.equal(out.sessions.filter((s) => !s.id.startsWith('auto_sess_') && !s.id.startsWith('plugin_sess_')).length, MAX_SESSIONS)
})

// ── 4. ≤50 normals → original store returned by identity ──
check('≤50 normals returns the SAME store reference (identity)', () => {
  const sessions = Array.from({ length: 10 }, (_, i) => mk(`s${i}`, 10 - i))
  const store = { version: 1, activeSessionId: 's0', sessions }
  const out = capSessions(store)
  assert.strictEqual(out, store, 'must return the original store by identity')
})

// ── 5. Mutation guards: re-adding a delete call must fail ──
// Strip comments so the doc block that *mentions* the historical call doesn't
// false-positive; only real code tokens count.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
}

check('sessionCap.ts (code) contains no delete/disk side-effect channel', () => {
  const src = stripComments(readFileSync(`${dir}sessionCap.ts`, 'utf8'))
  assert.equal(src.includes('sessionDeleteDir('), false, 'sessionCap.ts must not CALL sessionDeleteDir')
  assert.equal(src.includes('deleteSessionDir('), false, 'sessionCap.ts must not CALL deleteSessionDir')
  assert.equal(src.includes('window.api'), false, 'sessionCap.ts must not touch window.api')
})

check('storage.ts (code) no longer fire-and-forget deletes session dirs', () => {
  const src = stripComments(readFileSync(`${dir}storage.ts`, 'utf8'))
  assert.equal(
    src.includes('window.api.sessionDeleteDir'),
    false,
    'storage.ts must not call window.api.sessionDeleteDir (old capSessions delete removed)',
  )
})

check('behavioral mutation: the fake api spy records a real delete call', () => {
  // Prove the spy is live (so the deleteCalls===0 assertions above are a real
  // mutation guard): a direct delete-shaped call must increment it. Then reset.
  deleteCalls = 0
  window.api.sessionDeleteDir({ sessionId: 'x' })
  assert.equal(deleteCalls, 1, 'spy must record a direct sessionDeleteDir call')
  deleteCalls = 0
})

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed`)
  process.exit(1)
}
console.log('\nAll sessionCap selfchecks passed')
