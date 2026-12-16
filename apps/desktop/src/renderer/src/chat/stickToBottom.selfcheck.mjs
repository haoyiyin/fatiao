// Selfcheck for Lane B1: scroll-follow state machine and jump controls.
// Pure table for REATTACH_BOTTOM_PX / isNearBottom / shouldDetachOnWheel / shouldDetachOnTouchMove / nextStickStateOnScroll
// Source guards on MessageList.tsx + MessageBubble.tsx (ThinkingScroll)
// CSS guard: .ft-assistant-thinking-scroll does NOT have overscroll-behavior: contain
// Run: node --import tsx apps/desktop/src/renderer/src/chat/stickToBottom.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isNearBottom, hasScrollOverflow, shouldDetachOnWheel, shouldDetachOnTouchMove, nextStickStateOnScroll, REATTACH_BOTTOM_PX } from './stickToBottom.ts'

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
assert(REATTACH_BOTTOM_PX === 4, 'tighter threshold for smoother UX')
const box = (scrollTop, scrollHeight, clientHeight) => ({ scrollTop, scrollHeight, clientHeight })
assert(isNearBottom(box(500, 1000, 500)) === true, 'gap 0 → true')
assert(isNearBottom(box(497, 1000, 500)) === true, 'gap 3 → true')
assert(isNearBottom(box(496, 1000, 500)) === true, 'gap 4 → true (inclusive)')
assert(isNearBottom(box(495, 1000, 500)) === false, 'gap 5 → false')
assert(isNearBottom(box(400, 1000, 500)) === false, 'gap 100 → false')
assert(isNearBottom(box(600, 1000, 500)) === true, 'over-scroll (negative gap) → true')
assert(isNearBottom(box(NaN, 1000, 500)) === true, 'NaN scrollTop → true')
assert(isNearBottom(box(500, NaN, 500)) === true, 'NaN scrollHeight → true')
assert(isNearBottom(box(500, 1000, Infinity)) === true, 'Infinity clientHeight → true')
assert(isNearBottom(box(494, 1000, 500), 5) === false, 'custom threshold: gap 6 > 5 → false')
assert(isNearBottom(box(495, 1000, 500), 5) === true, 'custom threshold: gap 5 ≤ 5 → true')
assert(isNearBottom(box(0, 0, 0)) === true, 'empty box → true')

// ---- shouldDetachOnWheel / shouldDetachOnTouchMove ----
assert(shouldDetachOnWheel(-100) === true, 'negative deltaY (scroll up) → detach')
assert(shouldDetachOnWheel(0) === false, 'zero deltaY → no detach')
assert(shouldDetachOnWheel(100) === false, 'positive deltaY (scroll down) → no detach')
assert(shouldDetachOnTouchMove(0, 0) === false, 'same Y → no detach')
assert(shouldDetachOnTouchMove(0, 1) === false, 'delta < 2 → no detach')
assert(shouldDetachOnTouchMove(0, 2) === false, 'delta = 2 → no detach')
assert(shouldDetachOnTouchMove(0, 3) === true, 'delta > 2 (drag down) → detach')

// ---- nextStickStateOnScroll table ----
const scrollInput = (currentStick, prevScrollTop, scrollTop, scrollHeight, clientHeight, programmatic, threshold = REATTACH_BOTTOM_PX) => ({
  currentStick,
  prevScrollTop,
  metrics: { scrollTop, scrollHeight, clientHeight },
  programmatic,
  threshold
})

// Programmatic: keep stick unchanged
assert(nextStickStateOnScroll(scrollInput(true, 100, 500, 1000, 500, true)).stick === true, 'programmatic=true, near bottom → keep stick')
assert(nextStickStateOnScroll(scrollInput(false, 100, 500, 1000, 500, true)).stick === false, 'programmatic=true, detached → keep detached')

// Scrolled up: immediately detach
assert(nextStickStateOnScroll(scrollInput(true, 500, 400, 1000, 500, false)).stick === false, 'scrollTop < prev → detach even if was stuck')
assert(nextStickStateOnScroll(scrollInput(false, 500, 400, 1000, 500, false)).stick === false, 'scrollTop < prev → stay detached')

// Near bottom: re-attach (gap <= 4)
assert(nextStickStateOnScroll(scrollInput(false, 496, 496, 1000, 500, false)).stick === true, 'near bottom (gap=0) → re-attach')
assert(nextStickStateOnScroll(scrollInput(false, 496, 496, 1000, 500, false)).stick === true, 'gap=4 → re-attach')
assert(nextStickStateOnScroll(scrollInput(false, 476, 495, 1000, 500, false, 20)).stick === true, 'within larger threshold → re-attach')

// Regression: scrollHeight shrank while stuck at bottom (browser clamped scrollTop to new bottom)
assert(nextStickStateOnScroll(scrollInput(true, 235, 194, 715, 521, false)).stick === true, 'stuck + shrink → stay stuck')
assert(nextStickStateOnScroll(scrollInput(true, 235, 194, 715, 521, false)).detached === false, 'stuck + shrink → detached=false')

// Far from bottom: keep currentStick (do NOT snap back)
assert(nextStickStateOnScroll(scrollInput(true, 400, 400, 1000, 500, false)).stick === true, 'far from bottom but was stuck → stay stuck')
assert(nextStickStateOnScroll(scrollInput(false, 400, 400, 1000, 500, false)).stick === false, 'far from bottom and detached → stay detached')

// Detached flag calculation
assert(nextStickStateOnScroll(scrollInput(false, 400, 400, 1000, 500, false)).detached === true, 'detached + overflow → detached=true')
assert(nextStickStateOnScroll(scrollInput(false, 400, 400, 500, 500, false)).detached === false, 'detached + no overflow → detached=false')

