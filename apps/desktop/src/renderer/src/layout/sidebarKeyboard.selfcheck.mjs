#!/usr/bin/env node
/**
 * sidebarKeyboard.selfcheck — D2 "sidebar is unreachable by keyboard" (P1).
 *
 * Run (repo root):  node --import tsx apps/desktop/src/renderer/src/layout/sidebarKeyboard.selfcheck.mjs
 * (plain `node` also works: the TS block is then imported via node's own
 *  type-stripping fallback — the tsx path is simply the quiet one.)
 *
 * Measured defect (rig/probe-r6.mjs, chat view, fresh session list):
 *   navTotal 9  navFocusable 1   (the single hit was a plugin-injected row)
 *   rowTotal 21 rowsFocusable 0
 *   .ft-session-delete: 21 present, computed opacity 0, pointer-events none, no tabindex
 *   Tab walk: [Collapse sidebar] [Agents div] [New chat] [Delete] x21 … composer
 * → a keyboard-only user could not switch views or sessions at all, and had to Tab
 *   through 21 INVISIBLE Delete buttons to reach the composer.
 *
 * Why this file has two halves:
 *   1. BEHAVIOUR — the real helpers are extracted from LeftSidebar.tsx and imported
 *      (they are inline there because this lane may only touch three files). The
 *      key mapping, the aria-current value and the Delete tabindex are driven with
 *      plain event objects, so restoring the old behaviour goes red here, not just
 *      in a text grep.
 *   2. WIRING — the rows must actually USE those helpers: role="button",
 *      tabIndex={0}, aria-current, onKeyDown={sidebarRowKeyDown} on every nav and
 *      session row, Delete off the tab order, and the CSS reveal on :focus-within.
 *
 * The key handler deliberately dispatches `currentTarget.click()`, i.e. the exact
 * `onClick` route, so keyboard and mouse cannot drift apart; that is asserted too.
 *
 * #271 adds a third half — the bot's 3-dot menu in the brand row (编辑 / 删除).
 *
 * Negative controls (each must exit 1):
 *   FATIAO_SKB_MUT=pencil-back        the bottom-right .ft-sidebar-settings-btn returns
 *   FATIAO_SKB_MUT=menu-flat          the delete item stops consulting `canDeleteBot`
 *   FATIAO_SKB_MUT=menu-static-modal  the confirm falls back to the unthemed `Modal.confirm`
 *   FATIAO_SKB_MUT=menu-out-of-brand  the trigger leaves `.ft-sidebar-brand`
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const sidebarSrcRaw = readFileSync(join(here, 'LeftSidebar.tsx'), 'utf8')

/** #271 negative controls — see the header. Only the menu/footer legs read the
 *  mutated text, so a knob can never mask an unrelated green check. */
const MUT = process.env.FATIAO_SKB_MUT ?? ''
function mutatedSidebar(src) {
  if (!MUT) return src
  if (MUT === 'pencil-back') {
    return src.replace(
      '<div className="ft-sidebar-footer">',
      '<div className="ft-sidebar-footer"><Button className="ft-sidebar-settings-btn" />',
    )
  }
  if (MUT === 'menu-flat') return src.replace('disabled: !botDeleteAllowed,', 'disabled: false,')
  if (MUT === 'menu-static-modal') return src.replace('    modal.confirm({', '    Modal.confirm({')
  if (MUT === 'menu-out-of-brand') {
    return src.replace('className="ft-sidebar-brand"', 'className="ft-sidebar-brand moved"')
  }
  console.log(`  FAIL  unknown FATIAO_SKB_MUT=${MUT}`)
  process.exit(2)
}
const sidebarSrc = mutatedSidebar(sidebarSrcRaw)
// #252: the app-global nav rows (activity / library / plugins / settings + the
// plugin `shell.nav.item` rows) now live on BotRail, so half of the wiring this
// gate asserts is in that file. Both are the same contract.
const railSrc = readFileSync(join(here, 'BotRail.tsx'), 'utf8')
const cssSrc = readFileSync(join(here, '..', 'App.css'), 'utf8')

