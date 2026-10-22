// Run: node apps/desktop/src/renderer/src/chat/composerDraftRestore.selfcheck.mjs
//
// Contract (2026-09-17): the composer draft-restore effect must run ONCE per sessionId.
// `dispatch` is a fresh function on every SessionProvider render (SessionContext.tsx), so
// the effect re-runs on every store dispatch; an unguarded re-run calls
// chipInputRef.setText(stash.text) -> rebuildDom -> placeCaretEnd, which rebuilds the
// editable DOM and slams the caret to the end while the user edits (observed symptom:
// "cannot move the caret left/right with text in the composer").
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ChatComposer.tsx'), 'utf8')

const effectStart = src.indexOf('// Restore unsent text for THIS session')
assert.ok(effectStart > 0, 'draft-restore effect is discoverable in ChatComposer.tsx')
const effectEnd = src.indexOf('}, [store.activeSessionId, draftAttachCount, draftTextLength, dispatch, stashNow])', effectStart)
assert.ok(effectEnd > effectStart, 'draft-restore effect deps are discoverable')
const effect = src.slice(effectStart, effectEnd)

assert.match(effect, /restoredSidRef/, 'draft restore is guarded by a per-session ref')
assert.match(
  effect,
  /firstForSession\s*=\s*restoredSidRef\.current\s*!==\s*sid/,
  'guard compares the ref against the current sessionId',
)
assert.match(
  effect,
  /if \(firstForSession\) \{[\s\S]*setText\(stash\.text\)/,
  'setText(stash.text) only runs on the first restore for that session',
)
assert.match(
  effect,
  /return \(\) => \{\s*stashNow\(textRef\.current, attachmentsRef\.current\)/,
  'unmount/switch stash save still registered on every run (draft never leaks)',
)

// Issue #6: the hand-off draft must only be cleared once the chip input exists —
// clearing a draft the composer could not insert loses the attached files
// (observed: first 📎 left the composer empty until a second pick).
assert.match(
  effect,
  /const chipInput = chipInputRef\.current\s*\n\s*if \(chipInput && \(/,
  'hand-off consumption is gated on a mounted chip input before clearing the draft',
)
const guardIndex = effect.indexOf('const chipInput = chipInputRef.current')
const guardIf = effect.indexOf('if (chipInput && (', guardIndex)
assert.ok(guardIndex > 0 && guardIf > guardIndex, 'hand-off consumption is gated on a mounted chip input')
const clearIndex = effect.indexOf("type: 'session/setDraftAttachments', sessionId: sid, draftAttachments: []", guardIf)
assert.ok(clearIndex > guardIf, 'the clear dispatch lives INSIDE the chipInput-gated block (draft survives a null ref)')

// ── F1 / A11 (2026-10-14): the STORE draft is the restart carrier ─────────────────
// The clear above used to be `draftAttachments: [], draftText: ''`, i.e. consuming
// the hand-off also deleted the persisted text — so the text that had just been
// restored was dropped from the store and the NEXT restart lost it again (the exact
// reported defect: localStorage carried no draftText at all, and after a hand-off it
// carried an empty one). New invariant: consumption clears ONLY the attachments.
const clearStmtEnd = effect.indexOf('})', clearIndex)
assert.ok(clearStmtEnd > clearIndex, 'the hand-off clear dispatch statement is present')
const clearStmt = effect.slice(clearIndex, clearStmtEnd)
assert.ok(clearStmt.includes('draftAttachments: []'), 'hand-off attachments ARE consumed (cleared once inserted)')
assert.ok(
  !/draftText:\s*''/.test(clearStmt),
  'F1/A11: consuming the hand-off must NOT clear the persisted draftText (it is the restart carrier)',
)
// Parent hardening (QA11 acceptance): the text must be ECHOED THROUGH unchanged, not
// merely "not cleared" — a rewrite to any other value (e.g. a truncated copy, or a
// non-empty placeholder) loses the draft just as silently as the historical ''. The
// passthrough form ends the statement slice with the bare identifier `draftText`
// (the slice stops at the closing `})`).
assert.ok(
  /\bdraftText\s*$/.test(clearStmt),
  'F1/A11: the consumption clear must pass `draftText` THROUGH unchanged (bare identifier, not a rewrite)',
)
// And the dispatch stays gated on unconsumed attachments: the kept draftText makes
// the block "dirty" on every render, so an unconditional dispatch here (dispatch is
// a fresh function per render) would loop forever.
const clearGuardIdx = effect.lastIndexOf('if (', clearIndex)
assert.ok(
  /draft && draft\.length > 0/.test(effect.slice(clearGuardIdx, clearIndex)),
  'the attachments-clear dispatch is gated on unconsumed attachments (no dispatch loop)',
)
// Restore-from-store must apply exactly once: only into an empty composer, so the
// in-memory stash path above can never write the same draft twice. The busy-send
// echo guard (MAC-A4-02) is the second half of the same predicate: a draft that is
// byte-identical to the message just submitted must not be re-applied, or the
// composer looks un-sent and the next Enter enqueues a duplicate.
assert.ok(
  /if \(draftText && !echoOfJustSent && !isSendableText\(textRef\.current\)\) \{/.test(effect),
  'F1/A11: a draft restored from the store is applied only when the composer is empty (no double-apply)',
)
assert.ok(
  /draftText === sent\.text/.test(effect),
  'MAC-A4-02: the just-sent echo is matched by text, so a stale draft cannot repaint the composer',
)
// persistDraft echoes the store snapshot, so a live chip shows up as "draft" again —
// re-inserting it would duplicate the DOM chip.
assert.ok(
  effect.includes('const missing = (draft ?? []).filter((a) => !attachmentsRef.current.some((cur) => cur.id === a.id))'),
  'already-live attachments are never inserted twice',
)

// Write path: every stash site (keystroke / unmount / session-switch cleanup) must
// also push the text into the STORE — storage.ts only persists the store, the Map
// above dies with the process. Without this leg the F1 fix has no writer at all.
const persistStart = src.indexOf('const persistDraft = useCallback')
assert.ok(persistStart > 0, 'ChatComposer has a store-draft writer (A11 persistence)')
assert.ok(persistStart < effectStart, 'the writer lives outside the restore effect')
const persistBody = src.slice(persistStart, src.indexOf('const stashNow', persistStart))
assert.ok(persistBody.includes('draftText: text'), 'the writer dispatches the new draftText')
assert.ok(
  persistBody.includes('draftAttachments: nextAtts'),
  'the writer passes the current attachments through — draftAttachments is a REQUIRED action field assigned unconditionally by the reducer (SessionContext.tsx:912), so omitting it is a TS error and [] would wipe a pending hand-off',
)
assert.ok(
  persistBody.includes("if (!attsChanged && (row.draftText ?? '') === text) return"),
  'the writer is idempotent (no dispatch when the store already matches → no dispatch loop through the effect cleanup)',
)
const stashStart = src.indexOf('const stashNow = useCallback')
const stashBody = src.slice(stashStart, src.indexOf('const handleTextChange', stashStart))
assert.ok(stashBody.includes('persistDraft(text)'), 'stashNow (keystroke / unmount / session switch) flushes the persisted draft too')

// Send: the persisted mirror dies with the stash, or the sent text resurrects on the
// next restart.
const sendStart = src.indexOf('const send = useCallback')
const sendBody = src.slice(sendStart, src.indexOf('const modelTaken', sendStart))
assert.match(
  sendBody,
  /composerStash\.delete\(store\.activeSessionId\)[\s\S]{0,500}persistDraft\('', \[\]\)/,
  'send clears the persisted draftText alongside composerStash.delete',
)

console.log('PASS composer draft restore is once-per-session')

// Regression (2026-09-19): the draft must be read from the RENDER-TIME store.
// NewTaskPage.handleAttach dispatches session/create + setDraftAttachments in one
// tick; reading storeRef.current here raced the ref mirror, so the chips were
// never inserted and send() — which trusts the DOM — silently dropped the
// attachment (and an attachment-only draft made Enter/send a no-op).
assert.match(
  effect,
  /store\.sessions\.find\(\(x\) => x\.id === sid\)/,
  'hand-off draft is read from the render-time store (not the storeRef mirror)',
)
assert.doesNotMatch(
  effect,
  /storeRef\.current\.sessions\.find\(/,
  'draft restore must not read storeRef.current.sessions (stale on the attach hand-off)',
)
// The draft is written AFTER the upload resolves, so restoring it only on the
// first render of a sessionId (the stash guard) would always miss it → the chips
// never rendered and send() — which trusts the DOM — dropped the attachment.
// Text must be applied BEFORE chips: setText -> rebuildDom wipes inserted chips.
assert.match(effect, /draftSession\?\.draftText/, 'hand-off draft carries the typed text too')
const draftBlockIdx = effect.indexOf('draftSession?.draftText')
const setTextIdx = effect.indexOf('setText(draftText)', draftBlockIdx)
const chipInsertIdx = effect.indexOf('insertAttachment(a)', draftBlockIdx)
assert.ok(
  setTextIdx > -1 && chipInsertIdx > -1 && setTextIdx < chipInsertIdx,
  'draft text is applied BEFORE chips (setText rebuildDom would wipe them)',
)
assert.match(
  src.slice(effectEnd, effectEnd + 90),
  /draftAttachCount/,
  'draft restore reacts to the draft ARRIVING (not once per session)',
)
// Regression #2 (2026-09-19): NewTaskPage must NOT create the session before the
// upload resolves. session/create switches ChatPanel to ChatComposer, so doing it
// up front blanked the composer for the whole file-dialog + upload window (the
// typed text vanished, then reappeared once the draft finally landed).
const ntpSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'NewTaskPage.tsx'), 'utf8')
const attachStart = ntpSrc.indexOf('const handleAttach')
const attachEnd = ntpSrc.indexOf('const send = useCallback', attachStart)
const attachBody = attachStart > -1 && attachEnd > attachStart ? ntpSrc.slice(attachStart, attachEnd) : ''
const uploadIdx = (() => {
  // Accept both call shapes: direct `await window.api.uploadFiles(...)` and the
  // locale-threaded `const upload = window.api.uploadFiles as …; await upload({...})`.
  const direct = attachBody.indexOf('await window.api.uploadFiles')
  if (direct > -1) return direct
  return attachBody.indexOf('await upload({')
})()
const createIdx = attachBody.indexOf("type: 'session/create'")
assert.ok(
  uploadIdx > -1 && createIdx > uploadIdx,
  'session/create is dispatched only AFTER the upload resolves (text stays visible while the picker is open)',
)
// F1b (de-scoped by fix-plan F1 item 2): the hero page hands its text to the store
// ONLY when a session row already exists to carry it, because a row is what
// storage.ts persists. ChatPanel renders NewTaskPage precisely when
// activeSessionId === null, so a plain hero draft (no 📎 yet) still has no row and
// stays unpersisted across a restart — a documented limitation, not a silent gap.
// The guard is also what stops this writer from fighting the ChatComposer
// store-restore path (no double-apply, no stale resurrect after send).
const heroTextStart = ntpSrc.indexOf('const handleTextChange')
const heroTextBody = ntpSrc.slice(heroTextStart, ntpSrc.indexOf('── Plugin composer bridge', heroTextStart))
assert.ok(heroTextBody.includes('const sid = store.activeSessionId ?? pendingDraftSid'), 'hero draft is keyed on the existing session row / the reserved draft sid')
assert.ok(heroTextBody.includes('if (!row || (row.draftText ?? \'\') === v) return'), 'hero draft writes ONLY onto an existing row, and only when it changed')
assert.ok(heroTextBody.includes('draftAttachments: row.draftAttachments ?? []'), 'hero draft passes attachments through instead of wiping them')
// Regression: clearing the composer on send ALSO fires onAttachmentsChange([]),
// so the staged-copy drop must be suppressed for that synchronous window —
// otherwise the first send of a fresh session (no index entry yet, ensureDir runs
// afterwards) deleted the very files the message was about to reference.
for (const [label, fileSrc] of [
  ['ChatComposer', () => src],
  ['NewTaskPage', () => ntpSrc],
]) {
  const body = fileSrc()
  const clears = body.split('chipInputRef.current?.clear()').length - 1
  const wrapped =
    body.match(/\n\s*clearingForSendRef\.current = true\n\s*chipInputRef\.current\?\.clear\(\)\n\s*clearingForSendRef\.current = false/g)?.length ?? 0
  assert.ok(clears > 0, `${label}: expected at least one clear() call`)
  assert.equal(wrapped, clears, `${label}: every clear() must be wrapped by the send flag (${wrapped}/${clears})`)
  assert.match(
    body,
    /if \(!clearingForSendRef\.current\) \{\n\s*dropRemovedStaged\(/,
    `${label}: staged drop must be suppressed while sending`,
  )
}
// Regression: insertAttachment() silently skipped onAttachmentsChange, so the
// host's attachment state/ref never contained imperatively inserted chips —
// removing one produced an empty diff and the staged copy leaked (`name_1.ext`).
const chipSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'KbChipInput.tsx'), 'utf8')
const insertStart = chipSrc.indexOf('const insertAttachment = useCallback')
const insertEnd = chipSrc.indexOf('const setText = useCallback', insertStart)
const insertBody = insertStart > -1 && insertEnd > insertStart ? chipSrc.slice(insertStart, insertEnd) : ''
assert.ok(insertBody.length > 0, 'insertAttachment body found')
assert.match(
  insertBody,
  /onAttachmentsChangeRef\.current\?\.\(getAttachments\(root\)\)/,
  'insertAttachment must report the new attachment list (else removals produce no diff)',
)
const helperSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'dropStagedUpload.ts'), 'utf8')
assert.match(helperSrc, /window\.api\.dropStagedUpload\(/, 'helper calls the drop IPC')
assert.match(helperSrc, /startsWith\('uploads\/'\)/, 'helper only drops uploads/ copies')
assert.match(helperSrc, /if \(!sessionId\) return/, 'helper needs a session id')
console.log('composerDraftRestore.selfcheck: OK (incl. attach hand-off regression x4)')

// ── F1c (QA11 acceptance): the hero page's own restart carrier ────────────────────
// The hero (NewTaskPage) renders only when there is NO active session, so the
// per-session store draft has nothing to key on; the page must persist its unsent
// text under a dedicated localStorage key and clear it on send. Parent-added leg.
const heroStart = ntpSrc.indexOf('const HERO_DRAFT_KEY')
assert.ok(heroStart > 0, 'F1c: NewTaskPage declares a dedicated hero-draft key')
const heroKey = ntpSrc.slice(heroStart, ntpSrc.indexOf('\n', heroStart))
assert.ok(/'fatiao\.draft\.v1'/.test(heroKey), 'F1c: the key is fatiao.draft.v1')

const ntpChange = ntpSrc.indexOf('const handleTextChange')
const ntpChangeEnd = ntpSrc.indexOf('}, [store, dispatch])', ntpChange)
const ntpChangeBody = ntpSrc.slice(ntpChange, ntpChangeEnd)
// Anchor the GUARDED statement (start-of-line `if (` — a mutation that neuters the
// condition, e.g. `if (false && ...)`, no longer matches; a bare substring search
// would still pass on the mutated line).
assert.ok(
  /^\s{4,}if \(isSendableText\(v\)\) localStorage\.setItem\(HERO_DRAFT_KEY, v\)/m.test(ntpSrc) &&
    /^\s+else localStorage\.removeItem\(HERO_DRAFT_KEY\)/m.test(ntpSrc),
  'F1c: typing writes the hero draft, emptying it removes the key',
)

assert.ok(
  /chipInput\.setText\(saved\)/.test(ntpSrc) && /localStorage\.getItem\(HERO_DRAFT_KEY\)/.test(ntpSrc),
  'F1c: mount restores the saved hero draft into the composer',
)

const ntpClearCount = (ntpSrc.match(/localStorage\.removeItem\(HERO_DRAFT_KEY\)/g) || []).length
// Two clears now: the empty-draft write and the ONE send path (the hero chip row
// and with it handleChipSend were removed, so there is no second send path).
assert.ok(ntpClearCount >= 2, 'F1c: the key is cleared on send plus the empty-draft write')
assert.ok(
  // The clear must fire BEFORE `await onSubmit` (send admission), not after — a
  // post-await clear resurrects the draft when the app is killed mid-turn.
  /localStorage\.removeItem\(HERO_DRAFT_KEY\)[\s\S]{0,60}submittingRef\.current = true[\s\S]{0,500}await onSubmit/.test(ntpSrc) &&
    !/await onSubmit[\s\S]{0,200}localStorage\.removeItem\(HERO_DRAFT_KEY\)/.test(ntpSrc),
  'F1c: the send paths clear the key at send admission (pre-await), never post-turn',
)

console.log('PASS F1c hero draft carrier is wired (key + write + restore + send clear)')
