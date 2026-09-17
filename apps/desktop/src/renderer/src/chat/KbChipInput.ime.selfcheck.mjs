// Run: node apps/desktop/src/renderer/src/chat/KbChipInput.ime.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(dir, 'KbChipInput.tsx'), 'utf8')
const css = readFileSync(join(dir, '../App.css'), 'utf8')
function assert(cond, msg) {
  if (!cond) { console.error('FAIL: ' + msg); process.exit(1) }
  console.log('PASS: ' + msg)
}

assert(!/ft-composer-chip-input:empty::before/.test(css), 'chip-input must not use :empty::before (Chromium IME)')
assert(!/chip-input\[data-empty/.test(css), 'placeholder is sibling overlay, not input ::before')
assert(/ft-composer-chip-ph\[data-filled="1"\]/.test(css), 'hide placeholder via data-filled')
assert(src.includes('function syncEmptyAttr'), 'syncEmptyAttr exists')
assert(src.includes('ft-composer-chip-ph'), 'placeholder sibling exists')
assert(src.includes('insertCompositionText'), 'skip insertCompositionText')
assert(src.includes('onCompositionStart'), 'compositionstart')
assert(src.includes('onCompositionEnd'), 'compositionend')
assert(src.includes('if (composingRef.current) return'), 'skip rebuild/setText/focus while composing')
assert(/e\.keyCode === 229/.test(src), 'keydown 229 marks composing')
assert(/syncEmptyAttr\(root, true\)/.test(src), 'drop placeholder as soon as composing')

// Placeholder must re-sync on every editable mutation (paste / chip insert+remove),
// not only when the chip id set changed.
const obsMatch = src.match(/new MutationObserver\(\(\) => \{([\s\S]*?)\}\)\s*\n\s*observer\.observe/)
assert(obsMatch, 'MutationObserver callback is discoverable in source')
const obsBody = obsMatch ? obsMatch[1] : ''
assert(/syncEmptyAttr\(root, false\)/.test(obsBody), 'observer re-syncs placeholder (syncEmptyAttr(root, false))')
assert(
  /if \(composingRef\.current\) return[\s\S]*syncEmptyAttr\(root, false\)/.test(obsBody),
  'observer syncs placeholder after the composing guard (IME path unchanged)',
)
assert(
  /syncEmptyAttr\(root, false\)[\s\S]*getKbIds\(root\)/.test(obsBody),
  'observer syncs placeholder before the chip-id early return (fires even when ids unchanged)',
)
console.log('All IME checks passed')