let passed = 0
let failed = 0
function check(name, fnOrCond, detail) {
  let ok = fnOrCond
  let extra = detail
  try {
    if (typeof fnOrCond === 'function') ok = fnOrCond()
  } catch (e) {
    ok = false
    extra = e && e.message ? e.message : String(e)
  }
  if (ok) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${extra === undefined ? '' : ` — ${String(extra).slice(0, 300)}`}`)
  }
}

// ── extract the inline helper block and import the REAL functions ─────────────
const BLOCK_START = 'export type SidebarRowActivation'
const BLOCK_END = 'interface LeftSidebarProps {'
function helperBlock(src) {
  const a = src.indexOf(BLOCK_START)
  const b = src.indexOf(BLOCK_END, a)
  if (a < 0 || b < 0 || b <= a) throw new Error('helper block anchors missing in LeftSidebar.tsx')
  return src.slice(a, b)
}

async function importHelpers(block) {
  const dir = mkdtempSync(join(tmpdir(), 'sidebarKeyboard-'))
  const file = join(dir, 'sidebarKeyboardHelpers.ts')
  writeFileSync(file, block)
  try {
    return await import(pathToFileURL(file).href) // tsx (or node's own TS support)
  } catch (e) {
    // No TS loader at all: strip the types ourselves and import the result.
    const { stripTypeScriptTypes } = await import('node:module')
    const js = stripTypeScriptTypes(block)
    return await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(js))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const helpers = await importHelpers(helperBlock(sidebarSrc))
const { sidebarRowKeyAction, sidebarRowKeyDown, sidebarAriaCurrent, sidebarDeleteTabIndex, sidebarPackNavRowAttrs, sidebarRowTabIndex, sidebarRowMove } = helpers

/** A plain stand-in for a React keyboard event on a row element. */
function rowEvent(key, { target, self } = {}) {
  const calls = { preventDefault: 0, click: 0 }
  const element = { click: () => { calls.click++ } }
  const ev = {
    key,
    target: target ?? element,
    currentTarget: self ?? element,
    preventDefault: () => { calls.preventDefault++ },
  }
  return { ev, calls, element }
}

// ── 1. the key mapping ────────────────────────────────────────────────────────
check('1 the helpers are exported as functions', () =>
  typeof sidebarRowKeyAction === 'function' &&
  typeof sidebarRowKeyDown === 'function' &&
  typeof sidebarAriaCurrent === 'function' &&
  typeof sidebarDeleteTabIndex === 'function' &&
  typeof sidebarPackNavRowAttrs === 'function' &&
  typeof sidebarRowTabIndex === 'function' &&
  typeof sidebarRowMove === 'function')

check('1 Enter activates', () => sidebarRowKeyAction('Enter') === 'activate', sidebarRowKeyAction('Enter'))
check('1 Space (U+0020) activates', () => sidebarRowKeyAction(' ') === 'activate', JSON.stringify(sidebarRowKeyAction(' ')))
check('1 legacy "Spacebar" activates', () => sidebarRowKeyAction('Spacebar') === 'activate', sidebarRowKeyAction('Spacebar'))
check(
  '1 everything else is inert (no runaway activation)',
  () => ['a', 'Tab', 'Escape', 'ArrowDown', 'Enter ', '', 'space'].every((k) => sidebarRowKeyAction(k) === 'none'),
  ['a', 'Tab', 'Escape', 'ArrowDown'].map((k) => `${k}=${sidebarRowKeyAction(k)}`).join(','),
)

// ── 2. the key handler: same route as onClick, Space must not scroll ──────────
check('2 Enter clicks the row exactly once AND prevents the default', () => {
  const { ev, calls } = rowEvent('Enter')
  sidebarRowKeyDown(ev)
  return calls.click === 1 && calls.preventDefault === 1
}, (() => { const { ev, calls } = rowEvent('Enter'); sidebarRowKeyDown(ev); return JSON.stringify(calls) })())

check('2 Space clicks the row exactly once AND prevents the default (no page/sidebar scroll)', () => {
  const { ev, calls } = rowEvent(' ')
  sidebarRowKeyDown(ev)
  return calls.click === 1 && calls.preventDefault === 1
}, (() => { const { ev, calls } = rowEvent(' '); sidebarRowKeyDown(ev); return JSON.stringify(calls) })())

check('2 legacy "Spacebar" behaves like Space', () => {
  const { ev, calls } = rowEvent('Spacebar')
  sidebarRowKeyDown(ev)
  return calls.click === 1 && calls.preventDefault === 1
})

check('2 a non-activation key neither clicks nor swallows the event', () => {
  const { ev, calls } = rowEvent('Tab')
  sidebarRowKeyDown(ev)
  return calls.click === 0 && calls.preventDefault === 0
}, JSON.stringify((() => { const { ev, calls } = rowEvent('Tab'); sidebarRowKeyDown(ev); return calls })()))

check('2 keys bubbling from a child control (rename Input / Delete) do not also activate the row', () => {
  const self = { click: () => { throw new Error('row must not be clicked') } }
  const { ev, calls } = rowEvent('Enter', { target: {}, self })
  sidebarRowKeyDown(ev)
  return calls.click === 0 && calls.preventDefault === 0
})

check(
  '2 the handler runs the SAME route as onClick (dispatches a real click, not a copy of the logic)',
  () => /e\.currentTarget\.click\(\)/.test(String(sidebarRowKeyDown)) &&
    !/dispatch\(/.test(String(sidebarRowKeyDown)) &&
    !/onMainViewChange/.test(String(sidebarRowKeyDown)),
  String(sidebarRowKeyDown).slice(0, 300),
)

// ── 3. aria-current: exactly the active row, absent otherwise ────────────────
check("3 aria-current is 'true' for the active row", () => sidebarAriaCurrent(true) === 'true', String(sidebarAriaCurrent(true)))
check('3 aria-current is absent (undefined) for every other row', () => sidebarAriaCurrent(false) === undefined, String(sidebarAriaCurrent(false)))

// ── 4. Delete tab order ──────────────────────────────────────────────────────
check('4 Delete is out of the tab order while its row is not focused', () => sidebarDeleteTabIndex(false) === -1, String(sidebarDeleteTabIndex(false)))
check('4 Delete becomes reachable once its row has focus', () => sidebarDeleteTabIndex(true) === 0, String(sidebarDeleteTabIndex(true)))

// ── 4b. plugin-drawn nav rows (Automation / Knowledge Base) ──────────────────
//
// Two of the nine destinations are rendered by PLUGIN PACKS as a bare
// `<div className="ft-nav-item" onClick>` with no role and no tabindex. The packs
// are out of this lane's file set, so the host upgrades those rows in place. The
// helper decides what to add; it must never wire a row that already has a role
// (double wiring = two key handlers = a double activation).
check('4b a role-less pack row is given role=button + tabIndex=0', () => {
  const plan = sidebarPackNavRowAttrs({ hasRole: false, active: false })
  return !!plan && plan.role === 'button' && plan.tabIndex === 0 && plan.ariaCurrent === null
}, JSON.stringify(sidebarPackNavRowAttrs({ hasRole: false, active: false })))

check('4b the active pack row gets aria-current, the others do not', () =>
  sidebarPackNavRowAttrs({ hasRole: false, active: true }).ariaCurrent === 'true' &&
  sidebarPackNavRowAttrs({ hasRole: false, active: false }).ariaCurrent === null)

check('4b a row that already declares a role is left alone (no double wiring)', () =>
  sidebarPackNavRowAttrs({ hasRole: true, active: true }) === null &&
  sidebarPackNavRowAttrs({ hasRole: true, active: false }) === null)

check('4b the host really upgrades the pack rows at runtime (effect + observer, not dead code)', () =>
  /root\.querySelectorAll<HTMLElement>\('\.ft-nav-item'\)/.test(railSrc) &&
  /const observer = new MutationObserver\(upgradeRows\)/.test(railSrc) &&
  /el\.addEventListener\('keydown'/.test(railSrc) &&
  /el\.setAttribute\('aria-current', 'true'\)/.test(sidebarSrc) &&
  /else el\.removeAttribute\('aria-current'\)/.test(sidebarSrc))

check('4b the pack rows go through the SAME key handler (no second copy of the mapping)', () =>
  /sidebarRowKeyDown\(\{[\s\S]{0,300}?currentTarget: el/.test(railSrc) &&
  !/if \(e\.key === 'Enter'/.test(railSrc))

// ── 5. TSX wiring: every nav row and the session row are real keyboard targets ─
/** The complete opening tag that owns the first `needle` (brace/quote aware). */
function openingTag(src, needle) {
  const at = src.indexOf(needle)
  if (at < 0) return null
  const open = src.lastIndexOf('<', at)
  let depth = 0
  let quote = null
  for (let i = open + 1; i < src.length; i++) {
    const ch = src[i]
    if (quote) { if (ch === quote) quote = null; continue }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (ch === '>' && depth === 0) return src.slice(open, i + 1)
  }
  return null
}
// #263: the sidebar keeps NO destination rows — 主对话 moved into the brand header
// (it is a bot's name, after all) and 机器人设置 into the brand row's 3-dot menu
// (#271). The app-global rows live on BotRail and are asserted in
// navOrder.selfcheck.mjs.
const navStart = sidebarSrc.indexOf('<div className="ft-sidebar-nav">')
const navEnd = sidebarSrc.indexOf('ft-sidebar-list-header', navStart)
const navRegion = navStart < 0 ? '' : sidebarSrc.slice(navStart, navEnd)
const navRowTags = navRegion
  .split('<div')
  .map((chunk) => '<div' + chunk)
  .filter((tag) => tag.includes('className={`ft-nav-item'))
/** #263 — the brand header's clickable island replaced the 主对话 nav row. */
const brandEntryTag = openingTag(sidebarSrc, 'className="ft-sidebar-bot-titles ft-sidebar-brand-entry"')
const rowTag = openingTag(sidebarSrc, 'className={`ft-session-item')
const deleteTag = openingTag(sidebarSrc, 'className="ft-session-delete"')

check('5 no nav rows remain in the sidebar (brand header + footer button took them)', () => navRowTags.length === 0, `found ${navRowTags.length}`)

check('5 no Ideas row remains in the expanded nav region (UI correction)', () =>
  !/nav\.ideas/.test(navRegion) && !/onMainViewChange\('ideas'\)/.test(navRegion))

check('5 the brand header entry is the 主对话 target: role + tabIndex + aria-current helper', () =>
  !!brandEntryTag &&
  brandEntryTag.includes('role="button"') &&
  brandEntryTag.includes('tabIndex={0}') &&
  /aria-current=\{sidebarAriaCurrent\([^)]*\)\}/.test(brandEntryTag) &&
  !/aria-current="true"/.test(navRegion),
  brandEntryTag === null ? 'brand entry tag not found' : brandEntryTag.slice(0, 240))