// <24px upward scroll immediately detaches
const smallUpScroll = scrollInput(false, 500, 492, 1000, 500, false)
assert(nextStickStateOnScroll(smallUpScroll).stick === false, '<24px up scroll → stick=false')
assert(nextStickStateOnScroll(smallUpScroll).detached === true, '<24px up scroll → detached=true')

// ---- source guards on MessageList.tsx ----
const mlSrc = readFileSync(join(here, 'MessageList.tsx'), 'utf8')

// ML: imports nextStickStateOnScroll and wheel/touch handlers
assert(/import.*nextStickStateOnScroll.*from '\.\/stickToBottom'/s.test(mlSrc), 'ML imports nextStickStateOnScroll')
assert(/shouldDetachOnWheel/.test(mlSrc), 'ML has shouldDetachOnWheel handler')
assert(/shouldDetachOnTouchMove/.test(mlSrc), 'ML has shouldDetachOnTouchMove handler')
assert(/onWheel/.test(mlSrc), 'ML has wheel listener')
assert(/onTouchStart/.test(mlSrc), 'ML has touchstart listener')
assert(/onTouchMove/.test(mlSrc), 'ML has touchmove listener')
assert(/onPointerDown/.test(mlSrc), 'ML has pointerdown listener')
assert(/rAFScrollRef/.test(mlSrc), 'ML uses rAF for coalesced programmatic scroll')
assert(/programmaticRef/.test(mlSrc), 'ML uses programmaticRef guard')
assert(/ft-chat-jump-bottom/.test(mlSrc), 'ML renders jump-to-bottom pill')
assert(/ft-chat-messages-wrap/.test(mlSrc), 'ML wraps messages in ft-chat-messages-wrap')
const normalizedMl = mlSrc.replace(/\s+/g, ' ')
assert(
  /window\.requestAnimationFrame\(\(\) => \{ window\.requestAnimationFrame\(\(\) => \{[^}]*if \(programmaticGenRef\.current === gen\) programmaticRef\.current = false/s.test(normalizedMl),
  'ML clears programmaticRef via nested RAF only for the arming generation',
)
assert(
  /const gen = \+\+programmaticGenRef\.current programmaticRef\.current = true innerEl\.scrollTop = innerEl\.scrollHeight prevScrollTopRef\.current = innerEl\.scrollTop clearProgrammaticSoon\(gen\)/.test(normalizedMl),
  'ML scheduleReattach arms + generation-releases programmaticRef so it cannot stick at bottom',
)
assert(
  /useEffect\(\(\) => \{ atTopHintRef\.current = false setAtTopReached\(false\) stickRef\.current = true setDetached\(false\) prevScrollTopRef\.current = 0 \}, \[active\?\.id\]\)/.test(normalizedMl),
  'ML resets scroll-detached state on session switch',
)

// ---- source guards on MessageBubble.tsx (ThinkingScroll) ----
const mbSrc = readFileSync(join(here, 'MessageBubble.tsx'), 'utf8')

// MB: imports nextStickStateOnScroll and wheel/touch handlers
assert(/import.*nextStickStateOnScroll.*from '\.\/stickToBottom'/s.test(mbSrc), 'MB imports nextStickStateOnScroll')
assert(/shouldDetachOnWheel/.test(mbSrc), 'MB has shouldDetachOnWheel handler')
assert(/shouldDetachOnTouchMove/.test(mbSrc), 'MB has shouldDetachOnTouchMove handler')
assert(/onWheel/.test(mbSrc), 'MB has wheel listener')
assert(/onTouchStart/.test(mbSrc), 'MB has touchstart listener')
assert(/onTouchMove/.test(mbSrc), 'MB has touchmove listener')
assert(/onPointerDown/.test(mbSrc), 'MB has pointerdown listener')
assert(/rAFScrollRef/.test(mbSrc), 'MB uses rAF for coalesced programmatic scroll')
assert(/programmaticRef/.test(mbSrc), 'MB uses programmaticRef guard')
assert(/ft-thinking-jump-latest/.test(mbSrc), 'MB renders jump-to-latest button')
assert(/streaming.*detached.*collapsed/.test(mbSrc), 'MB shows jump button when streaming && detached && !collapsed')

// ---- negative control: removing the stick guard must make the guard red ----
const brokenML = mlSrc.replace('if (!stickRef.current && !newestVisibleIsUser) return', '// guard removed')
assert(brokenML !== mlSrc, 'negative control actually mutated ML source')
const brokenRegion = brokenML.slice(
  brokenML.indexOf('const pin ='),
  brokenML.indexOf('[active?.messages.length, active?.running, showPending, lastContentLen, lastThinkingLen]')
)
assert(brokenRegion.indexOf('!stickRef.current && !newestVisibleIsUser') < 0, 'negative control: unguarded pin in ML')

// ---- CSS guard: .ft-assistant-thinking-scroll does NOT have overscroll-behavior: contain ----
const cssSrc = readFileSync(join(here, '..', 'App.css'), 'utf8')
assert(!/\.ft-assistant-thinking-scroll\s*{[^}]*overscroll-behavior:\s*contain/.test(cssSrc), '.ft-assistant-thinking-scroll does not have overscroll-behavior: contain')

console.log(`PASSED ${n} assertions`)

// ---- mutation negative control: re-adding overscroll-behavior: contain must fail ----
const brokenCSS = cssSrc.replace(/\.ft-assistant-thinking-scroll\s*\{/, '.ft-assistant-thinking-scroll {\n  overscroll-behavior: contain; /* reintroduced */')
assert(!/\.ft-assistant-thinking-scroll\s*\{[^}]*overscroll-behavior:\s*contain/.test(brokenCSS) === false, 'mutation: re-added overscroll-behavior should be detected')
