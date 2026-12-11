// #283 selfcheck — Default group cleanup, CSS alignment, collapse guards
// run: node --import tsx apps/desktop/src/renderer/src/layout/LeftSidebar.issue283.selfcheck.mjs
//
// Lane U1 tightened checks 1/3: the Default ("默认") group header is a STATIC
// section label — always expanded, no ▶ chevron, no role="button"/aria-expanded/
// tabIndex/onClick/onKeyDown, no 3-dot menu — and its session children render
// unconditionally (no `isExpanded` gate). Named project folders stay collapsible.
// Negative control: put `expandedGroups.has('')` + the chevron/toggle row back and
// checks 1 and 3 go red (observed: 3 failures, exit 1).

import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'

const file = readFileSync('apps/desktop/src/renderer/src/layout/LeftSidebar.tsx', 'utf8')
const css = readFileSync('apps/desktop/src/renderer/src/App.css', 'utf8')
const i18nZh = readFileSync('apps/desktop/src/renderer/src/i18n/i18n.ts', 'utf8')
const i18nEn = readFileSync('apps/desktop/src/renderer/src/i18n/i18n.ts', 'utf8')

let passed = 0
let failed = 0

function pass(name) {
  console.log(`✓ ${name}`)
  passed++
}

function fail(name, reason) {
  console.log(`✗ ${name}: ${reason}`)
  failed++
}

// Lane U1 — the Default group header is a STATIC, always-expanded section label.
// Two slices, both anchored on the header marker:
//   · headerRegion  — the group guard + the header row only (no session children),
//     so `role="button"` / `onClick` on a session row cannot leak into the check;
//   · defaultGroupSlice — the whole group, used to prove the children are rendered
//     unconditionally. Both stop at the sidebar footer.
const defaultHeaderIdx = file.indexOf('data-ft-default-group-header')
const footerIdx = file.indexOf('ft-sidebar-footer')
const defaultGroupStart = defaultHeaderIdx >= 0
  ? file.lastIndexOf('{filteredDefaultGroup.sessions.length > 0 && (', defaultHeaderIdx)
  : -1
const childrenIdx = defaultHeaderIdx >= 0 ? file.indexOf('ft-group-children', defaultHeaderIdx) : -1
const headerRegion = defaultGroupStart >= 0 && childrenIdx > defaultGroupStart
  ? file.slice(defaultGroupStart, childrenIdx)
  : ''
const defaultGroupSlice = defaultGroupStart >= 0 && footerIdx > defaultGroupStart
  ? file.slice(defaultGroupStart, footerIdx)
  : ''

// 1. Default group has NO Dropdown/3-dot button
const noDefaultDropdown = headerRegion.length > 0 && !headerRegion.includes('<Dropdown')
if (noDefaultDropdown) pass('Default group has no Dropdown/3-dot button')
else fail('Default group', headerRegion.length === 0 ? 'default group header not found' : 'still has <Dropdown> wrapper')

