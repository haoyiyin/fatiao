// Run: node apps/desktop/src/renderer/src/chat/typewriterSeed.selfcheck.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Mirrors useTypewriter mount + "never rewind on re-enable". */
function seedOnMount(enabled, targetCp) {
  return enabled && targetCp === 0 ? 0 : targetCp
}

function seedTypewriter(paintedCp, targetCp, enabled) {
  if (!enabled) return targetCp
  if (paintedCp > 0) return Math.min(paintedCp, targetCp)
  return 0
}

assert.equal(seedTypewriter(0, 0, true), 0)
assert.equal(seedOnMount(true, 80), 80)
assert.equal(seedTypewriter(80, 80, true), 80)
assert.equal(seedTypewriter(80, 100, true), 80)
assert.equal(seedTypewriter(40, 80, false), 80)
console.log('PASS seed contract')

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'MessageBubble.tsx'), 'utf8')
const hookStart = src.indexOf('function useTypewriter')
const hookEnd = src.indexOf('function ThinkingScroll')
assert.ok(hookStart >= 0 && hookEnd > hookStart, 'useTypewriter not found')
const hook = src.slice(hookStart, hookEnd)

assert.equal(hook.includes('caughtUpAtMountRef'), false, 'caughtUpAtMountRef must stay gone')
assert.match(hook, /enabled && text\.length === 0 \? '' : text/)
assert.match(hook, /enabled && text\.length === 0 \? 0 : \[\.\.\.text\]\.length/)

const enabledFx = hook.split('useEffect')[2] ?? ''
assert.ok(enabledFx.includes('if (!enabled) return'), 'enabled-effect missing')
assert.equal(
  /cpRef\.current\s*=\s*0/.test(enabledFx),
  false,
  'enabled-effect must not zero cpRef',
)
assert.equal(
  /setShown\(\s*''\s*\)/.test(enabledFx),
  false,
  'enabled-effect must not clear shown',
)
console.log('PASS hook source: no re-enable rewind')

const bubbleStart = src.indexOf('export default function MessageBubble')
assert.ok(bubbleStart >= 0, 'MessageBubble not found')
const bubble = src.slice(bubbleStart).replace(/\r\n/g, '\n')
assert.match(bubble, /useState\(\(\) => !hasThinking \|\| hasContent\)/)
assert.match(bubble, /setThinkingCaughtUp\(!hasThinking \|\| hasContent\)/)
assert.match(bubble, /if \(!liveId\) return/)
assert.equal(bubble.includes('setThinkingCaughtUp(true)'), false, 'empty liveId must not force caughtUp')
assert.match(bubble, /useRef\(hasContent\)/)
assert.match(bubble, /if \(!liveStream && !hasContent\) answerReleasedRef\.current = false/)
assert.match(
  bubble,
  /else if \(!hasThinking \|\| thinkingDone\) answerReleasedRef\.current = true/,
)
assert.equal(
  /else if \(!hasThinking \|\| thinkingDone \|\| hasContent\)/.test(bubble),
  false,
  'live release setter must not include hasContent',
)
const hold = bubble.match(/const holdAnswer =\s*([^]+?)\n\n/)?.[1] ?? ''
assert.match(hold, /liveStream && hasThinking && !thinkingDone && !answerReleasedRef\.current/)
assert.equal(/hasContent/.test(hold), false, 'holdAnswer must not use hasContent')
console.log('PASS remount gate: content keeps answer, empty still holds')
