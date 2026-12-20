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

// ══════════════════════════════════════════════════════════════════════════════
// QA-1029b wave 3 F — a SUBMITTED draft must not come back after a renderer reload
//
// Measured on macOS 3/3: send → composer empties → `Page.reload` → the composer is
// refilled with the text that was already sent and `_drafts` carries it again. The
// CLEAR is what does not survive. `send()` clears through `chipInput.clear()`, whose
// implicit `onTextChange('')` is the only thing that reaches `stashNow`, and the
// just-sent guard there (`sentDraftRef`) is keyed on the NON-empty sent text — so an
// empty write-back took the normal branch and re-stashed the just-sent chips /
// echoed them into `row.draftAttachments`, leaving a live draft for the session.
//
// `ChatComposer` is a React component (JSX + window.api + antd) and cannot run in
// node, so this half drives the REAL decision helper (`state/draftClear.ts`) through
// the same state machine `stashNow`/`persistDraft`/`send()` run — revisions, the two
// refs, the stash map — with every WRITE going through the real `storage.ts`. The
// reload half is therefore real code (`saveSessions` → `loadSessions` → the row the
// restore effect reads), and the composer half is pinned structurally onto the lines
// that call the helper (same pattern as `layout/settingsEscape.selfcheck.mjs`).
// ══════════════════════════════════════════════════════════════════════════════
const { draftClearedAfterSend } = await import('./draftClear.ts')

const SENT = 'QA1029B-SENT 已发送串\nsecond line'
// The composer's raw text: what the user typed, trailing newline included. `send()`
// submits `trimmed`; the pre-clear snapshots still hold this raw copy.
const RAW = SENT + '\n'
const CHIP = { id: 'chip-a1', name: 'sent.txt', relPath: 'uploads/sent.txt', size: 3 }

// ── the helper's truth table (pure, real code) ──
check('F2 helper: the send-clear guard matches ONLY the cleared (session, revision) and an empty or just-sent text', () => {
  const cleared = { sessionId: 's1', revision: 7 }
  const w = (sessionId, revision, text) => ({ sessionId, revision, text })
  assert.equal(draftClearedAfterSend(cleared, SENT, w('s1', 7, '')), true, 'the empty write chipInput.clear() produces is suppressed')
  assert.equal(draftClearedAfterSend(cleared, SENT, w('s1', 7, SENT)), true, 'a write-back still carrying the just-sent text is suppressed')
  assert.equal(draftClearedAfterSend(cleared, undefined, w('s1', 7, '')), true, 'an attachment-only send (no sent text) still suppresses the empty write')
  assert.equal(draftClearedAfterSend(cleared, SENT, w('s1', 7, 'typed after the send')), false, 'a real draft in the SAME revision is never swallowed')
  assert.equal(draftClearedAfterSend(cleared, SENT, w('s1', 8, '')), false, 'a newer revision (the user typed) is out of scope')
  assert.equal(draftClearedAfterSend(cleared, SENT, w('s2', 7, '')), false, 'another session is untouched')
  assert.equal(draftClearedAfterSend(null, SENT, w('s1', 7, '')), false, 'no record ⇒ no suppression (pre-send and after a rollback)')
  assert.equal(draftClearedAfterSend(undefined, undefined, w('s1', 0, 'x')), false, 'absent record fails open')
})

/**
 * Minimal mirror of the composer's draft state machine. `guard:false` is the PRE-FIX
 * behaviour (the early-return deleted) and exists only so the leg below can show the
 * defect it prevents — a gate that cannot go red is not a gate.
 */
