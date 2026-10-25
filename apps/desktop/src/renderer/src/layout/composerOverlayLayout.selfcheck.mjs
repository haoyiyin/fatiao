// Self-check: the artifact overlay must not cover the composer's right-edge controls (#87).
// Shape assertions on App.css + AppShell.tsx (no DOM needed).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cssPath = resolve(here, '..', 'App.css')
const tsxPath = resolve(here, 'AppShell.tsx')
const css = readFileSync(cssPath, 'utf8')
const tsx = readFileSync(tsxPath, 'utf8')

// --- tiny CSS helpers: find a top-level rule body by exact selector -------------
function ruleBody(source, selector) {
  const at = source.indexOf(selector)
  if (at < 0) return null
  // guard: the match must be a selector, i.e. preceded by start/newline/`}`/`,` + whitespace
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

let passed = 0
const ok = (name) => { passed++; console.log('ok -', name) }

// (a) .ft-chat-host reserves room for the overlay via the CSS variable.
// QA-174 §4 wrapped the reservation in the chat-column floor, so the value is now
// `min(var(--ft-overlay-w, 0px), calc(100% - var(--ft-chat-min)))`. The width is still
// driven by --ft-overlay-w; only the shape of the declaration changed (see
// chatColumnFloor.selfcheck.mjs for the floor half).
const hostBody = ruleBody(css, '.ft-chat-host')
assert.ok(hostBody, '.ft-chat-host rule not found in App.css')
assert.match(
  hostBody,
  /padding-right\s*:\s*(min\(\s*)?var\(\s*--ft-overlay-w\s*,/,
  '.ft-chat-host must have padding-right: var(--ft-overlay-w, …)'
)
// failsafe: if some other declaration later in the rule zeroed the padding, the fix dies
const hostPaddings = [...hostBody.matchAll(/padding-right\s*:\s*([^;]+);/g)].map((m) => m[1].trim())
assert.ok(hostPaddings.length >= 1, '.ft-chat-host must declare padding-right for the overlay')
for (const value of hostPaddings) {
  assert.match(value, /^(min\(\s*)?var\(\s*--ft-overlay-w\s*,/, `padding-right override does not use --ft-overlay-w: ${value}`)
}
ok('(a) App.css .ft-chat-host uses padding-right: var(--ft-overlay-w, …)')

// (c) reverse assertion: overlay stays absolutely positioned (we yielding space, not re-laying out).
const overlayBody = ruleBody(css, '.ft-output-overlay')
assert.ok(overlayBody, '.ft-output-overlay rule not found in App.css')
assert.match(overlayBody, /position\s*:\s*absolute\s*;/, '.ft-output-overlay must stay position:absolute')
ok('(c) App.css .ft-output-overlay still position:absolute')

// (b) the ft-chat-host JSX element sets --ft-overlay-w; value tracks showOverlay and collapses to 0px when expanded.
const clsAt = tsx.indexOf('className="ft-chat-host"')
assert.ok(clsAt >= 0, 'className="ft-chat-host" not found in AppShell.tsx')
const tagStart = tsx.lastIndexOf('<', clsAt)
const tagEnd = tsx.indexOf('>', clsAt)
assert.ok(tagStart >= 0 && tagEnd > clsAt, 'cannot delimit the ft-chat-host opening tag')
const tag = tsx.slice(tagStart, tagEnd + 1)
assert.match(tag, /ref=\{overlayHostRef\}/, 'ft-chat-host element must keep overlayHostRef')
assert.match(tag, /--ft-overlay-w/, 'ft-chat-host element must set the --ft-overlay-w CSS variable')
assert.match(tag, /showOverlay/, '--ft-overlay-w must depend on showOverlay')
assert.match(tag, /isExpanded/, '--ft-overlay-w must account for the expanded state')
assert.match(
  tag,
  /showOverlay[\s\S]{0,160}?0px/,
  '--ft-overlay-w must fall back to 0px (expanded / no overlay)'
)
assert.match(tag, /overlayPct/, '--ft-overlay-w must carry the live overlay width (overlayPct)')
ok('(b) AppShell.tsx .ft-chat-host sets --ft-overlay-w from showOverlay/isExpanded/overlayPct')

console.log(`\ncomposerOverlayLayout.selfcheck.mjs: ${passed} passed / 0 failed`)
