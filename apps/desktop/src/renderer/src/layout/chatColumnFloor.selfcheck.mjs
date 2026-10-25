#!/usr/bin/env node
/**
 * QA-174 §4 — chat column floor (420px) selfcheck.
 *
 * Run (CWD apps/desktop):   node src/renderer/src/layout/chatColumnFloor.selfcheck.mjs
 * (the repo runner also invokes it as `node --import tsx …`; both must pass — this file
 *  imports the REAL `./overlayClamp.ts` and reads App.css / AppShell.tsx as text, so it
 *  needs no React/DOM either way.)
 *
 * What it pins:
 *   (a) the CSS floor exists in every rule that can squeeze the chat — `.ft-chat-host`
 *       padding, `.ft-output-overlay` max-width, and both `[dir='rtl']` mirrors;
 *   (b) `--ft-chat-min: 420px` is declared in EXACTLY ONE place in App.css (single source
 *       of truth, mirrored by CHAT_COLUMN_MIN_PX in overlayClamp.ts);
 *   (c) `clampOverlayPct` is wired to the host width in AppShell.tsx (drag handler +
 *       render-time clamp), not just the static 20…70 range;
 *   (d) the floor ARITHMETIC via the pure module for 800 / 900 / 1200 / 1920-wide windows
 *       (host = innerWidth − 240 sider) plus the 800×560 window minimum;
 *   (e) the state clamp refuses a percentage that would break the floor.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cssPath = resolve(here, '..', 'App.css')
const tsxPath = resolve(here, 'AppShell.tsx')
const clampPath = resolve(here, 'overlayClamp.ts')
const css = readFileSync(cssPath, 'utf8')
const tsx = readFileSync(tsxPath, 'utf8')
const clampSrc = readFileSync(clampPath, 'utf8')

const {
  CHAT_COLUMN_MIN_PX,
  SIDER_WIDTH_PX,
  OVERLAY_MIN_PCT,
  OVERLAY_MAX_PCT,
  hostWidthForWindow,
  maxOverlayPx,
  maxOverlayPct,
  clampOverlayPct,
  overlayPxForPct,
  chatWidthForPct,
  overlayPctKeepsFloor,
} = await import('./overlayClamp.ts')

let failed = 0
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name} — ${err && err.message ? err.message : err}`)
  }
}

/** Find a top-level rule body by exact selector (same helper the neighbour gates use). */
function ruleBody(source, selector) {
  const at = source.indexOf(selector)
  if (at < 0) return null
  const before = source.slice(0, at)
  if (!/(^|[\n},])\s*$/.test(before)) return null
  const open = source.indexOf('{', at)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(open + 1, i)
    }
  }
  return null
}

// ── (a1) .ft-chat-host reserves the overlay width but never past the floor ──────────
check('(a1) App.css .ft-chat-host padding-right = min(--ft-overlay-w, calc(100% - --ft-chat-min))', () => {
  const body = ruleBody(css, '.ft-chat-host')
  assert.ok(body, '.ft-chat-host rule not found in App.css')
  const values = [...body.matchAll(/padding-right\s*:\s*([^;]+);/g)].map((m) => m[1].trim())
  assert.ok(values.length >= 1, '.ft-chat-host must declare padding-right')
  for (const value of values) {
    assert.match(
      value,
      /^min\(\s*var\(\s*--ft-overlay-w\s*,[^)]*\)\s*,\s*calc\(\s*100%\s*-\s*var\(\s*--ft-chat-min\s*\)\s*\)\s*\)$/,
      `padding-right must clamp the overlay to the 420px floor, got: ${value}`,
    )
  }
})

check('(a2) App.css .ft-chat-host declares --ft-chat-min: 420px', () => {
  const body = ruleBody(css, '.ft-chat-host')
  assert.ok(body, '.ft-chat-host rule not found in App.css')
  assert.match(body, /--ft-chat-min\s*:\s*420px\s*;/, 'host must declare --ft-chat-min: 420px')
})