function makeComposer(sid, { guard = true } = {}) {
  const store = mkStore([mkSession(sid, { draftText: '', draftAttachments: [] })], sid)
  const c = {
    store,
    text: '',
    revision: 0,
    sent: null,
    cleared: null,
    stash: new Map(),
    submittedRevision: -1,
    row() { return rowOf(c.store, sid) },
    // persistDraft: `atts === undefined` echoes the store snapshot, idsempotent write.
    persistDraft(text, atts) {
      const row = c.row()
      const attsChanged = atts !== undefined && atts !== row.draftAttachments
      if (!attsChanged && (row.draftText ?? '') === text) return
      row.draftText = text
      row.draftAttachments = atts ?? row.draftAttachments ?? []
    },
    stashNow(text, atts = []) {
      const sent = c.sent
      if (sent && sent.sessionId === sid && sent.text === text && sent.revision === c.revision) {
        c.stash.delete(sid)
        c.persistDraft('', undefined)
        return
      }
      if (
        guard &&
        draftClearedAfterSend(c.cleared, sent && sent.sessionId === sid ? sent.text : undefined, {
          sessionId: sid,
          revision: c.revision,
          text,
        })
      ) {
        c.stash.delete(sid)
        c.persistDraft('', undefined)
        return
      }
      if (text.trim() || atts.length) c.stash.set(sid, { text, attachments: atts })
      else c.stash.delete(sid)
      c.persistDraft(text, undefined)
    },
    type(text) { c.revision += 1; c.text = text; c.stashNow(text) },
    // send(): clear() (⇒ onTextChange('') ⇒ revision++ ⇒ stashNow('')) → record the
    // submission → persistDraft('', []) → record the CLEAR for that revision.
    send(atts = []) {
      const trimmed = c.text.trim()
      c.revision += 1
      c.text = ''
      c.stashNow('', [])
      c.submittedRevision = c.revision
      c.sent = { sessionId: sid, text: trimmed, revision: c.submittedRevision }
      c.stash.delete(sid)
      c.persistDraft('', [])
      c.cleared = { sessionId: sid, revision: c.submittedRevision }
    },
    /** The reload path: what the restore effect would find on boot. */
    reload() {
      localStorage.clear()
      mod.saveSessions(c.store)
      const loaded = mod.loadSessions()
      const row = rowOf(loaded, sid)
      return { draftText: row.draftText ?? '', draftAttachments: row.draftAttachments ?? [] }
    },
  }
  return c
}

check('F3 send → clear → late write-back → reload leaves NO draft for that session', () => {
  const c = makeComposer('s1')
  c.type(RAW)
  assert.equal(c.row().draftText, RAW, 'fixture premise: the typed text was persisted while it was a draft')
  c.send([CHIP])
  assert.deepEqual([c.row().draftText, c.row().draftAttachments.length], ['', 0], 'send() clears the store draft AND the sent chips')
  // The two write-backs that land after the run started. (1) `chipInput.clear()`'s
  // empty report with the pre-clear attachment snapshot still in `attachmentsRef` —
  // the sent-echo guard above is keyed on the NON-empty sent text, so it misses it.
  c.stashNow('', [CHIP])
  // (2) a cleanup holding the pre-clear TEXT snapshot: raw (trailing whitespace),
  // while `sent.text` is trimmed — text equality against the sent record misses this
  // too, and this is the copy that reached disk and refilled the composer.
  c.stashNow(RAW, [CHIP])
  assert.equal(c.stash.size, 0, 'the just-sent text/chips are not re-stashed as a draft')
  const after = c.reload()
  assert.equal(after.draftText, '', 'THE DEFECT: a reload must not refill the composer with the text that was already sent')
  assert.deepEqual(after.draftAttachments, [], 'and must not bring the already-sent file cards back either')
})

check('F3-control (NEGATIVE-CONTROL ANCHOR): without the guard the same sequence resurrects the draft', () => {
  // Same sequence with the early-return removed — the reported macOS symptom. If this
  // ever stops failing, F3 above has stopped being able to fail and is worthless.
  const c = makeComposer('s1', { guard: false })
  c.type(RAW)
  c.send([CHIP])
  c.stashNow('', [CHIP])
  c.stashNow(RAW, [CHIP])
  assert.equal(c.stash.size, 1, 'pre-fix: the late write-back re-stashes the session as a draft')
  const after = c.reload()
  assert.equal(after.draftText, RAW, 'pre-fix: a reload hands back the text that was already sent (the red F3 must catch)')
})

