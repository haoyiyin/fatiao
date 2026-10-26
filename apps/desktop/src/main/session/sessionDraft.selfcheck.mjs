#!/usr/bin/env node
/**
 * sessionDraft.selfcheck.mjs — QA-1026 §1 (P0): clicking `+` must not create a
 * history row, and a `+` session must become exactly one titled row on the first
 * real message.
 *
 * Run: node apps/desktop/src/main/session/sessionDraft.selfcheck.mjs
 * (plain node — registerHooks + data-free relative '.ts' resolution; no electron)
 *
 * ── Why this file exists (root cause, proven, not re-litigated) ──
 * The todo pack's UI occupant calls hostCall('ensureSessionDir', {sessionId}) on
 * mount (resources/plugins/todo/todo-store.js:189 → src/main/pluginRuntime.ts:891
 * → store.ts ensureSessionDir with an EMPTY firstMessage), which mkdir'd a
 * sessions/<YYYYMMDDHHmmss>/ folder and appended an untitled index row. After a
 * reload those rows showed up as `New chat` history. Same shape in
 * subagent/backend.js:23, session/ingest.ts:241/300, session/uploadTarget.ts:28.
 *
 * ── What is asserted ──
 *  A. materialization vs history: `ensureSessionDir(id)` (no firstMessage) marks
 *     the new entry `draft: true`, and NO read surface shows it
 *     (listIndexEntries / isDraftSession / broadcast payload).
 *  B. the first real send clears the marker and leaves EXACTLY ONE titled entry
 *     that survives a data-root reload.
 *  C. steady-state convergence: sweepDraftSessions() removes a stale draft
 *     (row + folder) DURING a run, without tombstoning the id, and never touches
 *     a young draft, a draft with content, or a non-draft row.
 *  D. renderer: isHistoryRow / buildSidebarRows / computeAdoptEntries never
 *     surface a draft row (a draft must not re-enter history via folderName).
 *  E. wiring: sessionIpc's session:listIndex sweeps before answering, and every
 *     session:changed goes through the draft gate.
 *
 * ── Negative controls (each was run and watched go RED, then restored) ──
 *  store.ts      `newEntryFields` → `return {}`                     ⇒ A/B red
 *  store.ts      listIndexEntries filter drops `!it.draft`           ⇒ A red
 *  sessionAdopt  isHistoryRow clause `if (s.draft === true) return false` removed ⇒ D red
 *  sessionIpc.ts `sweepDraftSessions()` call removed                 ⇒ E red
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const store = await import('./store.ts')
const {
  setSessionsDataRoot,
  ensureSessionDir,
  listIndexEntries,
  sweepDraftSessions,
  pruneEmptySessions,
  isDraftSession,
  historyExtraFor,
  getSessionEntry,
  isSessionDeleted,
} = store

const RENDERER = '../../renderer/src/state/'
const { isHistoryRow, computeAdoptEntries, adoptEntryToOpen } = await import(RENDERER + 'sessionAdopt.ts')
const { buildSidebarRows } = await import(RENDERER + 'sidebarRows.ts')

let failures = 0
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('PASS ' + name)
  } catch (err) {
    failures++
    console.error('FAIL ' + name + ': ' + (err && err.message ? err.message : err))
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-sessiondraft-'))
const sessionsDir = join(dataRoot, 'sessions')
const rawIndex = () => {
  const fp = join(sessionsDir, 'index.json')
  if (!existsSync(fp)) return { version: 1, items: [], deleted: [] }
  return JSON.parse(readFileSync(fp, 'utf8'))
}
const rawItems = () => rawIndex().items
const rawEntry = (id) => rawItems().find((it) => it.sessionId === id) || null
const folderCount = () =>
  existsSync(sessionsDir)
    ? readdirSync(sessionsDir).filter((n) => n !== 'index.json' && n !== '.staging' && !n.startsWith('steam_autocloud')).length
    : 0
const folderExists = (rel) => existsSync(join(sessionsDir, ...String(rel).split(/[\\/]/)))
const backdate = (id, ms) => {
  const idx = rawIndex()
  const it = idx.items.find((x) => x.sessionId === id)
  if (it) it.createdAt = Date.now() - ms
  writeFileSync(join(sessionsDir, 'index.json'), JSON.stringify(idx, null, 2), 'utf8')
}

// ── ACCEPTANCE MODEL: a fresh data root, `+` clicked three times ──
// Clicking `+` only dispatches `session/create` in the renderer; the FOLDER is
// made by the todo pack's mount-time hostCall('ensureSessionDir', {sessionId})
// (proven root cause). So the honest model of one `+` here is exactly:
//   ensureSessionDir(<the new session id>)   // no firstMessage
// The acceptance's user-visible half is "ZERO history rows / zero `New chat`",
// and "one titled row after the first send, surviving a reload". The disk half
// ("zero index entries / zero folders") is measured below too — see the
// FALSE-PREMISE note in the report: the plan's own 改法 keeps the folder, so the
// raw file/disk counts grow for the grace window and then converge.
let plusIds = []
try {
  setSessionsDataRoot(dataRoot)

  check('A0 fresh data root starts with no entries and no folders', () => {
    // A truly fresh data root has no sessions/index.json at all (loadIndex()
    // returns an empty index for a missing file) — assert absence explicitly.
    assert.equal(existsSync(join(sessionsDir, 'index.json')), false, 'no index may exist yet')
    assert.equal(rawItems().length, 0, 'index must start empty')
    assert.equal(folderCount(), 0, 'no session folder may exist yet')
  })

  // ── A. three `+` clicks: materialized, never history ──
  plusIds = ['plus-1', 'plus-2', 'plus-3']
  for (const id of plusIds) ensureSessionDir(id)

  check('A1 each `+` materialization is stamped draft:true on disk', () => {
    for (const id of plusIds) {
      const e = rawEntry(id)
      assert.ok(e, `entry for ${id} must exist`)
      assert.equal(e.draft, true, `${id} must carry draft:true, got ${JSON.stringify(e)}`)
      assert.ok(!e.title, `${id} must not get a title`)
    }
  })
  check('A2 ZERO history entries after three `+` clicks', () => {
    assert.deepEqual(listIndexEntries(), [], 'listIndexEntries must hide every draft')
  })
  check('A3 the user-visible list (`rows`) is empty after three `+` clicks', () => {
    // Exactly what LeftSidebar renders: isHistoryRow over the store rows. A `+`
    // row has no sessionDir/folderName in the renderer store (main-chat boot
    // spec), so it is already filtered — and the draft gate keeps that true even
    // if a broadcast ever handed it disk identity.
    const storeRows = plusIds.map((id) => ({ id, updatedAt: 0, messages: [], sessionDir: null, folderName: null }))
    const { rows } = buildSidebarRows(storeRows, {})
    assert.equal(rows.length, 0, 'no `+` row may reach the sidebar')
  })
  check('A4 a draft is reported as a draft (broadcast gate input)', () => {
    for (const id of plusIds) assert.equal(isDraftSession(id), true, `${id} must read as draft`)
  })
  check('A6 an inconsistent draft (marker + title) is STILL hidden from history', () => {
    // Belt-and-braces: the marker is authoritative. A legacy/hand-edited entry
    // that carries both a title and draft:true must not surface — otherwise the
    // "title or transcript" rule would let a draft row back into history.
    const inconsistent = 'plus-inconsistent'
    ensureSessionDir(inconsistent)
    const idx = rawIndex()
    const it = idx.items.find((x) => x.sessionId === inconsistent)
    it.title = 'stale title'
    writeFileSync(join(sessionsDir, 'index.json'), JSON.stringify(idx, null, 2), 'utf8')
    const visible = new Set(listIndexEntries().map((e) => e.sessionId))
    assert.equal(visible.has(inconsistent), false, 'a draft marker always wins over a title')
    const d2 = buildSidebarRows([{ id: inconsistent, updatedAt: 1, messages: [], sessionDir: 'x/y', folderName: 'y', draft: true }], {})
    assert.equal(d2.rows.length, 0, 'and the sidebar agrees')
  })
  check('A5 a draft broadcast may not carry relativeDir/title (no live row)', () => {
    const stripped = historyExtraFor(true, false, { relativeDir: '20260101/120000', title: 'x' })
    assert.equal(stripped, undefined, 'history-shaped fields must be stripped for a draft')
    const kept = historyExtraFor(true, false, { relativeDir: '20260101/120000', permissionMode: { approvals: 'skip' } })
    assert.deepEqual(kept, { permissionMode: { approvals: 'skip' } }, 'permissionMode is live state, not history')
    const passthrough = { relativeDir: '20260101/120000', title: 'real run' }
    assert.deepEqual(historyExtraFor(false, false, passthrough), passthrough, 'a non-draft entry keeps its payload')
    assert.deepEqual(historyExtraFor(true, true, passthrough), passthrough, 'a delete broadcast is never rewritten')
    assert.equal(historyExtraFor(true, false, undefined), undefined)
  })

  // ── B. the first real send: exactly ONE titled entry, survives a reload ──
  const sentId = plusIds[1]
  ensureSessionDir(sentId, '帮我看一下这个报错')
  check('B1 the first send clears the draft marker', () => {
    const e = rawEntry(sentId)
    assert.ok(e, 'entry must still exist')
    assert.equal('draft' in e, false, `draft must be DELETED (not false), got ${JSON.stringify(e)}`)
    assert.equal(e.title, '帮我看一下这个报错', 'title stamped by the first send')
    assert.equal(typeof e.firstMessageAt, 'number', 'firstMessageAt stamped by the first send')
  })
  check('B2 exactly ONE titled entry becomes visible', () => {
    const rows = listIndexEntries()
    assert.equal(rows.length, 1, `expected exactly one visible entry, got ${JSON.stringify(rows)}`)
    assert.equal(rows[0].sessionId, sentId)
    assert.equal(rows[0].title, '帮我看一下这个报错')
  })
  check('B3 the two untouched `+` sessions stay invisible', () => {
    const visible = new Set(listIndexEntries().map((e) => e.sessionId))
    for (const id of plusIds) {
      if (id === sentId) continue
      assert.equal(visible.has(id), false, `${id} never sent — must stay hidden`)
    }
  })
  check('B4 the titled entry survives a reload (fresh setSessionsDataRoot)', () => {
    // A reload = new process boot on the same data root: exactly this call.
    const dropped = setSessionsDataRoot(dataRoot)
    assert.ok(Array.isArray(dropped))
    const rows = listIndexEntries()
    assert.equal(rows.length, 1, `after reload exactly one entry, got ${JSON.stringify(rows.map((r) => r.title))}`)
    assert.equal(rows[0].title, '帮我看一下这个报错', 'the title must survive the reload')
    assert.equal(rows[0].draft, undefined, 'the reload must not resurrect the draft marker')
  })
  check('B5 a later send never loses the first title', () => {
    ensureSessionDir(sentId, '第二条消息')
    assert.equal(rawEntry(sentId).title, '帮我看一下这个报错', 'the title is write-once')
    assert.equal(listIndexEntries().length, 1)
  })

  // ── C. steady-state sweep (the plan's step 3) ──
  check('C1 a YOUNG draft survives the sweep (the composer may be typing)', () => {
    const young = 'plus-young'
    ensureSessionDir(young)
    const r = sweepDraftSessions()
    assert.equal(r.pruned.includes(young), false, 'a fresh draft must not be swept')
    assert.ok(folderExists(rawEntry(young).relativeDir), 'its folder must still be there')
  })
  check('C2 a STALE draft is swept (row + folder) without a restart', () => {
    const stale = plusIds[0]
    const rel = rawEntry(stale).relativeDir
    backdate(stale, 30 * 60 * 1000)
    const r = sweepDraftSessions()
    assert.ok(r.pruned.includes(stale), `must report ${stale}, got ${JSON.stringify(r.pruned)}`)
    assert.equal(rawEntry(stale), null, 'the index row must be gone')
    assert.equal(folderExists(rel), false, 'the session folder must be gone')
  })
  check('C3 a swept draft is NOT tombstoned (same id stays usable)', () => {
    // Tombstoning is the USER-delete contract ("delete is final"). A draft was
    // never a user session; tombstoning it would make the next send under the
    // same id allocate a FRESH id and strand the composer's row.
    const stale = plusIds[0]
    assert.equal(isSessionDeleted(stale), false, `${stale} must not be tombstoned`)
    const again = ensureSessionDir(stale, '这次真的发了')
    assert.equal(again.sessionId, stale, 'ensureSessionDir must reuse the id, not allocate a new one')
    assert.equal(again.recreated, false, 'a swept draft is not a tombstone resurrection')
    assert.equal(rawEntry(stale).title, '这次真的发了')
    assert.equal('draft' in rawEntry(stale), false)
  })
  check('C4 a stale draft holding real content is kept', () => {
    const withContent = plusIds[2]
    const abs = ensureSessionDir(withContent).absolutePath
    writeFileSync(join(abs, 'draft-notes.md'), 'user content', 'utf8')
    backdate(withContent, 30 * 60 * 1000)
    const r = sweepDraftSessions()
    assert.equal(r.pruned.includes(withContent), false, 'a folder with real content must never be swept')
    assert.ok(folderExists(rawEntry(withContent).relativeDir))
  })
  check('C5 the sweep never touches a non-draft row (boot hygiene owns those)', () => {
    const untitled = 'plain-untitled-no-title'
    ensureSessionDir(untitled) // draft…
    // …now strip the marker by hand to model a legacy/pre-fix untitled entry.
    const idx = rawIndex()
    const it = idx.items.find((x) => x.sessionId === untitled)
    delete it.draft
    it.createdAt = Date.now() - 30 * 60 * 1000
    writeFileSync(join(sessionsDir, 'index.json'), JSON.stringify(idx, null, 2), 'utf8')
    const r = sweepDraftSessions()
    assert.equal(r.pruned.includes(untitled), false, 'sweepDraftSessions must only consider draft rows')
    assert.ok(rawEntry(untitled), 'the non-draft row must survive')
    // …and the boot path still owns it (unchanged semantics).
    const boot = pruneEmptySessions()
    assert.ok(boot.pruned.includes(untitled), 'pruneEmptySessions still drops never-sent non-draft rows')
    assert.deepEqual(rawIndex().deleted, [untitled], 'and it still tombstones them (delete-finality untouched)')
  })
  check('C6 a ghost draft row (folder already gone) is dropped from the index', () => {
    const ghost = 'plus-ghost'
    const abs = ensureSessionDir(ghost).absolutePath
    backdate(ghost, 30 * 60 * 1000)
    rmSync(abs, { recursive: true, force: true })
    const r = sweepDraftSessions()
    assert.ok(r.pruned.includes(ghost), 'a draft whose folder vanished must be dropped')
    assert.equal(rawEntry(ghost), null)
    assert.equal(isSessionDeleted(ghost), false, 'still no tombstone')
  })
  check('C7 the sweep is idempotent', () => {
    const before = rawItems().length
    assert.deepEqual(sweepDraftSessions().pruned, [], 'a second pass has nothing to do')
    assert.equal(rawItems().length, before)
  })

  // ── D. renderer surfaces never show a draft ──
  check('D1 isHistoryRow rejects a draft even with disk identity and messages', () => {
    assert.equal(isHistoryRow({ draft: true, sessionDir: '20260101/120000', folderName: '120000' }), false)
    assert.equal(isHistoryRow({ draft: true, messages: [{ id: 'm' }] }), false)
    assert.equal(isHistoryRow({ draft: null, sessionDir: '20260101/120000' }), true, 'null is not a draft')
    assert.equal(isHistoryRow({ sessionDir: '20260101/120000' }), true, 'a real session stays history')
  })
  check('D2 buildSidebarRows drops a draft row that HAS a folderName', () => {
    // The exact regression path: a draft that somehow carries dsk identity must
    // still not render as a `New chat` history row.
    const rows = [
      { id: 'draft-with-dir', updatedAt: 9, messages: [], sessionDir: '20260101/120000', folderName: '120000', draft: true },
      { id: 'real', updatedAt: 1, messages: [], sessionDir: '20260101/130000', folderName: '130000' },
    ]
    const built = buildSidebarRows(rows, {})
    assert.deepEqual(built.rows.map((r) => r.id), ['real'], `draft must not render, got ${JSON.stringify(built.rows.map((r) => r.id))}`)
  })
  check('D3 computeAdoptEntries skips draft index entries', () => {
    const entries = [
      { sessionId: 'd1', relativeDir: '20260101/120000', folderName: '120000', draft: true },
      { sessionId: 'r1', relativeDir: '20260101/130000', folderName: '130000', title: 'real' },
    ]
    const adopted = computeAdoptEntries(new Set(), entries, new Set())
    assert.deepEqual(adopted.map((e) => e.sessionId), ['r1'], `adopt must skip drafts, got ${JSON.stringify(adopted.map((e) => e.sessionId))}`)
  })
  check('D4 an adopted titled entry still maps to its title', () => {
    const open = adoptEntryToOpen({ sessionId: 'r1', folderName: '130000', title: 'real' })
    assert.equal(open.title, 'real')
  })

  // ── E. wiring (source-level: the pieces that cannot run in plain node) ──
  const ipcSrc = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')
  check('E1 session:listIndex sweeps draft entries before answering', () => {
    const from = ipcSrc.indexOf("ipcMain.handle('session:listIndex'")
    assert.ok(from > -1, 'session:listIndex handler must exist')
    const body = ipcSrc.slice(from, ipcSrc.indexOf('ipcMain.handle(', from + 10))
    const sweepAt = body.indexOf('sweepDraftSessions()')
    const returnAt = body.indexOf('listIndexEntries()')
    assert.ok(sweepAt > -1, 'the handler must call sweepDraftSessions()')
    assert.ok(returnAt > sweepAt, `sweep must run BEFORE listIndexEntries (sweep@${sweepAt} list@${returnAt})`)
    assert.ok(body.includes('catch'), 'hygiene must be wrapped so it can never fail the list call')
  })
  check('E2 every session:changed goes through the draft gate', () => {
    const from = ipcSrc.indexOf('export function broadcastSessionChanged(')
    assert.ok(from > -1, 'broadcastSessionChanged must exist')
    const body = ipcSrc.slice(from, ipcSrc.indexOf('\n}\n', from))
    assert.ok(body.includes('historyExtraFor(isDraftSession(sessionId)'), 'the draft decision must be applied at the send choke point')
    assert.ok(!/\.\.\.\(extra\?\.relativeDir/.test(body), 'the raw extra must not be spread straight into the payload')
  })
  check('E3 the ensureSessionDir first-send path clears the marker (backfillIndexTitle)', () => {
    const storeSrc = readFileSync(new URL('./store.ts', import.meta.url), 'utf8')
    const from = storeSrc.indexOf('function backfillIndexTitle(')
    const body = storeSrc.slice(from, storeSrc.indexOf('\n/**', from))
    assert.ok(/if \(!item\.title\)/.test(body), 'the title stays write-once')
    assert.ok(/delete item\.draft/.test(body), 'the draft marker must be deleted on the first real send')
  })
  check('E4 new entries are stamped by ONE helper (so both mkdir paths agree)', () => {
    const storeSrc = readFileSync(new URL('./store.ts', import.meta.url), 'utf8')
    assert.equal((storeSrc.match(/newEntryFields\(firstMessage\)/g) || []).length, 2, 'both append paths (plain + project-bound) must use it')
    assert.ok(!/\.\.\.titleFields\(firstMessage\)/.test(storeSrc), 'no append path may bypass the draft marker')
  })
} finally {
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(
  failures === 0
    ? `\nsessionDraft.selfcheck: ${passed} assertions passed (0 failed)`
    : `\nsessionDraft.selfcheck: ${passed} passed, ${failures} FAILED`,
)
process.exit(failures === 0 ? 0 : 1)
