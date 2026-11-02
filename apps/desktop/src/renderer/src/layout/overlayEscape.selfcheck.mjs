#!/usr/bin/env node
/**
 * QA-1101 B2 — "Escape dismisses the artifact overlay" gate.
 *
 * Run (repo root):  node --import tsx apps/desktop/src/renderer/src/layout/overlayEscape.selfcheck.mjs
 * (needs tsx: it imports the REAL `./overlayEscape.ts` and `./settingsEscape.ts`. No
 *  react / electron / DOM involved.)
 *
 * What it pins:
 *   (a) the Escape truth table for the overlay: Esc collapses it from the card / from
 *       <body> / from a button, and does NOT when another surface owns the key — an open
 *       antd popup, an event already consumed closer to the editor, or in-progress text
 *       (the artifact editor's own keymap: md canvas / md textarea / HTML source
 *       textarea / sheet cell input / browser address bar);
 *   (b) the rule is COMPOSED from `settingsEscape.ts`, not re-spelled — one owner rule for
 *       both surfaces;
 *   (c) AppShell wires exactly ONE document keydown listener for the overlay, gated on
 *       the overlay being on screen, and that handler calls the SAME `handleCollapseOutput`
 *       the Collapse button calls;
 *   (d) no second global Escape listener exists in the shell or the skills panel.
 */
import assert from 'node:assert/strict'
import { readFileSync, statSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  OUTPUT_OVERLAY_SELECTOR,
  escapeFieldHoldsText,
  isInsideOutputOverlay,
  shouldCollapseOutputOnEscape,
} from './overlayEscape.ts'
import { ANTD_OVERLAY_SELECTOR, TEXT_ENTRY_INPUT_TYPES } from './settingsEscape.ts'

const here = dirname(fileURLToPath(import.meta.url))
/** `apps/desktop/src/renderer/src` — walked by the owner-inventory check. */
const RENDERER_ROOT = resolve(here, '..')
const read = (...p) => readFileSync(resolve(here, ...p), 'utf8')
const shell = read('AppShell.tsx')
const shellSrc = shell
const skills = read('..', 'skills', 'SkillsPanel.tsx')
const overlayEscapeSrc = read('overlayEscape.ts')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
  } catch (e) {
    fail += 1
    console.log(`FAIL ${name}: ${e.message}`)
  }
}

const none = { querySelector: () => null }
const openOverlay = { querySelector: (sel) => (sel === ANTD_OVERLAY_SELECTOR ? { id: 'dropdown' } : null) }
const inOverlay = (extra) => ({ tagName: 'DIV', closest: (sel) => (sel === OUTPUT_OVERLAY_SELECTOR ? { id: 'overlay' } : null), ...extra })
const outside = (extra) => ({ tagName: 'DIV', closest: () => null, ...extra })
const inputTarget = (type, extra = {}) => ({
  tagName: 'INPUT',
  type,
  getAttribute: (name) => (name === 'type' ? type : null),
  ...extra,
})

// ── (a) the truth table ───────────────────────────────────────────────────
// The measured repro: opening a card leaves focus on <body>, and only the header
// Collapse button dismissed the overlay. Esc from exactly those targets must collapse.
check('body target collapses the overlay', () => assert.equal(shouldCollapseOutputOnEscape({ tagName: 'BODY' }, { root: none }), true))
check('null target collapses the overlay', () => assert.equal(shouldCollapseOutputOnEscape(null, { root: none }), true))
check('the artifact card itself collapses the overlay', () =>
  assert.equal(shouldCollapseOutputOnEscape({ tagName: 'DIV', role: 'button', closest: () => null }, { root: none }), true))
check('a header button collapses the overlay', () => assert.equal(shouldCollapseOutputOnEscape({ tagName: 'button' }, { root: none }), true))
check('the overlay host itself collapses the overlay', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay({}), { root: none }), true))
check('a plain div inside the overlay collapses it', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay({ tagName: 'DIV', isContentEditable: false }), { root: none }), true))

// A key some closer handler already consumed is not ours to act on too.
check('a consumed (preventDefault-ed) Escape is ignored', () =>
  assert.equal(shouldCollapseOutputOnEscape({ tagName: 'BODY' }, { root: none, defaultPrevented: true }), false))

