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
console.log('All IME checks passed')
