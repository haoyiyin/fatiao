// Run: node apps/desktop/src/renderer/src/chat/typewriterSeed.selfcheck.mjs
//
// Real-streaming contract (2026-08): the fake per-char typewriter is REMOVED.
// assistant_text deltas render directly as they arrive (MdSafe); thinking pane
// streams raw text with stick-bottom; no animation, no answer-gating.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'MessageBubble.tsx'), 'utf8')

// 1. Fake typewriter hook is gone.
assert.equal(src.includes('useTypewriter'), false, 'useTypewriter must be removed (real streaming)')
assert.equal(src.includes('caughtUp'), false, 'no caughtUp char-catch-up state')
console.log('PASS no fake typewriter hook')

// 2. Assistant answer renders markdown directly — every path renders MdSafe with
//    no gated `shown` prefix.
const answerFn = src.slice(src.indexOf('function AssistantAnswer'), src.indexOf('function isNewestAssistant'))
assert.ok(answerFn.length > 0, 'AssistantAnswer not found')
assert.match(answerFn, /<MdSafe text=\{text\} \/>/, 'answer must render full text via MdSafe')
assert.equal(answerFn.includes('shown'), false, 'answer must not use typewriter shown')
console.log('PASS real streaming answer')

// 3. No answer-gating: bodyBlock renders whenever there is content (no holdAnswer).
assert.equal(src.includes('holdAnswer'), false, 'holdAnswer gate must be gone')
assert.match(src, /hasContent \? \(/, 'bodyBlock must render on hasContent alone')
console.log('PASS no answer gating')

// 4. Thinking pane: raw text stick-bottom scroll, no caughtUp callbacks.
const thinkFn = src.slice(src.indexOf('function ThinkingScroll'), src.indexOf('function formatDuration'))
assert.ok(thinkFn.length > 0, 'ThinkingScroll not found')
assert.match(thinkFn, /\{text\}/, 'thinking pane must render text directly')
assert.equal(thinkFn.includes('onCaughtUp'), false, 'thinking pane must not report caughtUp')
console.log('PASS thinking pane direct render')

console.log('PASSED')
