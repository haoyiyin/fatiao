// Selfcheck for the release-scroll lock (Lane B).
// Pure table for isNearBottom + source guards on MessageList.tsx + one negative control.
// Run: node apps/desktop/src/renderer/src/chat/stickToBottom.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isNearBottom, NEAR_BOTTOM_PX } from './stickToBottom.ts'

const here = dirname(fileURLToPath(import.meta.url))
let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

// ---- pure table ----
assert(NEAR_BOTTOM_PX === 24, 'threshold is 24 (same as MessageBubble)')
const box = (scrollTop, scrollHeight, clientHeight) => ({ scrollTop, scrollHeight, clientHeight })
assert(isNearBottom(box(500, 1000, 500)) === true, 'gap 0 → true')
assert(isNearBottom(box(477, 1000, 500)) === true, 'gap 23 → true')
assert(isNearBottom(box(476, 1000, 500)) === true, 'gap 24 → true (inclusive)')
assert(isNearBottom(box(475, 1000, 500)) === false, 'gap 25 → false')
assert(isNearBottom(box(400, 1000, 500)) === false, 'gap 100 → false')
assert(isNearBottom(box(600, 1000, 500)) === true, 'over-scroll (negative gap) → true')
assert(isNearBottom(box(NaN, 1000, 500)) === true, 'NaN scrollTop → true')
assert(isNearBottom(box(500, NaN, 500)) === true, 'NaN scrollHeight → true')
assert(isNearBottom(box(500, 1000, Infinity)) === true, 'Infinity clientHeight → true')
assert(isNearBottom(box(494, 1000, 500), 5) === false, 'custom threshold: gap 6 > 5 → false')
assert(isNearBottom(box(495, 1000, 500), 5) === true, 'custom threshold: gap 5 ≤ 5 → true')
assert(isNearBottom(box(0, 0, 0)) === true, 'empty box → true')

// ---- source guards ----
const src = readFileSync(join(here, 'MessageList.tsx'), 'utf8')

const checkSource = (s) => {
  const fails = []
  if (!/from '\.\/stickToBottom'/.test(s)) fails.push('does not import stickToBottom')
  if (!/stickRef\.current = isNearBottom\(el\)/.test(s)) fails.push('scroll handler does not update stickRef via isNearBottom')
  // stick tracking must not be behind the old `!el || isPreview` bail-out
  if (/!\s*el\s*\|\|\s*isPreview/.test(s)) fails.push('scroll effect still bails out on isPreview (stick tracking dead in preview)')
  // load-older branch stays preview-gated
  if (!/if \(isPreview\) return/.test(s)) fails.push('load-older branch lost its isPreview gate')
  // bottom-pin guarded by stick OR newest-visible-user
  const pinStart = s.indexOf('const pin =')
  const depMarker = '[active?.messages.length, active?.running, showPending, lastContentLen, lastThinkingLen]'
  const depIdx = s.indexOf(depMarker)
  if (pinStart < 0 || depIdx < 0 || depIdx < pinStart) {
    fails.push('bottom-pin effect not found (pin body + dep list)')
  } else {
    const region = s.slice(pinStart, depIdx)
    const guard = region.indexOf('!stickRef.current && !newestVisibleIsUser')
    const assign = region.indexOf('.scrollTop =')
    if (guard < 0) fails.push('pin not guarded by stick/user-message condition')
    if (assign >= 0 && guard >= 0 && guard > assign) fails.push('scrollTop assignment happens before the stick guard')
  }
  return fails
}

assert(/const stickRef = useRef\(true\)/.test(src), 'stickRef initialised to true')
assert(/newestVisibleIsUser\s*=\s*newestVisible\?\.role === 'user'/.test(src), 'newest-visible-user condition present')
const origFails = checkSource(src)
assert(origFails.length === 0, `MessageList.tsx source guards: ${origFails.join('; ')}`)

// ---- negative control: removing the guard must make the guard red ----
const broken = src.replace('if (!stickRef.current && !newestVisibleIsUser) return', '// guard removed')
assert(broken !== src, 'negative control actually mutated the source')
assert(checkSource(broken).length > 0, 'negative control: unguarded pin must fail the guard')

console.log(`PASSED ${n} assertions`)
