#!/usr/bin/env node
// Focus and timer regression guard for sidebar inline rename.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const file = join(dirname(fileURLToPath(import.meta.url)), 'LeftSidebar.tsx')
const src = readFileSync(file, 'utf8')
const focusSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'chat', 'composerFocus.ts'), 'utf8')
let failed = 0
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`)
  if (!ok) failed++
}

// #252: the session row is one nesting level deeper (it now lives inside the bot-mode
// branch of the context-switched sidebar), so anchor on the dispatch itself rather than
// on a fixed indentation.
//
// The anchor must be the row handler, not just any `onClick`: the old anchor
// `onClick={() => {` matched NOTHING in LeftSidebar.tsx (the rows are `onClick={(e) => {`),
// so `rowClick` was '' and the two focus checks below could never see the handler at
// all — they were red on correct code and would have stayed red on broken code with no
// way to tell the two apart. Anchor on `dispatch({ type: 'session/select', ... })`, then
// widen to the enclosing `onClick={(e) => {` … `}}` block.
const sessionSelectAt = src.indexOf("dispatch({ type: 'session/select', sessionId: s.id })")
const rowClickAt = sessionSelectAt < 0 ? -1 : src.lastIndexOf('onClick={(e) => {', sessionSelectAt)
const rowClickEnd = rowClickAt < 0 ? -1 : src.indexOf('}}', src.indexOf('requestComposerFocus()', rowClickAt))
const rowClick = rowClickAt < 0 || rowClickEnd < 0 ? '' : src.slice(rowClickAt, rowClickEnd)
check(
  'row click handler is located (anchor: session/select dispatch → enclosing onClick)',
  rowClickAt >= 0 && rowClickEnd > rowClickAt && rowClick.includes("dispatch({ type: 'session/select', sessionId: s.id })"),
)
// The slice must END inside the same handler it started in: `indexOf('}}')` after the
// focus request would otherwise swallow the NEXT row's handler when this one lost its
// `requestComposerFocus()` line, and let the neighbour's guard vouch for this row.
check(
  'row click slice spans exactly one handler (no bleed into a neighbouring row)',
  rowClick.length > 0 && rowClick.split('onClick=').length === 2 && rowClick.split('session/select').length === 2,
)
check(
  'row focus request and 50ms retry are skipped while this row is renaming',
  rowClick.includes('if (renamingId === s.id) return') &&
    rowClick.includes('if (!isComposerFocusSuppressed()) requestComposerFocus()'),
)
check(
  'rename start clears pending row focus timer',
  /startRename[\s\S]{0,220}clearSessionFocusTimer\(\)/.test(src),
)
check(
  'timer is cleared on unmount and rename completion',
  /useEffect\(\(\) => \(\) => \{[\s\S]{0,120}clearSessionFocusTimer\(\)/.test(src) &&
    /const cancelRename = \(\) => \{\s*clearSessionFocusTimer\(\)/.test(src) &&
    /const commitRename = \(sessionId: string, raw: string\) => \{\s*clearSessionFocusTimer\(\)/.test(src),
)
check(
  'composer focus request cannot trigger blur/commit during rename',
  rowClick.includes('if (renamingId === s.id) return') &&
    rowClick.indexOf('if (renamingId === s.id) return') < rowClick.indexOf('requestComposerFocus()') &&
    /if \(!isComposerFocusSuppressed\(\)\) requestComposerFocus\(\)/.test(rowClick) &&
    /export function requestComposerFocus\(\)[\s\S]{0,120}if \(suppressed\) return/.test(focusSrc) &&
    /const tick = \(\) => \{[\s\S]{0,180}if \(suppressed\) return/.test(focusSrc),
)
// EVERY session row (grouped + the default/flat list) shares the same rename UI, so
// every row handler must carry the guard — not only the first one the anchor lands on.
const rowHandlers = src.split('onClick={(e) => {').filter((chunk) => chunk.includes("dispatch({ type: 'session/select', sessionId: s.id })"))
check(
  'every session row handler (grouped + default list) returns early while renaming',
  rowHandlers.length >= 2 &&
    rowHandlers.every((h) => {
      const at = h.indexOf('if (renamingId === s.id) return')
      const focusAt = h.indexOf('requestComposerFocus()')
      return at >= 0 && focusAt >= 0 && at < focusAt
    }),
)
check(
  'Enter never commits during IME composition (keyCode 229 / isComposing), on every rename Input',
  (() => {
    const inputs = src.split('onPressEnter=').slice(1)
    const renameInputs = inputs.filter((chunk) => chunk.includes('commitRename(s.id, renameDraft)'))
    return (
      renameInputs.length >= 2 &&
      renameInputs.every((chunk) => {
        const guardAt = chunk.search(/if \(e\.nativeEvent\?\.isComposing \|\| \(e as \{ keyCode\?: number \}\)\.keyCode === 229\) return/)
        return guardAt >= 0 && guardAt < chunk.indexOf('commitRename(s.id, renameDraft)')
      })
    )
  })(),
)
check(
  'outside blur commits; Escape cancels; Enter commits; empty title cancels via acceptRenameTitle',
  src.includes('onBlur={() => commitRename(s.id, renameDraft)}') &&
    src.includes("if (e.key === 'Escape')") &&
    /onPressEnter=\{\(e\) => \{[\s\S]{0,400}commitRename\(s\.id, renameDraft\)/.test(src) &&
    src.includes('acceptRenameTitle(raw)'),
)
console.log(failed === 0 ? 'OK rename.selfcheck: all assertions passed' : `ERR rename.selfcheck: ${failed} assertion(s) failed`)
process.exit(failed === 0 ? 0 : 1)
