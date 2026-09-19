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
const effectEnd = src.indexOf('}, [store.activeSessionId, dispatch, stashNow])', effectStart)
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

console.log('PASS composer draft restore is once-per-session')

// Regression (2026-09-19): the draft must be read from the RENDER-TIME store.
// NewTaskPage.handleAttach dispatches session/create + setDraftAttachments in one
// tick; reading storeRef.current here raced the ref mirror, so the chips were
// never inserted and send() — which trusts the DOM — silently dropped the
// attachment (and an attachment-only draft made Enter/send a no-op).
assert.match(
  effect,
  /store\.sessions\.find\(\(x\) => x\.id === sid\)/,
  'draft is read from the render-time store (not the storeRef mirror)',
)
assert.doesNotMatch(
  effect,
  /storeRef\.current\.sessions\.find\(/,
  'draft restore must not read storeRef.current.sessions (stale on the attach hand-off)',
)
console.log('composerDraftRestore.selfcheck: OK (incl. attach hand-off regression)')