// 2. Default group label uses type="secondary" + ft-group-label--default class
const defaultLabelClass = file.match(/className=["']ft-group-label ft-group-label--default["'][^>]*type=["']secondary["']/)
if (defaultLabelClass) pass('Default group label uses type="secondary" + ft-group-label--default class')
else fail('Default group label', 'missing type="secondary" + ft-group-label--default class')

// 3. Default group header is a static, non-interactive label row (Lane U1)
//    It must carry ft-group-row--static + data-ft-default-group-header="1" and
//    offer no chevron / toggle / button semantics whatsoever.
const staticClass = /className=["']ft-group-row ft-group-row--static["']/.test(headerRegion)
const staticMarker = /data-ft-default-group-header=["']1["']/.test(headerRegion)
const noChevron = !headerRegion.includes('▶')
const noDefaultToggle = !headerRegion.includes("toggleGroupExpand('')")
const noExpandedLookup = !/expandedGroups\.has\(['"]['"]\)/.test(headerRegion)
const noRoleButton = !headerRegion.includes('role="button"')
const noAriaExpanded = !headerRegion.includes('aria-expanded')
const noTabIndex = !headerRegion.includes('tabIndex')
const noClickHandlers = !headerRegion.includes('onClick') && !headerRegion.includes('onKeyDown') && !headerRegion.includes('onMouseDown')
if (staticClass && staticMarker && noChevron && noDefaultToggle && noExpandedLookup && noRoleButton && noAriaExpanded && noTabIndex && noClickHandlers) {
  pass('Default group header is static: ft-group-row--static marker, no chevron/toggle/button semantics')
} else {
  fail('Default group static header', `staticClass=${staticClass}, marker=${staticMarker}, noChevron=${noChevron}, noToggle=${noDefaultToggle}, noExpandedLookup=${noExpandedLookup}, noRole=${noRoleButton}, noAriaExpanded=${noAriaExpanded}, noTabIndex=${noTabIndex}, noHandlers=${noClickHandlers}`)
}

// 3b. Default group children always render when the group has sessions — no
//     `isExpanded` gate and no `expandedGroups.has('')` anywhere in the file.
const childrenAlways = /<div className="ft-group-children">/.test(defaultGroupSlice)
const noExpandedGate = !/isExpanded/.test(defaultGroupSlice) && !/expandedGroups\.has\(['"]['"]\)/.test(file)
const outerSessionGuard = /filteredDefaultGroup\.sessions\.length > 0 && \(/.test(defaultGroupSlice)
if (childrenAlways && noExpandedGate && outerSessionGuard) {
  pass('Default group children always render (no isExpanded gate, no expandedGroups.has(\'\'))')
} else {
  fail('Default group children', `children=${childrenAlways}, noExpandedGate=${noExpandedGate}, sessionGuard=${outerSessionGuard}`)
}

// 3c. CSS: the static header row reads as a label, not a button
const staticCursor = css.match(/\.ft-group-row--static\s*\{[^}]*cursor:\s*default/s)
const staticHover = css.match(/\.ft-group-row--static:hover\s*\{[^}]*background:\s*transparent/s)
if (staticCursor && staticHover) pass('CSS .ft-group-row--static uses cursor: default + transparent hover')
else fail('CSS .ft-group-row--static', `cursor=${!!staticCursor}, hover=${!!staticHover}`)

// 4. Project group onKeyDown guard prevents Input typing from toggling collapse
const groupHasKeyGuard = file.match(/ft-group-row[\s\S]{0,500}?if \(e\.target !== e\.currentTarget\) return[\s\S]{0,200}?toggleGroupExpand\(group\.projectPath\)/)
if (groupHasKeyGuard) pass('Project group onKeyDown guards against inline Input typing')
else fail('Project group toggle guard', 'missing e.target !== e.currentTarget check')

// 5. Project menu onClick handles new-session/edit/remove with domEvent.stopPropagation() and onMainViewChange('chat')
const projectMenuHandler = file.match(/projectGroupMenuItems[\s\S]{0,600}?onClick:\s*\(\{\s*key,\s*domEvent\s*\}\)\s*=>[\s\S]{0,300}?domEvent\.stopPropagation\(\)[\s\S]{0,200}?if\s*\(\s*key\s*===\s*'new-session'\s*\)[\s\S]{0,100}?onMainViewChange\('chat'\)/)
if (projectMenuHandler) pass('Project menu onClick handles new-session/edit/remove with stopPropagation and onMainViewChange')
else fail('Project menu handler', 'missing proper onClick handling')

// 7. projectGroupMenuItems signature changed to () => MenuProps['items']
const menuSig = file.match(/const\s+projectGroupMenuItems\s*=\s*\(\)\s*:\s*MenuProps\['items'\]\s*=>/)
if (menuSig) pass('projectGroupMenuItems signature is () => MenuProps["items"]')
else fail('projectGroupMenuItems', 'signature still has (projectPath: string) parameter')

// 8. Call site uses projectGroupMenuItems() without argument
const callSite = file.match(/items:\s*projectGroupMenuItems\(\)/)
if (callSite) pass('Call site uses projectGroupMenuItems() without argument')
else fail('Call site', 'still passes projectPath to projectGroupMenuItems')

// 6. CSS: .ft-group-label flex: 1 1 auto
const groupLabelFlex = css.match(/\.ft-group-label\s*\{[^}]*flex:\s*1\s+1\s+auto/s)
if (groupLabelFlex) pass('CSS .ft-group-label uses flex: 1 1 auto')
else fail('.ft-group-label CSS', 'missing flex: 1 1 auto')

// 7. CSS: .ft-session-item .ft-session-title flex: 1 1 auto
const sessionTitleFlex = css.match(/\.ft-session-item\.ft-session-title|\.ft-session-title[\s\S]{0,100}?flex:\s*1\s+1\s+auto/s)
if (sessionTitleFlex) pass('CSS .ft-session-title uses flex: 1 1 auto')
else fail('.ft-session-title CSS', 'missing flex: 1 1 auto')

// 8. CSS: 12px right inset geometry (8 list padding + 4 group padding OR 8 list + 1 border + 3 session padding)
const groupPadding = css.match(/\.ft-group-row\s*\{[^}]*padding:\s*8px\s+4px/s)
const sessionPadding = css.match(/\.ft-session-item\s*\{[^}]*padding:\s*8px\s+3px/s)
if (groupPadding && sessionPadding) pass('CSS has 12px right inset geometry (8+4 for groups, 8+1+3 for sessions)')
else fail('CSS geometry', `groupPadding=${!!groupPadding}, sessionPadding=${!!sessionPadding}`)

// 9. CSS: 28px button width for .ft-group-menu-btn
const menuBtnSize = css.match(/\.ft-group-menu-btn[\s\S]{0,150}?width:\s*28px;[\s\S]{0,50}?min-width:\s*28px;/s)
if (menuBtnSize) pass('CSS .ft-group-menu-btn uses 28px width')
else fail('.ft-group-menu-btn CSS', 'missing 28px width')

// 10. CSS: .ft-group-label--default uses var(--ft-text-secondary)
const defaultLabelColor = css.match(/\.ft-group-label--default[\s\S]{0,100}?color:\s*var\(--ft-text-secondary\)/s)
if (defaultLabelColor) pass('CSS .ft-group-label--default uses var(--ft-text-secondary)')
else fail('.ft-group-label--default CSS', 'missing var(--ft-text-secondary) color')

// 11. CSS: no inline marginLeft on delete button
const noInlineMargin = !file.match(/ft-session-delete[\s\S]{0,200}?style=\{\s*marginLeft:/s)
if (noInlineMargin) pass('CSS no inline marginLeft on delete button')
else fail('delete button CSS', 'inline marginLeft style found')

// ── Lane 1D — sidebar search render storm + Windows project path keys ───────
const {
  projectPathLabel,
  normalizeProjectPathKey,
  expandGroupsForSearch,
  groupByProject,
} = await import('../state/sidebarRows.ts')

const labelWin = projectPathLabel('C:\\proj\\')
if (labelWin === 'proj') pass('projectPathLabel strips trailing Windows separator (C:\\proj\\ -> proj)')
else fail('projectPathLabel Windows', `got ${JSON.stringify(labelWin)}`)
const labelPosix = projectPathLabel('/foo/bar/')
if (labelPosix === 'bar') pass('projectPathLabel strips trailing POSIX separator (/foo/bar/ -> bar)')
else fail('projectPathLabel POSIX', `got ${JSON.stringify(labelPosix)}`)
if (projectPathLabel('/') === '/') pass('projectPathLabel preserves POSIX root')
else fail('projectPathLabel root', `got ${JSON.stringify(projectPathLabel('/'))}`)

if (normalizeProjectPathKey('C:\\proj\\') === normalizeProjectPathKey('C:/proj')) {
  pass('normalizeProjectPathKey merges C:\\proj\\ and C:/proj')
} else {
  fail('normalizeProjectPathKey merge', `${normalizeProjectPathKey('C:\\proj\\')} vs ${normalizeProjectPathKey('C:/proj')}`)
}
if (normalizeProjectPathKey('C:\\') === 'c:/') pass('normalizeProjectPathKey preserves drive root (C:\\ -> c:/)')
else fail('normalizeProjectPathKey drive root', `got ${JSON.stringify(normalizeProjectPathKey('C:\\'))}`)

const unchanged = new Set(['c:/proj', ''])
if (expandGroupsForSearch(unchanged, ['c:/proj']) === unchanged) {
  pass('search auto-expand returns the same prev reference when nothing changed')
} else {
  fail('search auto-expand reference', 'returned a fresh Set for unchanged matches')
}
const grown = expandGroupsForSearch(unchanged, ['c:/proj', 'c:/other'])
if (grown !== unchanged && grown.has('c:/other') && grown.has('c:/proj')) {
  pass('search auto-expand adds new keys into a fresh Set')
} else {
  fail('search auto-expand growth', JSON.stringify([...grown]))
}

const sent = (id, updatedAt, extra = {}) => ({ id, updatedAt, messages: [], sessionDir: `sessions/2026/${id}`, folderName: id, ...extra })
const grouped = groupByProject([
  sent('s1', 2_000, { projectPath: 'C:\\Proj\\' }),
  sent('s2', 1_000, { projectPath: 'C:/proj' }),
], {})
if (grouped.groups.length === 1 && grouped.groups[0].sessions.length === 2) {
  pass('groupByProject merges C:\\Proj\\ and C:/proj into one group')
} else {
  fail('groupByProject merge', `groups=${grouped.groups.length}`)
}
if (grouped.groups[0]?.projectPath === 'c:/proj' && grouped.groups[0]?.rawProjectPath === 'C:\\Proj\\') {
  pass('groupByProject keeps normalized key and representative raw OS path')
} else {
  fail('groupByProject raw path', JSON.stringify({ key: grouped.groups[0]?.projectPath, raw: grouped.groups[0]?.rawProjectPath }))
}

const hasGroupedMemo = /const groupedResult = useMemo\(\(\) => groupByProject\(/.test(file)
if (hasGroupedMemo) pass('LeftSidebar memoizes groupByProject')
else fail('LeftSidebar groupByProject memo', 'not wrapped in useMemo')
const usesStableExpand = /setExpandedGroups\(prev => expandGroupsForSearch\(prev, matchedGroups\)\)/.test(file)
if (usesStableExpand) pass('LeftSidebar search auto-expand uses reference-stable helper')
else fail('LeftSidebar search auto-expand', 'still builds a fresh Set unconditionally')
const normalizesRenameKeys = /normalizeProjectPathKey\(projectPath\)/.test(file) && /normalizeProjectPathKey\(newPath\)/.test(file)
if (normalizesRenameKeys) pass('LeftSidebar normalizes rename keys before touching expandedGroups')
else fail('LeftSidebar rename key normalization', 'missing normalized old/new keys')

console.log(`\n#283 selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
