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
const rowClickAt = src.indexOf("onClick={() => {")
const rowClickEnd = src.indexOf('\n', src.indexOf('requestComposerFocus()', rowClickAt)) + 1
const rowClick = rowClickAt < 0 ? '' : src.slice(rowClickAt, rowClickEnd)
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
check(
  'outside blur commits; Escape cancels; Enter commits; empty title cancels via acceptRenameTitle',
  src.includes('onBlur={() => commitRename(s.id, renameDraft)}') &&
    src.includes("if (e.key === 'Escape')") &&
    src.includes('onPressEnter={() => commitRename(s.id, renameDraft)}') &&
    src.includes('acceptRenameTitle(raw)'),
)
console.log(failed === 0 ? 'OK rename.selfcheck: all assertions passed' : `ERR rename.selfcheck: ${failed} assertion(s) failed`)
process.exit(failed === 0 ? 0 : 1)