// An open antd popup above the overlay owns the key (it closes itself on Esc).
check('an open antd popup blocks the collapse', () =>
  assert.equal(shouldCollapseOutputOnEscape({ tagName: 'BODY' }, { root: openOverlay }), false))
check('the overlay rule reuses settingsEscape\'s overlay selector', () => {
  // Same selector object identity: proving the rule was composed, not re-spelled.
  assert.match(overlayEscapeSrc, /import \{[^}]*hasOpenAntdOverlay[^}]*\} from '\.\/settingsEscape'/)
  assert.match(overlayEscapeSrc, /import \{[^}]*escapeIsOwnedByField[^}]*\} from '\.\/settingsEscape'/)
  assert.equal(/ANTD_OVERLAY_SELECTOR|ant-select-dropdown/.test(overlayEscapeSrc), false,
    'overlayEscape must not re-spell the antd overlay selector')
})

// In-progress text owns the key: the artifact editor's own keymap keeps its meaning.
for (const type of TEXT_ENTRY_INPUT_TYPES) {
  check(`input[type=${type}] inside the overlay keeps its own contract`, () =>
    assert.equal(shouldCollapseOutputOnEscape(inputTarget(type, { closest: inOverlay({}).closest }), { root: none }), false))
}
check('md WYSIWYG canvas (contenteditable) keeps its own contract', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay({ isContentEditable: true }), { root: none }), false))
check('md plain-text textarea keeps its own contract', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay({ tagName: 'TEXTAREA' }), { root: none }), false))
check('HTML source textarea keeps its own contract', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay({ tagName: 'TEXTAREA' }), { root: none }), false))
check('sheet cell editor input keeps its own contract', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay(inputTarget('text')), { root: none }), false))
check('the browser address bar keeps its own contract', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay(inputTarget('url')), { root: none }), false))

// A radio / checkbox / button input holds no text ⇒ Esc still closes (QA-1101 D3 rule).
for (const type of ['radio', 'checkbox', 'button', 'submit', 'reset', 'range']) {
  check(`input[type=${type}] does not block the collapse`, () =>
    assert.equal(shouldCollapseOutputOnEscape(inOverlay(inputTarget(type)), { root: none }), true))
}
// antd Select / DatePicker render a READ-ONLY input; it must not silently eat Esc.
check('a readOnly input (antd Select / DatePicker face) does not block the collapse', () =>
  assert.equal(shouldCollapseOutputOnEscape(inOverlay(inputTarget('text', { readOnly: true })), { root: none }), true))
check('readOnly is honoured through the shared field rule', () => {
  assert.equal(escapeFieldHoldsText(inputTarget('text', { readOnly: true })), false)
  assert.equal(escapeFieldHoldsText(inputTarget('text')), true)
})

// The chat column's own in-progress edits also own Esc (inline message edit / composer).
check('an inline message edit (outside the overlay) keeps its own contract', () =>
  assert.equal(shouldCollapseOutputOnEscape(outside(inputTarget('text')), { root: none }), false))
check('the composer draft (contenteditable) keeps its own contract', () =>
  assert.equal(shouldCollapseOutputOnEscape(outside({ tagName: 'DIV', isContentEditable: true }), { root: none }), false))

// Purity: a hostile/odd target never throws (the app must not break on a stray keydown).
check('a throwing closest() fails open (collapses)', () =>
  assert.equal(shouldCollapseOutputOnEscape({ tagName: 'DIV', closest: () => { throw new Error('boom') } }, { root: none }), true))
check('a missing root fails open (collapses)', () =>
  assert.equal(shouldCollapseOutputOnEscape({ tagName: 'BODY' }, {}), true))
check('a throwing root fails open (collapses)', () =>
  assert.equal(shouldCollapseOutputOnEscape({ tagName: 'BODY' }, { root: { querySelector: () => { throw new Error('boom') } } }), true))
check('isInsideOutputOverlay is false without a closest()', () => assert.equal(isInsideOutputOverlay({ tagName: 'DIV' }), false))
check('isInsideOutputOverlay is false for null', () => assert.equal(isInsideOutputOverlay(null), false))
check('isInsideOutputOverlay is true inside the host', () => assert.equal(isInsideOutputOverlay(inOverlay({})), true))