check('(a3) App.css [dir=\'rtl\'] .ft-chat-host mirrors the floor on padding-left', () => {
  const body = ruleBody(css, "[dir='rtl'] .ft-chat-host")
  assert.ok(body, "[dir='rtl'] .ft-chat-host rule not found in App.css")
  const left = [...body.matchAll(/padding-left\s*:\s*([^;]+);/g)].map((m) => m[1].trim())
  assert.ok(left.length >= 1, 'RTL host must declare padding-left')
  assert.match(
    left[left.length - 1],
    /^min\(\s*var\(\s*--ft-overlay-w\s*,[^)]*\)\s*,\s*calc\(\s*100%\s*-\s*var\(\s*--ft-chat-min\s*\)\s*\)\s*\)$/,
    `RTL padding-left must clamp the overlay to the floor, got: ${left[left.length - 1]}`,
  )
})

// ── (a4/a5) the overlay itself cannot grow past host − floor, in both directions ──────
check('(a4) App.css .ft-output-overlay has max-width: calc(100% - var(--ft-chat-min))', () => {
  const body = ruleBody(css, '.ft-output-overlay')
  assert.ok(body, '.ft-output-overlay rule not found in App.css')
  assert.match(body, /position\s*:\s*absolute\s*;/, '.ft-output-overlay must stay position:absolute')
  assert.match(
    body,
    /max-width\s*:\s*calc\(\s*100%\s*-\s*var\(\s*--ft-chat-min\s*\)\s*\)\s*;/,
    '.ft-output-overlay must cap its width at host − 420px',
  )
})

check('(a5) App.css [dir=\'rtl\'] .ft-output-overlay keeps the same max-width floor', () => {
  const body = ruleBody(css, "[dir='rtl'] .ft-output-overlay")
  assert.ok(body, "[dir='rtl'] .ft-output-overlay rule not found in App.css")
  assert.match(
    body,
    /max-width\s*:\s*calc\(\s*100%\s*-\s*var\(\s*--ft-chat-min\s*\)\s*\)\s*;/,
    'RTL overlay must cap its width at host − 420px',
  )
})

check('(a6) .ft-shell-expanded .ft-output-overlay opts OUT of the floor (expanded = full width)', () => {
  const body = ruleBody(css, '.ft-shell-expanded .ft-output-overlay')
  assert.ok(body, '.ft-shell-expanded .ft-output-overlay rule not found in App.css')
  assert.match(body, /max-width\s*:\s*none\s*;/, 'expanded mode must lift the floor clamp (max-width: none)')
})

// ── (b) single declaration of the value ────────────────────────────────────────────
check('(b1) --ft-chat-min is declared EXACTLY ONCE in App.css, as 420px', () => {
  const decls = [...css.matchAll(/--ft-chat-min\s*:\s*([^;}\n]+)\s*[;}]/g)].map((m) => m[1].trim())
  assert.equal(decls.length, 1, `--ft-chat-min must be declared exactly once, found ${decls.length}: ${decls.join(' | ')}`)
  assert.equal(decls[0], '420px', `--ft-chat-min must be 420px, got ${decls[0]}`)
})

check('(b2) the pure module mirrors the same floor constant', () => {
  assert.equal(CHAT_COLUMN_MIN_PX, 420, `CHAT_COLUMN_MIN_PX must be 420, got ${CHAT_COLUMN_MIN_PX}`)
  assert.match(clampSrc, /export const CHAT_COLUMN_MIN_PX\s*=\s*420/, 'overlayClamp.ts must export CHAT_COLUMN_MIN_PX = 420')
  assert.equal(SIDER_WIDTH_PX, 240, `SIDER_WIDTH_PX must be 240, got ${SIDER_WIDTH_PX}`)
  // the drag range is untouched by this section
  assert.equal(OVERLAY_MIN_PCT, 20, `OVERLAY_MIN_PCT must stay 20, got ${OVERLAY_MIN_PCT}`)
  assert.equal(OVERLAY_MAX_PCT, 70, `OVERLAY_MAX_PCT must stay 70, got ${OVERLAY_MAX_PCT}`)
})

/** Split the argument list of the first `name(` call found in `snippet` (balanced parens,
 *  top-level commas only). Used to assert *which* argument carries the host width — a
 *  substring match would also accept the width inside the percentage expression itself. */
function callArguments(snippet) {
  const open = snippet.indexOf('(')
  if (open < 0) return []
  const args = []
  let depth = 0
  let start = open + 1
  for (let i = open; i < snippet.length; i++) {
    const ch = snippet[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) {
        const tail = snippet.slice(start, i).trim()
        if (tail) args.push(tail)
        return args
      }
    } else if (ch === ',' && depth === 1) {
      args.push(snippet.slice(start, i).trim())
      start = i + 1
    }
  }
  return args
}