check('5 the brand header entry keeps onClick AND maps keys through the shared handler', () =>
  !!brandEntryTag &&
  /onClick=\{handleMainChat\}/.test(brandEntryTag) &&
  brandEntryTag.includes('onMouseDown={preventSidebarFocus}') &&
  brandEntryTag.includes('onKeyDown={sidebarRowKeyDown}'),
  brandEntryTag === null ? 'brand entry tag not found' : 'missing onClick / onMouseDown / onKeyDown')

// The brand row is a window drag region and a drag region receives NO pointer events,
// so the entry has to punch a `no-drag` hole or the click never fires (mouse path).
check('5 the brand header entry is a no-drag island inside the drag region', () => {
  const rule = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '').match(/\.ft-sidebar-brand-entry\s*\{([^}]*)\}/)
  return !!rule && /-webkit-app-region:\s*no-drag/.test(rule[1])
}, 'the entry sits inside `-webkit-app-region: drag` ⇒ unclickable')

check('5 the session row declares role="button" + a ROVING tabIndex + aria-current', () =>
  !!rowTag &&
  rowTag.includes('role="button"') &&
  rowTag.includes('tabIndex={sidebarRowTabIndex(rovingId === s.id)}') &&
  /aria-current=\{sidebarAriaCurrent\(isActive\)\}/.test(rowTag),
  rowTag === null ? 'session row tag not found' : rowTag.slice(0, 240))

