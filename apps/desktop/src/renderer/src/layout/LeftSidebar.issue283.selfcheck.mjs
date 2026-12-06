// #283 selfcheck — Default group cleanup, CSS alignment, collapse guards
// run: node --import tsx apps/desktop/src/renderer/src/layout/LeftSidebar.issue283.selfcheck.mjs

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

// 1. Default group has NO Dropdown/3-dot button
const noDefaultDropdown = !file.match(/expandedGroups\.has\(['"]['"]\)[\s\S]{0,500}?<Dropdown/s)
if (noDefaultDropdown) pass('Default group has no Dropdown/3-dot button')
else fail('Default group', 'still has <Dropdown> wrapper')

// 2. Default group label uses type="secondary" + ft-group-label--default class
const defaultLabelClass = file.match(/className=["']ft-group-label ft-group-label--default["'][^>]*type=["']secondary["']/)
if (defaultLabelClass) pass('Default group label uses type="secondary" + ft-group-label--default class')
else fail('Default group label', 'missing type="secondary" + ft-group-label--default class')

// 3. Default group toggles via mouse & keyboard without changing active session
const m = file.match(/expandedGroups\.has\(['"]['"]\)[\s\S]{0,1400}?nav\.projectDefault/)
const defaultBlock = m ? m[0] : ''
const hasOnMouseDown = defaultBlock.includes('onMouseDown={preventSidebarFocus}')
const hasKeyGuard = defaultBlock.includes('e.target !== e.currentTarget')
const hasToggle = defaultBlock.includes("toggleGroupExpand('')")
if (hasOnMouseDown && hasKeyGuard && hasToggle) pass('Default group toggles via mouse & keyboard without changing active session')
else fail('Default group toggle', `onMouseDown=${hasOnMouseDown}, keyGuard=${hasKeyGuard}, toggle=${hasToggle}`)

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

console.log(`\n#283 selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