// ── (c) AppShell wires the floor into the state clamp ──────────────────────────────
check('(c1) AppShell.tsx imports the clamp from ./overlayClamp', () => {
  assert.match(
    tsx,
    /import\s*\{[^}]*\bclampOverlayPct\b[^}]*\}\s*from\s*'\.\/overlayClamp'/,
    'AppShell.tsx must import clampOverlayPct from ./overlayClamp',
  )
})

check('(c2) the drag handler passes the live host width (rect.width) as the clamp\'s 2nd arg', () => {
  const at = tsx.indexOf('const onMove = (ev: PointerEvent) => {')
  assert.ok(at >= 0, 'the overlay drag handler (onMove) is gone')
  const body = tsx.slice(at, at + 900)
  assert.match(body, /const rect = host\.getBoundingClientRect\(\)/, 'drag handler must measure the host rect')
  const call = tsx.slice(at + (body.indexOf('clampOverlayPct(')), at + 1100)
  const args = callArguments(call)
  assert.ok(args.length >= 2, `clampOverlayPct in the drag handler must take (pct, hostWidth), got ${args.length} arg(s): ${args.join(' | ')}`)
  assert.match(
    args[args.length - 1],
    /^rect\.width$/,
    `the drag handler must clamp against rect.width (the host width), got 2nd arg: ${args[args.length - 1]}`,
  )
})

check('(c3) the render-time overlayPct is clamped against the measured host width', () => {
  const at = tsx.indexOf('const overlayPct = clampOverlayPct(')
  assert.ok(at >= 0, 'the render-time `overlayPct = clampOverlayPct(...)` call is gone')
  const args = callArguments(tsx.slice(at))
  assert.ok(args.length >= 2, `render-time clampOverlayPct must take (pct, hostWidth), got ${args.length} arg(s): ${args.join(' | ')}`)
  assert.equal(args[args.length - 1], 'hostWidth', `render-time clamp must consult the measured hostWidth, got: ${args[args.length - 1]}`)
  assert.match(tsx, /ResizeObserver/, 'AppShell.tsx must track host width changes (ResizeObserver)')
  assert.match(tsx, /hostWidthForWindow/, 'AppShell.tsx must derive the host width from the window width')
  // The host's CONTENT box shrinks exactly as padding-right grows, so feeding contentRect
  // back into the clamp would oscillate; the measurement must be the border box.
  const roAt = tsx.indexOf('new ResizeObserver(')
  assert.ok(roAt >= 0, 'AppShell.tsx must observe the chat host with a ResizeObserver')
  const roBody = tsx.slice(roAt, roAt + 500)
  assert.match(roBody, /borderBoxSize/, 'the ResizeObserver must read borderBoxSize (contentRect would feed back)')
  assert.doesNotMatch(roBody, /\.contentRect\b/, 'the ResizeObserver must not feed contentRect into the host width')
})

// ── (d) floor arithmetic — host width = innerWidth − 240 (fixed antd Sider) ──────────
check('(d1) host = innerWidth − 240 for the four spec widths (800/900/1920 windows)', () => {
  assert.equal(hostWidthForWindow(1040), 800, 'window 1040 ⇒ host 800')
  assert.equal(hostWidthForWindow(1140), 900, 'window 1140 ⇒ host 900')
  assert.equal(hostWidthForWindow(800), 560, 'window 800 (the app minimum) ⇒ host 560')
  assert.equal(hostWidthForWindow(2160), 1920, 'window 2160 ⇒ host 1920')
})

check('(d2) host 800 ⇒ max overlay 380px and chat stays ≥ 420px at every drag value', () => {
  assert.equal(maxOverlayPx(800), 380, 'maxOverlayPx(800) must be 380')
  assert.equal(overlayPxForPct(OVERLAY_MAX_PCT, 800), 380, '70% of an 800 host must clamp to 380px')
  for (const pct of [20, 30, 50, 60, 70, 100, 1e9]) {
    const chat = chatWidthForPct(pct, 800)
    assert.ok(chat >= 420 - 1e-9, `host 800 / ${pct}% ⇒ chat ${chat} must be ≥ 420`)
    assert.ok(overlayPxForPct(pct, 800) <= 380 + 1e-9, `host 800 / ${pct}% ⇒ overlay must be ≤ 380`)
  }
})