check('5 the session row keeps onMouseDown={preventSidebarFocus} (mouse path unchanged) and adds the key handler', () =>
  !!rowTag &&
  rowTag.includes('onMouseDown={preventSidebarFocus}') &&
  // The row delegates to `onSessionRowKeyDown` (arrows) which falls through to the
  // shared `sidebarRowKeyDown` for Enter/Space — assert BOTH links exist.
  /onKeyDown=\{\(e\) => onSessionRowKeyDown\(e, s\.id\)\}/.test(rowTag) &&
  /sidebarRowKeyDown\(e\)/.test(sidebarSrc) &&
  rowTag.includes('onClick={'),
  rowTag === null ? 'session row tag not found' : 'missing onMouseDown/onKeyDown/onClick')

// ── 4c. roving tabindex: the session list owns exactly ONE Tab stop ─────────
// Measured regression (h2.mjs H13, 41 sessions): every row had tabIndex={0}, so Tab
// stopped 41 times in the list and the composer sat at stop #101. The row tabindex
// must therefore be a function of "is this the roving row", not the literal 0.
check('4c only the roving row is a Tab stop', () =>
  sidebarRowTabIndex(true) === 0 && sidebarRowTabIndex(false) === -1,
  `${sidebarRowTabIndex(true)},${sidebarRowTabIndex(false)}`)

