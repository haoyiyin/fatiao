#!/usr/bin/env node
/**
 * hiddenTurnDurable selfcheck — issue #183 plan v2 §2/§3.3 (lane H4).
 *
 *   node --import tsx apps/desktop/src/main/agent/hiddenTurnDurable.selfcheck.mjs
 *
 * WHY THIS EXISTS (behaviour gate, not a source-text gate):
 * `hiddenUserTurn.selfcheck.mjs` reads source text. Source assertions are the
 * only thing that can pin "the wiring is still there", but they can ALSO be
 * satisfied by a comment (`getLeafId()` written in prose) or by dead code
 * (`if (false && entryId) send(...)`). Parent-side mutation #1 (`const entryId =
 * null as string | null`) and mutation #2 (`if (false && …)`) both stayed green,
 * i.e. the gate proved nothing. This file closes that hole by RUNNING the whole
 * durable chain end to end with the real modules:
 *
 *   real SessionManager (pi) → real leaf/entry ids
 *     → real appendUiEvent (the real writer, real session index, real jail)
 *       → real `session:loadTranscript` mapping (buildContextEntries +
 *         sessionEntryToContextMessages → entryIds)
 *         → real mapAgentMessages (transcript rows carry `entryId`)
 *           → real projectSessionView (`__entryId` join + hidden drop)
 *
 * Every intermediate value is printed, so a red line says WHICH step broke.
 * No electron, no stubs, no re-implementation of the contract.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const store = await import('../session/store.ts')
const layout = await import('../session/sessionLayout.ts')
const uiEvents = await import('../session/uiEvents.ts')
const { mapAgentMessages } = await import('../sessionIpc.ts')
const { projectSessionView } = await import('@fatiao/shared')
const { SessionManager, buildContextEntries, sessionEntryToContextMessages } = await import(
  '@earendil-works/pi-coding-agent'
)

let passed = 0
let failed = 0
function check(cond, label, detail) {
  if (cond) {
    passed++
    console.log(`PASS: ${label}`)
  } else {
    failed++
    console.error(`FAIL: ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const TRIGGER = 'TRIGGER GOAL 整理这份周报（自动化定时任务）'
const ASSISTANT_1 = '发现 3 个新产物'
const USER_2 = '帮我改一下'
const ASSISTANT_2 = '好'
const SESSION_ID = 'hidden-durable-probe'
const now = () => Date.now()

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-hidden-durable-'))
let resultOk = false
try {
  // ── 1. real session index entry + real transcripts dir ──────────────────
  store.setSessionsDataRoot(dataRoot)
  const ensured = store.ensureSessionDir(SESSION_ID, TRIGGER)
  const sessionAbs = store.resolveSessionAbsolutePath(SESSION_ID)
  check(!!sessionAbs && ensured.absolutePath === sessionAbs, '[1] real store index entry resolves', String(sessionAbs))
  const transcriptDir = layout.ensureTranscriptDir(ensured.absolutePath)
  check(true, '[1] transcripts dir', transcriptDir)

  // ── 2. real pi session, real entry ids ──────────────────────────────────
  const sm = SessionManager.create(ensured.absolutePath, transcriptDir)
  sm.appendMessage({ role: 'user', content: TRIGGER, timestamp: now() })
  const hiddenEntry = sm.getLeafId()
  check(typeof hiddenEntry === 'string' && hiddenEntry.length > 0, '[2] trigger user entry has a pi entry id', String(hiddenEntry))
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: ASSISTANT_1 }], timestamp: now() })
  sm.appendMessage({ role: 'user', content: USER_2, timestamp: now() })
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: ASSISTANT_2 }], timestamp: now() })
  check(true, '[2] session file', String(sm.getSessionFile()))

  // ── 3. real writer: the durable marker piSession/workerHost write ───────
  const written = uiEvents.appendUiEvent(SESSION_ID, 'msg', hiddenEntry, { __entryId: hiddenEntry, hidden: true })
  check(written.ok === true, '[3] appendUiEvent wrote the hidden-turn ui-event', JSON.stringify(written))
  const readBack = uiEvents.readUiEvents(SESSION_ID)
  console.log(`     ui-events: ${JSON.stringify(readBack.events)}`)
  check(
    readBack.events.length === 1 &&
      readBack.events[0].id === hiddenEntry &&
      readBack.events[0].d.__entryId === hiddenEntry &&
      readBack.events[0].d.hidden === true,
    '[3] the ui-event on disk carries __entryId === id and hidden === true',
    JSON.stringify(readBack.events),
  )

  // ── 4. replay the session:loadTranscript entry-id mapping, for real ─────
  const infos = await SessionManager.list(ensured.absolutePath, transcriptDir)
  check(infos.length === 1, '[4] exactly one transcript on disk (opened from disk, not the live manager)', String(infos.length))
  const reopened = SessionManager.open(infos[0].path, transcriptDir, ensured.absolutePath)
  const ctx = reopened.buildSessionContext()
  const entries = reopened.getEntries()
  const byId = new Map(entries.map((e) => [e.id, e]))
  const entryIds = []
  for (const entry of buildContextEntries(entries, reopened.getLeafId(), byId)) {
    const n = sessionEntryToContextMessages(entry).length
    for (let i = 0; i < n; i++) entryIds.push(entry.id)
  }
  console.log(`     ctx.messages: ${ctx.messages.length} (${ctx.messages.map((m) => m.role).join(',')})`)
  console.log(`     entryIds: ${JSON.stringify(entryIds)}`)
  check(entryIds.length === ctx.messages.length, '[4] entryIds is 1:1 with ctx.messages', `${entryIds.length} vs ${ctx.messages.length}`)
  check(entryIds[0] === hiddenEntry, '[4] the trigger turn keeps its entry id across the disk round-trip', `${entryIds[0]} vs ${hiddenEntry}`)

  // ── 5. real projection into transcript rows ─────────────────────────────
  const rows = mapAgentMessages(ctx.messages, entryIds)
  console.log(`     rows: ${JSON.stringify(rows.map((r) => [r.role, r.entryId, r.content]))}`)
  check(rows.length === 4, '[5] four transcript rows', String(rows.length))
  check(rows[0]?.entryId === hiddenEntry, '[5] the trigger row carries its entryId', String(rows[0]?.entryId))
  check(
    rows.every((r) => typeof r.entryId === 'string' && r.entryId.length > 0),
    '[5] every row carries an entryId (no undefined keys)',
    JSON.stringify(rows.map((r) => r.entryId)),
  )

  // ── 6. real projection, with the patch ⇒ trigger row is gone ────────────
  const projected = projectSessionView({ transcript: rows, uiEvents: readBack.events })
  const texts = projected.messages.map((m) => m.content)
  console.log(`     projected: ${JSON.stringify(texts)}`)
  check(!texts.some((t) => t.includes('TRIGGER GOAL')), '[6] TRIGGER GOAL is NOT rendered (durable hide works)', JSON.stringify(texts))
  check(texts.some((t) => t.includes(ASSISTANT_1)), '[6] assistant output of the trigger run IS rendered', JSON.stringify(texts))
  check(texts.some((t) => t.includes(USER_2)), '[6] the next real user turn IS rendered', JSON.stringify(texts))
  check(texts.some((t) => t.includes(ASSISTANT_2)), '[6] the next assistant turn IS rendered', JSON.stringify(texts))

  // ── 7. negative control: no ui-events ⇒ the trigger row is visible ──────
  const noPatch = projectSessionView({ transcript: rows, uiEvents: [] })
  const noPatchTexts = noPatch.messages.map((m) => m.content)
  check(
    noPatchTexts.some((t) => t.includes('TRIGGER GOAL')),
    '[7] negative control: without the ui-event the trigger row IS rendered (the drop is the patch, not the projection)',
    JSON.stringify(noPatchTexts),
  )

  // ── 8. negative control: patch on another entry id must not hit ────────
  const otherEntry = entryIds[2]
  const misKeyed = projectSessionView({
    transcript: rows,
    uiEvents: [{ ...readBack.events[0], id: otherEntry, d: { __entryId: otherEntry, hidden: true } }],
  })
  const misKeyedTexts = misKeyed.messages.map((m) => m.content)
  check(
    misKeyedTexts.some((t) => t.includes('TRIGGER GOAL')),
    '[8] negative control: a patch keyed to another entry id does not hide the trigger row',
    JSON.stringify(misKeyedTexts),
  )
  check(
    !misKeyedTexts.some((t) => t.includes(USER_2)),
    '[8] ...and it DOES hide the row it actually names (proves the join is id-exact, not "hide any user row")',
    JSON.stringify(misKeyedTexts),
  )

  resultOk = failed === 0
} catch (err) {
  failed++
  console.error(`FAIL: gate threw — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
} finally {
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    /* tmp hygiene is best-effort */
  }
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (!resultOk) process.exit(1)