check('F4 the sent text itself never reaches the persisted row after the clear (same revision)', () => {
  // A write-back still carrying the sent text at the submitted revision: both guards
  // cover it, and the CLEARED record is what keeps it dead once the sent record is
  // retired by a rollback-free path (a newer run reusing the composer).
  const c = makeComposer('s1')
  c.type(SENT)
  c.send()
  c.stashNow(SENT, [])
  const after = c.reload()
  assert.equal(after.draftText, '', 'the reload finds no draft equal to the message that was sent')
})

check('F5 rollback (onSend resolves false) still restores the text as a draft', () => {
  const c = makeComposer('s1')
  c.type(SENT)
  c.send([CHIP])
  // Rollback branch: both records are retired, the text goes back into the box.
  c.sent = null
  c.cleared = null
  c.type(SENT)
  c.persistDraft(SENT, [CHIP])
  const after = c.reload()
  assert.equal(after.draftText, SENT, 'a rejected send must leave the text as an unsent draft')
  assert.deepEqual(after.draftAttachments.map((a) => a.id), [CHIP.id], 'and its chips')
})

check('F6 an UNSENT draft still survives a session switch + reload', () => {
  localStorage.clear()
  const store = mkStore(
    [mkSession('s1', { draftText: '', draftAttachments: [] }), mkSession('s2', { draftText: '', draftAttachments: [] })],
    's2',
  )
  // type in s2, switch to s1 (the switch cleanup flushes s2's own draft), then reload
  rowOf(store, 's2').draftText = DRAFT
  store.activeSessionId = 's1'
  mod.saveSessions(store)
  const loaded = mod.loadSessions()
  assert.equal(rowOf(loaded, 's2').draftText, DRAFT, 'the unsent draft of the left session is intact')
  assert.equal(rowOf(loaded, 's1').draftText, '', 'and the session that was switched to has none')
})

check('F7 a draft typed AFTER the send (new revision) is persisted normally', () => {
  const c = makeComposer('s1')
  c.type(SENT)
  c.send()
  c.type('next message, not sent')
  assert.equal(c.row().draftText, 'next message, not sent', 'the send-clear record must not swallow a newer revision')
  assert.equal(c.reload().draftText, 'next message, not sent', 'and it survives the reload')
})

// ── structural pins: the composer actually calls the helper, and un-clears it ──
check('F8 ChatComposer wires the send-clear guard (send sets it, stashNow honours it, both rollbacks drop it)', () => {
  const composer = readFileSync(dir + '../chat/ChatComposer.tsx', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
  const stashStart = composer.indexOf('const stashNow = useCallback')
  const stashBody = composer.slice(stashStart, composer.indexOf('const handleTextChange', stashStart))
  const sendStart = composer.indexOf('const send = useCallback')
  const sendBody = composer.slice(sendStart, composer.indexOf('const modelTaken', sendStart))
  assert.match(composer, /import \{ draftClearedAfterSend, type ClearedDraft \} from '\.\.\/state\/draftClear'/, 'the composer imports the pure helper')
  assert.match(composer, /const clearedDraftRef = useRef<ClearedDraft \| null>\(null\)/, 'the clear record is a ref, not state (no re-render per keystroke)')
  assert.match(stashBody, /const sent = sentDraftRef\.current/, 'fixture premise: the existing sent-echo guard is untouched (item 2: never weaken it)')
  assert.match(
    stashBody,
    /if \(\s*draftClearedAfterSend\([\s\S]{0,220}?\)\s*\{\s*composerStash\.delete\(sid\)\s*persistDraft\('', undefined, sid\)\s*return\s*\}/,
    'stashNow: the send-clear guard is called and returns early, dropping BOTH carriers',
  )
  assert.match(
    sendBody,
    /persistDraft\('', \[\], undefined, \[\]\)[\s\S]{0,600}?clearedDraftRef\.current = \{ sessionId: store\.activeSessionId, revision: submittedRevision \}/,
    "send(): the clear is recorded AFTER persistDraft('', [], undefined, []) for the revision that was sent",
  )
  assert.equal(
    (sendBody.match(/clearedDraftRef\.current = null/g) || []).length,
    2,
    'each rollback branch retires the clear record too, so a rejected send can still restore the text',
  )
})

if (failures) { console.error(`\n${failures} failed`); process.exit(1) }
console.log('\nAll draftPersist selfchecks passed')
