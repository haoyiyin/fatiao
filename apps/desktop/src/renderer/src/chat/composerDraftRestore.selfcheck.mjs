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