check('4c exactly one stop for a list of any length', () => {
  for (const n of [1, 2, 26, 41, 200]) {
    const stops = Array.from({ length: n }, (_, i) => sidebarRowTabIndex(i === 0)).filter((t) => t === 0)
    if (stops.length !== 1) return false
  }
  return true
})

check('4c ArrowDown/ArrowUp move inside the list, every other key does not', () =>
  sidebarRowMove('ArrowDown') === 1 && sidebarRowMove('ArrowUp') === -1 &&
  ['Enter', ' ', 'Tab', 'Escape', 'a', ''].every((k) => sidebarRowMove(k) === 0),
  ['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].map((k) => `${k}=${sidebarRowMove(k)}`).join(','))

check('4c the row does not hard-code tabIndex={0} any more (the regression itself)', () =>
  !!rowTag && !/tabIndex=\{0\}/.test(rowTag) && rowTag.includes('sidebarRowTabIndex('),
  rowTag === null ? 'session row tag not found' : 'still a literal tabIndex={0}')

// Current wiring (cross-group): ArrowUp/Down walk EVERY visible session row inside the
// `.ft-sidebar-list` container — not only the siblings of the focused row — so the caret
// crosses group boundaries (expanded project groups + the default group) in one stop.
// The previous per-row `querySelector(`[data-session-id="${next.id}"]`)?.focus()` only
// reached same-parent siblings and stranded focus at a group edge.
check('4c the arrow keys actually move focus to the next row element', () =>
  /data-session-id=\{s\.id\}/.test(sidebarSrc) &&
  /e\.currentTarget\.closest\('\.ft-sidebar-list'\)/.test(sidebarSrc) &&
  /listContainer\.querySelectorAll<HTMLElement>\('\[data-session-id\]'\)/.test(sidebarSrc) &&
  /allRows\.findIndex\(row => row\.getAttribute\('data-session-id'\) === id\)/.test(sidebarSrc) &&
  /const nextRow = allRows\[nextIndex\]/.test(sidebarSrc) &&
  /setRovingRowId\(nextRow\.getAttribute\('data-session-id'\) \?\? null\)/.test(sidebarSrc) &&
  /nextRow\.focus\(\)/.test(sidebarSrc),
  'cross-group focus move wiring missing')

check('5 the session row tracks focus so its Delete can join the tab order', () =>
  !!rowTag &&
  /onFocus=\{\(\) => \{[^}]*setKeyboardRowId\(s\.id\)/.test(rowTag) &&
  rowTag.includes('onBlur={(e) => handleRowBlur(s.id, e)}'),
  rowTag === null ? 'session row tag not found' : 'missing onFocus/onBlur')

check('5 the row blur is a real one (focus moving inside the row keeps it "focused")', () =>
  /handleRowBlur = \(sessionId: string, e: ReactFocusEvent<HTMLDivElement>\) => \{[\s\S]{0,400}currentTarget\.contains\(next\)/.test(sidebarSrc),
  'handleRowBlur no longer checks relatedTarget containment')

check('5 Delete is off the tab order unless its own row is focused', () =>
  !!deleteTag && deleteTag.includes('tabIndex={sidebarDeleteTabIndex(keyboardRowId === s.id)}'),
  deleteTag === null ? 'Delete button tag not found' : deleteTag.slice(0, 200))

check('5 the plugin nav outlet moved to the rail exactly once (sidebar has none left)', () =>
  (railSrc.match(/name="shell\.nav\.item"/g) || []).length === 1 &&
  !sidebarSrc.includes('name="shell.nav.item"'),
  `rail outlets: ${(railSrc.match(/name="shell\.nav\.item"/g) || []).length} / sidebar: ${(sidebarSrc.match(/name="shell\.nav\.item"/g) || []).length}`)

check('5 the collapse toggle (rail) / new-chat button / 3-dot menu are not restyled (still antd <Button>)', () =>
  /className="ft-sider-collapse-btn ft-rail-toggle"/.test(railSrc) &&
  /title=\{t\(locale, 'nav\.newSession'\)\}/.test(sidebarSrc) &&
  /className="ft-sidebar-bot-menu-btn"/.test(sidebarSrc) &&
  // #271 — the bottom-right pencil is GONE: 机器人设置 is the brand row's 3-dot menu.
  !/ft-sidebar-settings-btn/.test(sidebarSrc))

// ── 6. CSS: reveal on :focus-within + one focus ring, nothing else ───────────
function cssRules(text) {
  const cssText = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  let start = 0
  for (let i = 0; i < cssText.length; i++) {
    if (cssText[i] === '{') {
      const selector = cssText.slice(start, i).trim()
      let depth = 1
      let j = i + 1
      while (j < cssText.length && depth > 0) {
        if (cssText[j] === '{') depth++
        else if (cssText[j] === '}') depth--
        j++
      }
      if (!selector.startsWith('@')) {
        out.push({
          selectors: selector.split(',').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean),
          body: cssText.slice(i + 1, j - 1),
        })
      }
      i = j - 1
      start = i + 1
    } else if (cssText[i] === '}') {
      start = i + 1
    }
  }
  return out
}
const rules = cssRules(cssSrc)
const ruleFor = (sel) => rules.find((r) => r.selectors.includes(sel))
const ruleContaining = (frag) => rules.filter((r) => r.selectors.some((s) => s.includes(frag)))

const hiddenRule = ruleFor('.ft-session-item .ft-session-delete')
check('6 Delete is still visually hidden at rest (opacity 0 + pointer-events none)', () =>
  !!hiddenRule && /opacity:\s*0\b/.test(hiddenRule.body) && /pointer-events:\s*none/.test(hiddenRule.body),
  hiddenRule ? hiddenRule.body.replace(/\s+/g, ' ').trim() : 'rule not found')

const revealRule = ruleFor('.ft-session-item:focus-within .ft-session-delete')
check('6 Delete is revealed for keyboard users on :focus-within (as well as :hover)', () =>
  !!revealRule && /opacity:\s*1\b/.test(revealRule.body) && /pointer-events:\s*auto/.test(revealRule.body),
  revealRule ? revealRule.body.replace(/\s+/g, ' ').trim() : 'rule not found')

const hoverRevealRule = ruleFor('.ft-session-item:hover .ft-session-delete')
check('6 the mouse :hover reveal still exists (unchanged behaviour)', () =>
  !!hoverRevealRule && /opacity:\s*1\b/.test(hoverRevealRule.body),
  hoverRevealRule ? hoverRevealRule.body.replace(/\s+/g, ' ').trim() : 'rule not found')

const ringRule = rules.find(
  (r) => r.selectors.includes('.ft-nav-item:focus-visible') && r.selectors.includes('.ft-session-item:focus-visible'),
)
check('6 ONE focus ring rule covers both row classes', () => !!ringRule, ruleContaining(':focus-visible').map((r) => r.selectors.join(', ')).join(' || ').slice(0, 300))
check('6 the ring is the shared --ft-focus outline, no new colours', () =>
  !!ringRule && /outline:\s*2px solid var\(--ft-focus\)/.test(ringRule.body) && /outline-offset:\s*-2px/.test(ringRule.body),
  ringRule ? ringRule.body.replace(/\s+/g, ' ').trim() : 'rule not found')

check('6 the row rules were NOT restyled beyond the ring (no new background/border/padding on focus)', () => {
  const focusRules = ruleContaining(':focus-visible').filter(
    (r) => r.selectors.some((s) => /^\.ft-(nav|session)-item:focus-visible$/.test(s)),
  )
  return focusRules.every((r) => !/background|border|padding|margin|color:/.test(r.body))
})

// ── 7. behavioural: the Tab walk the probe measured ──────────────────────────
//
// Old behaviour (21 rows, no row focus): every row was unfocusable and every
// Delete button was in the tab order → the walk hit 21 invisible Deletes before
// the composer. Rebuild that walk from the two helpers and assert the new shape.
function tabWalk({ focusableRows, focusedRow }) {
  const walk = []
  for (let i = 0; i < focusableRows; i++) {
    walk.push({ what: 'row', i })
    const ti = sidebarDeleteTabIndex(focusedRow === i)
    if (ti >= 0) walk.push({ what: 'delete', i })
  }
  return walk
}

check('7 with no row focused, Tab never stops on a hidden Delete button', () => {
  const walk = tabWalk({ focusableRows: 21, focusedRow: null })
  return walk.length === 21 && walk.every((s) => s.what === 'row')
}, () => JSON.stringify(tabWalk({ focusableRows: 21, focusedRow: null }).filter((s) => s.what === 'delete')))

check('7 with a row focused, exactly one Delete becomes reachable and it follows its own row', () => {
  const walk = tabWalk({ focusableRows: 21, focusedRow: 7 })
  const dels = walk.filter((s) => s.what === 'delete')
  return dels.length === 1 && dels[0].i === 7 && walk[walk.findIndex((s) => s.what === 'delete') - 1].i === 7
}, JSON.stringify(tabWalk({ focusableRows: 21, focusedRow: 7 }).slice(12, 18)))

check('7 focus leaving a row (focusedRow null again) hides its Delete from the Tab walk again', () => {
  const afterBlur = tabWalk({ focusableRows: 21, focusedRow: null })
  const whileFocused = tabWalk({ focusableRows: 21, focusedRow: 3 })
  return afterBlur.length === 21 && whileFocused.length === 22
}, `blur=${tabWalk({ focusableRows: 21, focusedRow: null }).length} focused=${tabWalk({ focusableRows: 21, focusedRow: 3 }).length}`)

check('7 no row ever contributes more than one Delete stop (no duplicate reachability)', () => {
  for (let i = 0; i < 21; i++) {
    const dels = tabWalk({ focusableRows: 21, focusedRow: i }).filter((s) => s.what === 'delete')
    if (dels.length !== 1) return false
  }
  return true
})

// ── 8. #271 — the bot's 3-dot menu is a real keyboard/pointer target in the brand ──
//
// The bottom-right pencil is gone, so 编辑 / 删除 are now ONE dropdown in the brand
// row. Two things can silently break there and neither is a compile error: the
// trigger sits inside the window drag region (a drag region swallows the click), and
// `default` is immutable (the delete item must not fire). Both are driven for real:
// `canDeleteBot` is the SAME pure rule `BotConfigView` uses, and the CSS rule is the
// same `no-drag` hole the name island punches.
const botModel = await import('../bots/botConfigModel.ts')
/** The trigger is a self-closing `<Button … />` with nested `<MoreOutlined />`
 *  inside, so a naive first-`/>` scan stops at the icon. Anchor on the LAST
 *  attribute the button declares and close on the `/>` that follows it. */
const botMenuTag = /<Button[\s\S]*?className="ft-sidebar-bot-menu-btn"[\s\S]*?aria-haspopup="menu"[\s\S]*?\/>/.exec(
  sidebarSrc,
)?.[0] ?? null
const botMenuRegion = sidebarSrc.slice(
  sidebarSrc.indexOf('className="ft-sidebar-brand"'),
  sidebarSrc.indexOf('<div className="ft-sidebar-nav">'),
)

check('8 the 3-dot menu button exists ONCE, in the brand row, right of the name', () => {
  const tags = sidebarSrc.match(/className="ft-sidebar-bot-menu-btn"/g) ?? []
  const brand = sidebarSrc.indexOf('className="ft-sidebar-brand"')
  const name = sidebarSrc.indexOf('className="ft-sidebar-bot-titles ft-sidebar-brand-entry"')
  const trigger = sidebarSrc.indexOf('className="ft-sidebar-bot-menu-btn"')
  const nav = sidebarSrc.indexOf('<div className="ft-sidebar-nav">')
  return tags.length === 1 && brand >= 0 && brand < name && name < trigger && trigger < nav
}, 'expected exactly one trigger, between the bot name and the nav cluster')

check('8 the trigger is a 3-dot icon button with an aria-label (keyboard + screen reader)', () =>
  !!botMenuTag &&
  /icon=\{<MoreOutlined \/>\}/.test(botMenuTag) &&
  /aria-label=\{t\(locale, 'bot\.menu'\)\}/.test(botMenuTag) &&
  /type="text"/.test(botMenuTag),
  botMenuTag === null ? 'trigger tag not found' : botMenuTag.slice(0, 240))

check('8 the trigger punches a no-drag hole in the header drag region', () => {
  const rule = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '').match(/\.ft-sidebar-brand \.ft-sidebar-bot-menu-btn\s*\{([^}]*)\}/)
  return !!rule && /-webkit-app-region:\s*no-drag/.test(rule[1])
}, 'the brand row is `-webkit-app-region: drag` ⇒ the click never arrives')

check('8 the menu offers 编辑 (onOpenBotConfig) and 删除 (themed confirm) — #276: unconditionally', () =>
  /<Dropdown/.test(botMenuRegion) &&
  /items: botMenuItems/.test(botMenuRegion) &&
  /if \(key === 'edit'\) onOpenBotConfig\(\)/.test(botMenuRegion) &&
  /requestBotDelete/.test(botMenuRegion) &&
  // the item list itself (built above the markup) carries both keys.
  /const botMenuItems: MenuProps\['items'\]/.test(sidebarSrc) &&
  /key: 'edit'/.test(sidebarSrc) &&
  /key: 'delete'/.test(sidebarSrc) &&
  /label: t\(locale, 'common\.edit'\)/.test(sidebarSrc) &&
  // #276 — there is no groups mode left to hide the menu behind, so the 3-dot
  // trigger must NOT be wrapped in a conditional any more.
  !/groupsMode/.test(botMenuRegion),
  'menu wiring missing from the brand row')

check('8 delete is locked only for the last remaining bot (the SAME pure rule as BotConfigView)', () =>
  // Behaviour first: the rule itself.
  botModel.canDeleteBot('default', 1) === false &&
  botModel.canDeleteBot('default', 2) === true &&
  botModel.canDeleteBot('bot_abc', 1) === false &&
  botModel.canDeleteBot('bot_abc', 2) === true &&
  // …then the menu really consults it, and the handler refuses even if it is bypassed.
  /const botDeleteAllowed = canDeleteBot\(activeBotId, bots\)/.test(sidebarSrc) &&
  /disabled: !botDeleteAllowed/.test(sidebarSrc) &&
  /if \(!canDeleteBot\(activeBotId, bots\)\) return/.test(sidebarSrc) &&
  /mainChatAfterBotDelete\(activeBotId, bots\)/.test(sidebarSrc) &&
  /bot\.delete\.lastLocked/.test(sidebarSrc),
  'the last-bot rule must drive the menu, the early return and the landing')

check('8 delete confirms through the themed `App.useApp()` modal, never static `Modal.confirm`', () =>
  /const \{ message, modal \} = App\.useApp\(\)/.test(sidebarSrc) &&
  /    modal\.confirm\(\{/.test(sidebarSrc) &&
  !/\bModal\.confirm\(/.test(sidebarSrc) &&
  /okButtonProps: \{ danger: true \}/.test(sidebarSrc) &&
  /window\.api\.bots\.delete\(activeBotId\)/.test(sidebarSrc) &&
  /onBotDeleted\?\.\(mainChatAfterBotDelete\(activeBotId, bots\), nextBotId \|\| undefined\)/.test(sidebarSrc),
  'the delete cascade / landing lost its wiring')

check('8 the cascade warning lists every impact row BotConfigView lists', () =>
  /DELETE_IMPACT_KEYS\.map/.test(sidebarSrc) &&
  /t\(locale, `bot\.delete\.impact\.\$\{key\}`\)/.test(sidebarSrc),
  'the confirm no longer spells out what goes with the bot')

console.log(`\nlayout/sidebarKeyboard.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
