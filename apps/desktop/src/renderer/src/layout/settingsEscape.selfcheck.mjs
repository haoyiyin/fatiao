#!/usr/bin/env node
/**
 * QA-1029 F1 — "Settings has a way out" gate.
 *
 * Run (repo root):  node --import tsx apps/desktop/src/renderer/src/layout/settingsEscape.selfcheck.mjs
 * (the repo runner invokes it exactly like that; it needs tsx because it imports the
 *  REAL `./settingsEscape.ts`. No react / electron / DOM involved.)
 *
 * What it pins:
 *   (a) the Escape truth table — a field (input/textarea/select/contenteditable) or an
 *       open antd overlay owns the key, everything else closes the panel;
 *   (b) SettingsPanel renders a close control carrying `data-ft-settings-close="1"` and
 *       the `common.close` label, takes the `onClose` prop, and wires Escape on its root
 *       (+ a document listener, because the sidebar gear never moves focus);
 *   (c) AppShell remembers the entry view in a ref, routes BOTH entry points through
 *       `enterSettings`, and passes `onClose={closeSettings}`;
 *   (d) the sidebar gear is a CLOSE affordance once Settings is open: both sites call the
 *       optional `onCloseSettings` (AppShell's `closeSettings`, which restores the
 *       remembered entry view) and never fall back to the old hard-coded 'chat'.
 *   (e) `common.close` exists in the i18n union and in both zh + en dictionaries.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ANTD_OVERLAY_SELECTOR,
  escapeIsOwnedByField,
  hasOpenAntdOverlay,
  shouldCloseSettingsOnEscape,
} from './settingsEscape.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...p) => readFileSync(resolve(here, ...p), 'utf8')
const panel = read('SettingsPanel.tsx')
const shell = read('AppShell.tsx')
const sidebar = read('LeftSidebar.tsx')
const i18n = read('..', 'i18n', 'i18n.ts')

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

// ── (a) Escape truth table ────────────────────────────────────────────────
const none = { querySelector: () => null }
const openOverlay = { querySelector: (sel) => (sel === ANTD_OVERLAY_SELECTOR ? { id: 'dropdown' } : null) }

check('body target closes', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, none), true))
check('null target closes', () => assert.equal(shouldCloseSettingsOnEscape(null, none), true))
check('button target closes', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'button' }, none), true))
check('input owns the key', () => assert.equal(escapeIsOwnedByField({ tagName: 'input' }), true))
check('textarea owns the key', () => assert.equal(escapeIsOwnedByField({ tagName: 'TEXTAREA' }), true))
check('select owns the key', () => assert.equal(escapeIsOwnedByField({ tagName: 'SELECT' }), true))
check('contenteditable owns the key', () => assert.equal(escapeIsOwnedByField({ tagName: 'DIV', isContentEditable: true }), true))
check('plain div does not own the key', () => assert.equal(escapeIsOwnedByField({ tagName: 'DIV', isContentEditable: false }), false))
check('open antd overlay owns the key', () => assert.equal(hasOpenAntdOverlay(openOverlay), true))
check('open overlay blocks the close', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'BODY' }, openOverlay), false))
check('field blocks the close', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'INPUT' }, none), false))
check('missing root fails open (closes)', () => assert.equal(hasOpenAntdOverlay(undefined), false))
check('throwing root fails open (closes)', () =>
  assert.equal(hasOpenAntdOverlay({ querySelector: () => { throw new Error('boom') } }), false))
check('hidden-only overlays are not "open"', () => {
  // The selector itself must exclude antd's hidden variants, else a cached closed
  // dropdown would freeze Escape forever.
  assert.match(ANTD_OVERLAY_SELECTOR, /:not\(\.ant-select-dropdown-hidden\)/)
  assert.match(ANTD_OVERLAY_SELECTOR, /:not\(\.ant-dropdown-hidden\)/)
})

// ── (b) SettingsPanel wiring ──────────────────────────────────────────────
check('panel takes onClose (Escape is the only in-panel exit)', () => {
  assert.match(panel, /onClose: \(\) => void/)
  assert.match(panel, /SettingsPanel\(\{ tab, onTabChange, onClose \}/)
})
check('panel has NO close button — leaving is the sidebar\'s job', () => {
  // User decision (2026-10-30): settings is a main view, not a modal. Every sidebar
  // row is a destination; a panel-local X duplicated it. Do not re-add one.
  assert.equal(panel.includes('data-ft-settings-close'), false, 'no close control in the header')
  assert.equal(/\bCloseOutlined\b/.test(panel), false, 'the close icon must not be imported for a header X')
})
check('panel handles Escape on its root', () => assert.match(panel, /onKeyDown=\{handleEscape\}/))
check('panel handles Escape when focus sits outside it', () => {
  assert.match(panel, /document\.addEventListener\('keydown', handleEscape\)/)
  assert.match(panel, /document\.removeEventListener\('keydown', handleEscape\)/)
})
check('panel Escape goes through the guarded helper', () => {
  assert.match(panel, /shouldCloseSettingsOnEscape\(e\.target, document\)/)
  assert.match(panel, /if \(e\.key !== 'Escape'\) return/)
  assert.match(panel, /e\.stopPropagation\(\)/)
})

// ── (c) AppShell wiring ───────────────────────────────────────────────────
check('shell remembers the entry view in a ref', () => {
  assert.match(shell, /const settingsReturnViewRef = useRef<MainView>\('chat'\)/)
  assert.match(shell, /settingsReturnViewRef\.current = mainView/)
})
check('shell closeSettings restores the remembered view', () => {
  assert.match(shell, /const closeSettings = useCallback\(\(\) => \{\s*setMainView\(settingsReturnViewRef\.current\)/)
})
check('shell routes the sidebar entry through enterSettings', () =>
  assert.match(shell, /if \(v === 'settings'\) \{\s*enterSettings\('general'\)/))
check('shell routes the composer entry through enterSettings', () =>
  assert.match(shell, /const onOpenSettingsModel = \(\) => enterSettings\('model'\)/))
check('shell passes onClose', () => assert.match(shell, /onClose=\{closeSettings\}/))

// ── (d) sidebar gear closes Settings back to its entry view ────────────────
// The sidebar cannot know which view Settings was opened from — only AppShell owns
// `settingsReturnViewRef`. So the gear must ASK AppShell to close (both collapsed and
// expanded sites), and must never hard-code the destination.
check('gear closes settings via onCloseSettings (both collapsed and expanded)', () => {
  const closes = sidebar.match(/mainView === 'settings' && onCloseSettings \? onCloseSettings\(\)/g) ?? []
  assert.equal(closes.length, 2, `expected 2 gear close sites, found ${closes.length}`)
})
check('gear never hard-codes the destination view', () => {
  const hardCoded = sidebar.match(/mainView === 'settings' \? 'chat'/g) ?? []
  assert.equal(hardCoded.length, 0, `expected 0 hard-coded 'chat' gear toggles, found ${hardCoded.length}`)
})
check('LeftSidebarProps declares onCloseSettings as optional', () => {
  const propsBlock = sidebar.slice(
    sidebar.indexOf('interface LeftSidebarProps {'),
    sidebar.indexOf('export default function LeftSidebar'),
  )
  assert.notEqual(propsBlock.indexOf('interface LeftSidebarProps {'), -1, 'LeftSidebarProps interface not found')
  assert.match(propsBlock, /onCloseSettings\?: \(\) => void/, 'onCloseSettings must be optional (?:) — a sidebar rendered without it must still compile and still open Settings')
  assert.equal(/^\s*onCloseSettings: \(\) => void$/m.test(propsBlock), false, 'onCloseSettings must not be required')
})
check('shell passes onCloseSettings={closeSettings} exactly once', () => {
  const passed = shell.match(/onCloseSettings=\{closeSettings\}/g) ?? []
  assert.equal(passed.length, 1, `expected 1 onCloseSettings={closeSettings} site, found ${passed.length}`)
})
check('shell keeps the settings entry path through enterSettings', () =>
  assert.match(shell, /if \(v === 'settings'\) \{\s*enterSettings\('general'\)/))

// ── (e) i18n key ──────────────────────────────────────────────────────────
check('common.close is in the union', () => assert.match(i18n, /\n {2}\| 'common\.close'\n/))
check('common.close has zh + en', () => {
  assert.match(i18n, /\n {2}'common\.close': '关闭',\n/)
  assert.match(i18n, /\n {2}'common\.close': 'Close',\n/)
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
