#!/usr/bin/env node
/**
 * QA-1029 F1 — "Settings has a way out" gate.
 *
 * Run (repo root):  node --import tsx apps/desktop/src/renderer/src/layout/settingsEscape.selfcheck.mjs
 * (the repo runner invokes it exactly like that; it needs tsx because it imports the
 *  REAL `./settingsEscape.ts`. No react / electron / DOM involved.)
 *
 * What it pins:
 *   (a) the Escape truth table — a *text* field (text-entry input/textarea/select/
 *       contenteditable) or an open antd overlay owns the key, everything else closes
 *       the panel. Non-text inputs (antd `Segmented`'s radio, plus checkbox/button/
 *       range/...) must NOT own it: that was QA-1101 D3, Settings stuck open after any
 *       segmented control was clicked;
 *   (b) SettingsPanel renders a close control carrying `data-ft-settings-close="1"` and
 *       the `common.close` label, takes the `onClose` prop, and wires Escape on its root
 *       (+ a document listener, because the sidebar gear never moves focus);
 *   (c) AppShell remembers the entry view in a ref, routes BOTH entry points through
 *       `enterSettings`, and passes `onClose={closeSettings}`;
 *   (d) #263 moved the window Settings entry out of the sidebar (rail icon in, Escape
 *       out) — the sidebar must not grow a second entry point.
 *       remembered entry view) and never fall back to the old hard-coded 'chat'.
 *   (e) `common.close` exists in the i18n union and in both zh + en dictionaries.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ANTD_OVERLAY_SELECTOR,
  TEXT_ENTRY_INPUT_TYPES,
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

// ── (a2) QA-1101 D3 — only *text* fields own Escape ────────────────────────
// antd `Segmented` renders a real `<input type="radio">` that takes focus on click.
// The old rule ("any INPUT owns the key") left Settings unclosable after any
// segmented control was used. The type list lives in ONE exported constant.
check('the text-entry type list is exactly the seven HTML text types', () =>
  assert.deepEqual([...TEXT_ENTRY_INPUT_TYPES], ['text', 'search', 'email', 'url', 'tel', 'password', 'number']))

const inputTarget = (type, extra = {}) => ({ tagName: 'INPUT', type, getAttribute: (name) => (name === 'type' ? type : null), ...extra })

const NON_TEXT_INPUT_TYPES = [
  'radio', 'checkbox', 'button', 'submit', 'reset', 'range', 'color', 'file',
  'date', 'time', 'datetime-local', 'month', 'week', 'image', 'hidden',
]
for (const type of NON_TEXT_INPUT_TYPES) {
  check(`input[type=${type}] does NOT own the key`, () => assert.equal(escapeIsOwnedByField(inputTarget(type)), false))
  check(`input[type=${type}] lets Escape close the panel`,
    () => assert.equal(shouldCloseSettingsOnEscape(inputTarget(type), none), true))
}

for (const type of TEXT_ENTRY_INPUT_TYPES) {
  check(`input[type=${type}] owns the key`, () => assert.equal(escapeIsOwnedByField(inputTarget(type)), true))
  check(`input[type=${type}] blocks the close`,
    () => assert.equal(shouldCloseSettingsOnEscape(inputTarget(type), none), false))
}

check('a missing type defaults to text and owns the key', () =>
  assert.equal(escapeIsOwnedByField({ tagName: 'INPUT', getAttribute: () => null }), true))
check('an empty type defaults to text and owns the key', () =>
  assert.equal(escapeIsOwnedByField(inputTarget('')), true))
check('a missing type blocks the close', () =>
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'INPUT' }, none), false))
check('the type is matched case-insensitively (attribute TEXT)', () =>
  assert.equal(escapeIsOwnedByField(inputTarget('TEXT')), true))
check('the type is matched case-insensitively (RADIO does not own it)', () =>
  assert.equal(escapeIsOwnedByField(inputTarget('RADIO')), false))
check('the type is trimmed (" Text ")', () => assert.equal(escapeIsOwnedByField(inputTarget(' Text ')), true))
check('a `type` property (no getAttribute) is honoured', () =>
  assert.equal(escapeIsOwnedByField({ tagName: 'INPUT', type: 'Email' }), true))
check('a radio `type` property (no getAttribute) does not own it', () =>
  assert.equal(escapeIsOwnedByField({ tagName: 'INPUT', type: 'radio' }), false))
check('the attribute wins over a stale `type` property', () =>
  assert.equal(escapeIsOwnedByField({ tagName: 'INPUT', type: 'text', getAttribute: () => 'radio' }), false))
check('a non-string type falls back to text (owns the key)', () =>
  assert.equal(escapeIsOwnedByField({ tagName: 'INPUT', getAttribute: () => null, type: 42 }), true))
check('missing attribute + text property owns the key', () =>
  assert.equal(escapeIsOwnedByField({ tagName: 'INPUT', getAttribute: () => null, type: 'text' }), true))
check('missing attribute + radio property does NOT own the key', () =>
  assert.equal(escapeIsOwnedByField({ tagName: 'INPUT', getAttribute: () => null, type: 'radio' }), false))

// The other half of the rule must not regress.
check('textarea blocks the close', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'TEXTAREA' }, none), false))
check('select blocks the close', () => assert.equal(shouldCloseSettingsOnEscape({ tagName: 'SELECT' }, none), false))
check('contenteditable blocks the close', () =>
  assert.equal(shouldCloseSettingsOnEscape({ tagName: 'DIV', isContentEditable: true }, none), false))
check('a non-text input does not open the door while an overlay is up', () =>
  assert.equal(shouldCloseSettingsOnEscape(inputTarget('radio'), openOverlay), false))

// Regression guard for the field rule: a segmented WRAPPER whose focused descendant is a
// text input must still block. (The helper is pure on the target shape, and the target
// here IS the focused text input living inside antd's segmented wrapper.)
check('a segmented wrapper holding a focused text input still blocks', () => {
  const focusedInsideSegmented = {
    tagName: 'INPUT',
    type: 'text',
    className: 'ant-segmented-item-input',
    getAttribute: () => 'text',
    closest: (sel) => (sel === '.ant-segmented' ? { tagName: 'DIV' } : null),
  }
  assert.equal(escapeIsOwnedByField(focusedInsideSegmented), true)
  assert.equal(shouldCloseSettingsOnEscape(focusedInsideSegmented, none), false)
})
check('antd segmented radio (the D3 repro shape) closes the panel', () => {
  const segmentedRadio = {
    tagName: 'INPUT',
    type: 'radio',
    className: 'ant-segmented-item-input',
    getAttribute: () => 'radio',
    closest: () => ({ tagName: 'DIV', className: 'ant-segmented' }),
  }
  assert.equal(escapeIsOwnedByField(segmentedRadio), false)
  assert.equal(shouldCloseSettingsOnEscape(segmentedRadio, none), true)
})
// Purity guard: the helper reads the target's own shape only — it must never walk
// ancestors. The wrapper itself (document.activeElement is the input, not the
// wrapper) is a plain DIV and closes the panel either way.
check('the helper does not walk up to a segmented ancestor', () => {
  const wrapperOnly = {
    tagName: 'DIV',
    isContentEditable: false,
    className: 'ant-segmented',
    getAttribute: () => null,
  }
  assert.equal(escapeIsOwnedByField(wrapperOnly), false)
  assert.equal(shouldCloseSettingsOnEscape(wrapperOnly, none), true)
})

// ── (b) SettingsPanel wiring ──────────────────────────────────────────────
check('panel takes onClose (Escape is the only in-panel exit)', () => {
  assert.match(panel, /onClose: \(\) => void/)
  // The panel keeps a small, explicit prop surface: the three shell-owned props plus
  // the Steam-bonus OAuth-login intent. `onClose` must stay one of them — but extra
  // props are allowed, so anchor on the leading three and stop before the closing brace.
  assert.match(panel, /SettingsPanel\(\{\s*tab,\s*onTabChange,\s*onClose\b[\s\S]{0,400}?\}: SettingsPanelProps\)/)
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
check('shell routes the composer entry through enterSettings', () => {
  // The handler grew a body (it reads `CustomEvent<OpenSettingsModelDetail>.detail`
  // to pre-select the OAuth provider carried by the Steam bonus banner), so a
  // single-line `() => enterSettings('model')` regex would stop matching for a
  // reason that has nothing to do with the route. Pin the route itself: whatever
  // the body does first, the jump must still end in `enterSettings('model')` and
  // must never reach for `setMainView` (that would skip the remembered-view ref
  // and the tab reset `enterSettings` owns).
  const at = shell.indexOf('const onOpenSettingsModel =')
  assert.notEqual(at, -1, 'the composer entry handler disappeared')
  const rest = shell.slice(at)
  const end = rest.indexOf('window.addEventListener(OPEN_SETTINGS_MODEL_EVENT')
  assert.notEqual(end, -1, 'the composer entry handler is no longer registered')
  const handler = rest.slice(0, end)
  assert.ok(handler.includes("enterSettings('model')"), 'the composer entry no longer routes through enterSettings(\'model\')')
  assert.equal(/\bsetMainView\s*\(/.test(handler), false, 'the composer entry bypasses enterSettings via setMainView')
})
check('shell passes onClose', () => assert.match(shell, /onClose=\{closeSettings\}/))

// ── (d) #263: the sidebar no longer owns the Settings gear ──────────────────
// The window Settings page moved out of the sidebar: its entry is the rail's
// 设置 icon, its exit is the panel's own × (`data-ft-settings-close`) plus Escape,
// and the sidebar's bottom-right button is Bot Settings (pencil). What has to stay
// true is that nobody re-grows a second Settings entry point here — a stale one
// would toggle the wrong page.
check('#263 the sidebar carries no window-Settings entry or close path', () => {
  const closes = sidebar.match(/onCloseSettings\(\)/g) ?? []
  assert.equal(closes.length, 0, `the sidebar must not own the Settings close path (found ${closes.length})`)
  assert.ok(!/onMainViewChange\('settings'\)/.test(sidebar), 'the sidebar must not route to the window Settings page')
  assert.ok(!/'nav\.settings'/.test(sidebar), 'the sidebar must not label a window-Settings control')
})
check('#263 the window Settings page closes through Escape (no header ×, no sidebar gear)', () => {
  // #263 removed the sidebar gear; `SettingsPanel` carries no close control on purpose
  // (`data-ft-settings-close` is asserted ABSENT above). Escape + AppShell's
  // `closeSettings` are the whole exit path, so both links must stay.
  assert.match(panel, /const handleEscape = useCallback\([\s\S]{0,300}?onClose\(\)/, 'the Escape path lost its close call')
  assert.match(panel, /document\.addEventListener\('keydown', handleEscape\)/, 'the document route is what catches <body> focus')
  assert.match(shell, /onClose=\{closeSettings\}/, 'AppShell stopped handing the close to the panel')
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

// ── (f) #271: the sidebar's bot doors are the brand 3-dot menu ───────────────
// The bottom-right pencil used to occupy the footer. It is gone; 编辑 / 删除 are
// ONE dropdown right of the bot's name. Two things must stay true or this file
// goes blind again: the menu must never become a second window-Settings entry
// (that is the drift (d) exists for), and it must stay a door IN — Escape / the
// panel's own handler remain the only way OUT of Settings.
const MENU_MUT = process.env.FATIAO_SET_ESC_MUT ?? ''
if (MENU_MUT && MENU_MUT !== 'menu-settings') {
  console.error('unknown FATIAO_SET_ESC_MUT=' + MENU_MUT)
  process.exit(2)
}
const menuSidebar =
  MENU_MUT === 'menu-settings'
    ? sidebar.replace("if (key === 'edit') onOpenBotConfig()", "if (key === 'edit') onMainViewChange('settings')")
    : sidebar
const sidebarCss = read('..', 'App.css')

check('#271 the footer pencil is gone (the menu is the ONE bot-settings door here)', () => {
  assert.equal(/ft-sidebar-settings-btn/.test(menuSidebar), false, 'the bottom-right pencil came back')
  const footer = menuSidebar.slice(menuSidebar.indexOf('ft-sidebar-footer'))
  assert.equal(/onOpenBotConfig/.test(footer), false, 'the footer still carries a bot-settings door')
})
check('#271 the brand 3-dot menu exists and offers edit + delete', () => {
  const at = menuSidebar.indexOf('className="ft-sidebar-brand"')
  const nav = menuSidebar.indexOf('<div className="ft-sidebar-nav">', at)
  assert.ok(at > 0 && nav > at, 'brand row anchors missing')
  const brand = menuSidebar.slice(at, nav)
  assert.match(brand, /className="ft-sidebar-bot-menu-btn"/, 'the trigger disappeared')
  assert.match(brand, /<Dropdown/, 'the trigger must open a real menu')
  assert.match(brand, /if \(key === 'edit'\) onOpenBotConfig\(\)/, '编辑 must open Bot Settings')
  assert.match(brand, /requestBotDelete/, '删除 must go through the confirm')
})
check('#271 the menu adds no window-Settings entry to this column', () => {
  // Mutation: 编辑 routes to the window Settings view — a second entry point with a
  // different close path, exactly the drift (d) is here to stop.
  assert.equal(/onMainViewChange\('settings'\)/.test(menuSidebar), false, 'the menu routes to the window Settings page')
  assert.equal(/'nav\.settings'/.test(menuSidebar), false, 'the menu labels a window-Settings control')
  assert.equal((menuSidebar.match(/onCloseSettings\(\)/g) ?? []).length, 0, 'the menu became a Settings close path')
})
check('#271 the 3-dot trigger punches a no-drag hole (its row is the drag region)', () => {
  const rule = sidebarCss.replace(/\/\*[\s\S]*?\*\//g, '').match(/\.ft-sidebar-brand \.ft-sidebar-bot-menu-btn\s*\{([^}]*)\}/)
  assert.ok(rule, 'missing `.ft-sidebar-brand .ft-sidebar-bot-menu-btn` rule')
  assert.match(rule[1], /-webkit-app-region:\s*no-drag/)
})
check('#271 the header block is left-aligned, not spaced apart', () => {
  const rule = sidebarCss.replace(/\/\*[\s\S]*?\*\//g, '').match(/\.ft-sidebar-brand\s*\{([^}]*)\}/)
  assert.ok(rule, 'missing `.ft-sidebar-brand` rule')
  assert.match(rule[1], /justify-content:\s*flex-start;/)
  // …and the darwin traffic-light clearance survives the realignment. #271: it is
  // VERTICAL now — the BotRail already owns x=0..52px, so a `padding-left` counted the
  // rail twice and pushed the logo to x=130px (real macOS measurement).
  const darwin = sidebarCss.match(/html\[data-platform="darwin"\] \.ft-sidebar-brand\s*\{([^}]*)\}/)
  assert.ok(darwin, 'missing the darwin `.ft-sidebar-brand` override')
  assert.match(darwin[1], /padding-top:\s*40px;/)
  assert.match(
    darwin[1],
    /padding-(?:left|inline-start):\s*16px;/,
    'flush-left with the search box below (logical padding-inline-start accepted)',
  )
  // Comments stripped: the rule's own comment quotes the old value it explains.
  const live = sidebarCss.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(/padding-(?:left|inline-start):\s*78px/.test(live), false, 'the 78px dead band is back')
})

// ── (e) i18n key ──────────────────────────────────────────────────────────
check('common.close is in the union', () => assert.match(i18n, /\n {2}\| 'common\.close'\n/))
check('common.close has zh + en', () => {
  assert.match(i18n, /\n {2}'common\.close': '关闭',\n/)
  assert.match(i18n, /\n {2}'common\.close': 'Close',\n/)
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