// ── (b) one owner marker, shared with the CSS / the host element ───────────
check('the selector names the real overlay class', () => assert.equal(OUTPUT_OVERLAY_SELECTOR, '.ft-output-overlay'))
check('AppShell renders the overlay host with that class', () => {
  assert.match(shellSrc, /className="ft-output-overlay"/)
})

// ── (c) AppShell wiring ───────────────────────────────────────────────────
check('AppShell has exactly ONE document keydown listener', () => {
  const adds = shellSrc.match(/document\.addEventListener\('keydown'/g) ?? []
  assert.equal(adds.length, 1, `expected 1 document keydown registration, found ${adds.length}`)
})
check('no other global keydown listener is added in AppShell', () => {
  assert.equal(/window\.addEventListener\('keydown'/.test(shellSrc), false, 'window-level keydown would stack a second owner')
  assert.equal(/'keydown',\s*onKeyDown,\s*true/.test(shellSrc), false, 'no capture-phase global listener')
})
check('the listener is gated on the overlay being on screen', () =>
  assert.match(shellSrc, /if \(!showOverlay\) return/))
check('the listener only acts on Escape', () => assert.match(shellSrc, /if \(e\.key !== 'Escape'\) return/))
check('the listener asks the guarded helper', () =>
  assert.match(shellSrc, /shouldCollapseOutputOnEscape\(e\.target, \{ root: document, defaultPrevented: e\.defaultPrevented \}\)/))
check('the listener calls the same collapse the button calls', () => {
  // The Esc handler and OutputPanel's onCollapse prop must reach ONE function.
  assert.match(shellSrc, /handleCollapseOutput\(\)/)
  assert.match(shellSrc, /onCollapse=\{handleCollapseOutput\}/)
})
check('the listener is torn down on unmount / collapse', () =>
  assert.match(shellSrc, /return \(\) => document\.removeEventListener\('keydown', onKeyDown\)/))
check('the effect depends on the overlay visibility and the collapse callback', () =>
  assert.match(shellSrc, /\}, \[showOverlay, handleCollapseOutput\]\)/))
check('the overlay host still owns its ref and width vars', () => {
  assert.match(shellSrc, /ref=\{overlayHostRef\}/)
  assert.match(shellSrc, /--ft-overlay-w/)
})

// ── (d) no second owner in SkillsPanel ────────────────────────────────────
check('SkillsPanel adds no global Escape listener of its own', () => {
  assert.equal(/document\.addEventListener\('keydown'/.test(skills), false)
  assert.equal(/window\.addEventListener\('keydown'/.test(skills), false)
})

// ── (e) the rederer-wide OWNER INVENTORY ─────────────────────────────────
// The hard rule is "do not add a second global listener, do not stack listeners".
// This lists every `document.addEventListener('keydown'` in the renderer sources so a
// new one has to be justified here (and the Esc/close owners stay countable).
const RENDERER_ESCAPE_OWNERS = {
  // Escape closes Settings — mutually exclusive with the overlay (different mainView).
  'layout/SettingsPanel.tsx': 1,
  // THIS lane's one owner for the overlay.
  'layout/AppShell.tsx': 1,
  // Input-modality bookkeeping only (capture phase, never acts on a key's meaning).
  'chat/inputModality.ts': 1,
}
check('the renderer has exactly the expected document keydown owners', () => {
  const found = new Map()
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = resolve(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) {
        if (name === 'node_modules' || name === '__fixtures__') continue
        walk(full)
        continue
      }
      if (!/\.(ts|tsx)$/.test(name)) continue
      if (/\.selfcheck\./.test(name)) continue
      const src = readFileSync(full, 'utf8')
      const n = (src.match(/document\.addEventListener\('keydown'/g) ?? []).length
      if (n > 0) found.set(full.slice(RENDERER_ROOT.length + 1).replaceAll('\\', '/'), n)
    }
  }
  walk(RENDERER_ROOT)
  assert.deepEqual(Object.fromEntries([...found].sort()), RENDERER_ESCAPE_OWNERS)
})
check('SettingsPanel and the overlay owner cannot be mounted together', () => {
  // Settings is its own mainView; the overlay only renders on `mainView === 'chat'`.
  assert.match(shellSrc, /const showOverlay = mainView === 'chat' && outputVisible/)
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
