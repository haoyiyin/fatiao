// Plain-node selfcheck for the browserViewHost.cdpClick contract.
// NO electron import — reads the .ts as text and asserts the click dispatch
// shape (scroll-into-view before measuring; button/buttons fields present).
// Run: node apps/desktop/src/main/browser/browserViewHostClick.selfcheck.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('./browserViewHost.ts', import.meta.url))
const src = readFileSync(SRC, 'utf8')

let failures = 0
function check(label, cond) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failures++
    console.log(`FAIL  ${label}`)
  }
}

// Extract the cdpClick body between its signature and the next top-level function.
const start = src.indexOf('async function cdpClick(')
const end = src.indexOf('async function cdpType(', start)
check('cdpClick found', start >= 0 && end > start)
const rawBody = src.slice(start, end)
// Compare CODE positions only: the doc comment above the template also names
// getBoundingClientRect, so fold comments out before the ordering checks.
const body = rawBody.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

// The measured bug: dispatching at a below-fold element's center silently
// misses. The fix scrolls the element into view BEFORE re-measuring.
check('scrollIntoView runs before measuring the rect', body.indexOf('scrollIntoView') >= 0)
check(
  'rect is re-measured AFTER scrollIntoView (not before)',
  body.indexOf('scrollIntoView') < body.indexOf('getBoundingClientRect'),
)
check('scrollIntoView uses block:center', /scrollIntoView\(\s*\{\s*block:\s*'center'/.test(body))

// Dispatch carries the CDP fields a real click needs.
check('mousePressed carries buttons: 1', /mousePressed[\s\S]*?buttons:\s*1/.test(body))
check('mouseReleased carries buttons: 0', /mouseReleased[\s\S]*?buttons:\s*0/.test(body))
check('click still throws on a missing element', body.includes('No element matching selector'))

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
if (failures) process.exit(1)