check('(d3) host 560 (the 800px-wide window minimum) ⇒ overlay ≤ 140px, chat ≥ 420px', () => {
  assert.equal(hostWidthForWindow(800), 560, 'window 800 ⇒ host 560')
  assert.equal(maxOverlayPx(560), 140, 'maxOverlayPx(560) must be 140')
  for (const pct of [20, 35, 50, 70, 100]) {
    assert.ok(overlayPxForPct(pct, 560) <= 140 + 1e-9, `host 560 / ${pct}% ⇒ overlay ≤ 140`)
    assert.ok(chatWidthForPct(pct, 560) >= 420 - 1e-9, `host 560 / ${pct}% ⇒ chat ≥ 420`)
  }
})

check('(d4) host 960 (the 1200px-wide window) ⇒ max overlay 540px', () => {
  assert.equal(hostWidthForWindow(1200), 960, 'window 1200 ⇒ host 960')
  assert.equal(maxOverlayPx(960), 540, 'maxOverlayPx(960) must be 540')
  assert.equal(overlayPxForPct(OVERLAY_MAX_PCT, 960), 540, '70% of a 960 host must land exactly on the floor')
  assert.equal(chatWidthForPct(OVERLAY_MAX_PCT, 960), 420, '70% of a 960 host must leave exactly 420px of chat')
})

check('(d5) host 1920 ⇒ the 70% ceiling still wins (floor is not the binding constraint)', () => {
  assert.equal(maxOverlayPx(1920), 1500, 'maxOverlayPx(1920) must be 1500')
  assert.equal(overlayPxForPct(OVERLAY_MAX_PCT, 1920), 1344, '70% of a 1920 host must stay 1344px')
  assert.ok(chatWidthForPct(OVERLAY_MAX_PCT, 1920) > 420, 'chat must be well above the floor at 1920')
})

check('(d6) the 800×560 window minimum still fits sider + floor + a minimum overlay', () => {
  const host = hostWidthForWindow(800)
  const overlayAtMinPct = (OVERLAY_MIN_PCT / 100) * host
  assert.ok(
    SIDER_WIDTH_PX + CHAT_COLUMN_MIN_PX + overlayAtMinPct <= 800,
    `240 sider + 420 chat + ${overlayAtMinPct} overlay must fit the 800px window minimum`,
  )
  assert.ok(maxOverlayPx(host) >= overlayAtMinPct, 'the minimum overlay must be reachable at the window minimum')
})

// ── (e) the state clamp refuses a floor-breaking percentage ────────────────────────
check('(e1) clampOverlayPct refuses a percentage that would leave < 420px of chat', () => {
  // 70% of a 560px host = 392px overlay ⇒ 168px chat: refused, clamped to 140px worth (25%).
  assert.equal(clampOverlayPct(70, 560), 25, 'host 560 / 70% must clamp to 25% (140px)')
  assert.equal(clampOverlayPct(70, 960), 56.25, 'host 960 / 70% must clamp to 56.25% (540px)')
  assert.ok(overlayPctKeepsFloor(clampOverlayPct(70, 560), 560), 'the clamped value must keep the floor')
  assert.equal(overlayPctKeepsFloor(70, 560), false, 'the raw 70% must be reported as floor-breaking')
})

check('(e2) clampOverlayPct keeps the 20…70 semantics and the non-finite fallback', () => {
  assert.equal(clampOverlayPct(5, 960), 20, 'below the range must clamp up to 20')
  assert.equal(clampOverlayPct(90, 5000), 70, 'above the range must clamp down to 70 (wide host)')
  assert.equal(clampOverlayPct(Number.NaN, 960), 30, 'non-finite must fall back to 30')
  assert.equal(clampOverlayPct(45, 0), 45, 'unknown host width keeps the static clamp only')
  assert.equal(clampOverlayPct(45, null), 45, 'null host width keeps the static clamp only')
})

check('(e3) below the floor the chat stops shrinking and the overlay stops growing', () => {
  // host 560, everything above 25% maps to the same 140px overlay / 420px chat
  assert.equal(overlayPxForPct(70, 560), overlayPxForPct(100, 560), 'overlay width must saturate at the floor')
  assert.equal(chatWidthForPct(70, 560), chatWidthForPct(100, 560), 'chat width must saturate at the floor')
  assert.equal(chatWidthForPct(100, 400), 400, 'a host narrower than the floor keeps its own width (never negative)')
})

console.log(`\nchatColumnFloor.selfcheck.mjs: ${passed} passed / ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
