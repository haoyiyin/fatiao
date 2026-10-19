#!/usr/bin/env node
/**
 * scrollSlots.selfcheck.mjs — host layout locks for plugin-heavy installs.
 *
 * Run:
 *   node apps/desktop/src/renderer/src/slots/scrollSlots.selfcheck.mjs
 *
 * Why: a LIST seat renders every registrant, so a pack-heavy install grows the
 * container without bound (the left nav pushed the session list down, the
 * composer rail squeezed the input, header rows pushed their titles out). The
 * host caps the noisy seats — 3 rows vertically, one scrolling line
 * horizontally — and this file keeps the caps, the wrappers and the composer
 * bottom row honest.
 *
 * Locks:
 *   1. Every cap is a real number: `3 x row + 2 x gap` is recomputed here, so a
 *      row-size change without updating the cap fails.
 *   2. Every capped seat is actually rendered through its wrapper class (CSS
 *      cannot rot into dead code), and the nav wrapper encloses its outlet.
 *   3. The composer bottom row holds approval mode + project folder on the left
 *      and the context gauge + model picker + send on the right, on ONE line —
 *      and the left rail holds neither (that was the 2026-09-29 squeeze bug).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const css = read('src/renderer/src/App.css')
const sidebar = read('src/renderer/src/layout/LeftSidebar.tsx')
const composer = read('src/renderer/src/chat/ChatComposer.tsx')
const newTask = read('src/renderer/src/chat/NewTaskPage.tsx')
const chatPanel = read('src/renderer/src/chat/ChatPanel.tsx')
const bubble = read('src/renderer/src/chat/MessageBubble.tsx')
const settingsPanel = read('src/renderer/src/layout/SettingsPanel.tsx')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

function rule(body) {
  // Line-anchored: a compound selector like `.ft-composer-main .ft-composer-model-row`
  // must not answer for the standalone rule (it carries other properties).
  const m = new RegExp(`(?:^|\\n)\\.${body}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  if (!m) throw new Error(`.${body} rule not found in App.css`)
  return m[1]
}

function maxHeightOf(classBody) {
  const m = /max-height:\s*(\d+)px/.exec(rule(classBody))
  if (!m) throw new Error(`.${classBody} has no max-height`)
  return Number(m[1])
}

const cap = (row, gap) => 3 * row + 2 * gap
const count = (src, needle) => src.split(needle).length - 1

check('left-nav seat is capped at 3 rows', () => {
  if (!/overflow-y:\s*auto/.test(rule('ft-nav-items-scroll'))) throw new Error('the nav cluster must scroll, not clip')
  if (maxHeightOf('ft-nav-items-scroll') !== cap(34, 4)) throw new Error('nav cap != 3 x 34 + 2 x 4')
})

check('composer input dock is capped at 3 rows', () => {
  if (!/overflow-y:\s*auto/.test(rule('ft-input-dock-scroll'))) throw new Error('the input dock must scroll, not clip')
  if (maxHeightOf('ft-input-dock-scroll') !== cap(30, 6)) throw new Error('dock cap != 3 x 30 + 2 x 6')
})

check('composer bottom dock is capped at 3 rows', () => {
  if (!/overflow-y:\s*auto/.test(rule('ft-composer-dock-scroll'))) throw new Error('the composer dock must scroll, not clip')
  if (maxHeightOf('ft-composer-dock-scroll') !== cap(24, 6)) throw new Error('composer dock cap != 3 x 24 + 2 x 6')
})

check('sidebar footer actions are capped at 3 rows', () => {
  const body = rule('ft-footer-action-scroll')
  if (!/overflow-y:\s*auto/.test(body)) throw new Error('the footer actions must scroll, not clip')
  if (maxHeightOf('ft-footer-action-scroll') !== cap(32, 4)) throw new Error('footer cap != 3 x 32 + 2 x 4')
})

check('the composer left rail is TWO icons wide and 3 rows tall', () => {
  const slot = rule('ft-composer-left-rail-slot')
  if (!/grid-template-columns:\s*repeat\(2, 34px\)/.test(slot)) {
    throw new Error('the in-input seat must show two icons per row')
  }
  if (maxHeightOf('ft-composer-left-rail-slot') !== cap(34, 4)) throw new Error('rail cap drifted')
  if (!/grid-auto-rows:\s*34px/.test(slot)) throw new Error('rail rows must stay 34px')
  if (!/overflow-y:\s*auto/.test(slot)) throw new Error('rail must scroll')
  // The rail's width must be exactly the two columns + the gap, or it eats the
  // input box (the 2026-09-29 squeeze: 148px of rail squeezed the text and the
  // bottom row).
  const rail = rule('ft-composer-left-rail')
  const width = Number(/width:\s*(\d+)px/.exec(rail)?.[1])
  if (width !== 2 * 34 + 4) throw new Error(`rail width ${width}px != 2 x 34 + 4 = ${2 * 34 + 4}px`)
  for (const line of ['flex', 'max-width', 'min-width']) {
    if (!new RegExp(`${line}:\\s*0 0 72px|${line}:\\s*72px`).test(rail)) throw new Error(`rail ${line} must be 72px too`)
  }
})

check('the bottom row cannot be squeezed by the rail or a long model name', () => {
  const left = rule('ft-composer-bottom-left')
  if (!/flex-shrink:\s*0/.test(left)) throw new Error('approval + project must not shrink')
  const right = rule('ft-composer-bottom-right')
  if (!/min-width:\s*0/.test(right)) throw new Error('the right group must be allowed to shrink the model picker')
  if (!/margin-left:\s*auto/.test(right)) throw new Error('the right group must stay at the end of the row')
})

check('the horizontal cap scrolls one line sideways', () => {
  const body = rule('ft-slot-scroll-x')
  if (!/overflow-x:\s*auto/.test(body)) throw new Error('horizontal cap needs overflow-x auto')
  if (!/flex-direction:\s*row/.test(body)) throw new Error('horizontal cap must lay its occupants in a row')
  if (!/white-space:\s*nowrap/.test(body)) throw new Error('horizontal cap must not wrap onto a second line')
  if (/flex-wrap:\s*wrap/.test(body)) throw new Error('a wrapping cap is not a cap')
})

check('the capped scroll containers share a thin scrollbar', () => {
  const vertical = ['ft-nav-items-scroll', 'ft-input-dock-scroll', 'ft-composer-dock-scroll', 'ft-footer-action-scroll', 'ft-composer-left-rail-slot']
  for (const cls of vertical) {
    if (!new RegExp(`\\.${cls}::?-?-?webkit-scrollbar`).test(css)) throw new Error(`${cls} has no ::-webkit-scrollbar rule`)
  }
  if (!/\.ft-slot-scroll-x::-webkit-scrollbar\s*\{[^}]*height:\s*8px/.test(css)) {
    throw new Error('the horizontal cap needs a horizontal scrollbar rule')
  }
})

check('every capped seat is rendered through its wrapper', () => {
  if (count(sidebar, 'name="shell.nav.item"') !== 2) throw new Error('expected two nav outlets')
  if (count(sidebar, 'ft-nav-items-scroll') !== 2) throw new Error('both nav clusters must be wrapped')
  if (count(sidebar, 'ft-footer-action-scroll') !== 2) throw new Error('both footer action groups must be wrapped')
  for (const [name, src] of [['ChatComposer', composer], ['NewTaskPage', newTask]]) {
    if (count(src, 'name="conversation.input.dock"') !== 1) throw new Error(`${name}: input.dock outlet missing`)
    if (count(src, 'ft-input-dock-scroll') !== 1) throw new Error(`${name}: input.dock is not wrapped`)
    if (count(src, 'name="conversation.composer.dock"') !== 1) throw new Error(`${name}: composer.dock outlet missing`)
    if (count(src, 'ft-composer-dock-scroll') !== 1) throw new Error(`${name}: composer.dock is not wrapped`)
    if (count(src, 'name="conversation.composer.bar"') !== 1) throw new Error(`${name}: composer.bar outlet missing`)
    if (count(src, 'name="conversation.input.right"') !== 1) throw new Error(`${name}: input.right outlet missing`)
    if (count(src, 'ft-slot-scroll-x') !== 2) throw new Error(`${name}: composer bar / input.right must both be wrapped`)
  }
  for (const [name, src] of [['ChatPanel', chatPanel], ['MessageBubble', bubble]]) {
    if (count(src, 'ft-slot-scroll-x') !== 1) throw new Error(`${name}: the header / actions seat is not wrapped`)
  }
  if (count(settingsPanel, 'ft-slot-scroll-x') !== 1) throw new Error('the settings tab strip is not wrapped')
})

check('the nav wrapper encloses the outlet (not the other way round)', () => {
  const wrapOpen = sidebar.indexOf('<div className="ft-nav-items-scroll">')
  const outlet = sidebar.indexOf('name="shell.nav.item"', wrapOpen)
  const wrapClose = sidebar.indexOf('</div>', outlet)
  if (!(wrapOpen >= 0 && outlet > wrapOpen && wrapClose > outlet)) throw new Error('nav outlet is outside the scroll wrapper')
})

check('the composer bottom row is one line: approvals + project + gauge + model + send', () => {
  for (const [name, src] of [['ChatComposer', composer], ['NewTaskPage', newTask]]) {
    // The rail may only hold the @ picker seat.
    const railStart = src.indexOf('<div className="ft-composer-left-rail">')
    const railEnd = src.indexOf('<div className="ft-composer-main">', railStart)
    if (!(railStart >= 0 && railEnd > railStart)) throw new Error(`${name}: composer card structure changed`)
    const rail = src.slice(railStart, railEnd)
    if (/PermissionControls|ProjectSelect/.test(rail)) throw new Error(`${name}: the left rail must not hold the approval/project selects`)

    const leftStart = src.indexOf('<div className="ft-composer-bottom-left">')
    const leftEnd = src.indexOf('</div>', src.indexOf('ProjectSelect', leftStart))
    if (!(leftStart >= 0 && leftEnd > leftStart)) throw new Error(`${name}: no bottom-left group`)
    const left = src.slice(leftStart, leftEnd)
    if (!/PermissionControls/.test(left) || !/ProjectSelect/.test(left)) {
      throw new Error(`${name}: approval mode and the project folder must share the bottom-left group`)
    }

    const rowStart = src.indexOf('<div className="ft-composer-model-row">')
    const rowEnd = src.indexOf('</div>\n  )', rowStart)
    const row = src.slice(rowStart, rowEnd > rowStart ? rowEnd : src.length)
    for (const needle of ['ContextUsageRing', 'ft-composer-model', 'ft-composer-send', 'conversation.input.right']) {
      if (!row.includes(needle)) throw new Error(`${name}: the bottom row lost ${needle}`)
    }
  }
})

check('the bottom row is OUTSIDE the input row, so it starts at the card edge', () => {
  for (const [name, src] of [['ChatComposer', composer], ['NewTaskPage', newTask]]) {
    const top = src.indexOf('<div className="ft-composer-top">')
    const rail = src.indexOf('<div className="ft-composer-left-rail">')
    const main = src.indexOf('<div className="ft-composer-main">')
    const row = src.indexOf('<div className="ft-composer-model-row">')
    if (!(top >= 0 && rail > top && main > rail && row > main)) throw new Error(`${name}: card structure changed`)
    // main and the top row must both be closed before the control row starts
    const between = src.slice(main, row)
    if ((between.split('</div>').length - 1) < 2) throw new Error(`${name}: the bottom row is still nested in the input row`)
    if (between.includes('ft-composer-bottom-right')) throw new Error(`${name}: the control row must be outside the input row`)
  }
  const card = rule('ft-composer-card')
  if (!/flex-direction:\s*column/.test(card)) throw new Error('.ft-composer-card must stack the two rows')
  const top = rule('ft-composer-top')
  if (!/flex-direction:\s*row/.test(top)) throw new Error('.ft-composer-top must be a row')
  const row = rule('ft-composer-model-row')
  if (/margin-left:\s*(?!auto)/.test(row) || /padding-left:\s*\d/.test(row)) {
    throw new Error('the control row must not be indented away from the card edge')
  }
})

check('the project picker fits its label, capped, then ellipsizes', () => {
  const root = rule('ft-composer-bottom-left .ft-composer-project.ant-select')
  // A bare `width: Npx` — max-width/min-width are fine (and needed).
  if (/(?:^|[;\s])width:\s*\d+px/.test(root)) throw new Error('the picker must not reserve a fixed width')
  if (!/width:\s*auto/.test(root)) throw new Error('the picker must size to its label')
  const cap = Number(/max-width:\s*(\d+)px/.exec(root)?.[1])
  if (!(cap > 0)) throw new Error('the picker needs a max-width cap')

  // Grouped selector: read the body of the selection-item / placeholder rule.
  const at = css.indexOf('.ft-composer-bottom-left .ft-composer-project .ant-select-selection-item')
  const body = css.slice(at, css.indexOf('}', at))
  if (!/text-overflow:\s*ellipsis/.test(body)) throw new Error('a long folder name must ellipsize')
  if (!/overflow:\s*hidden/.test(body)) throw new Error('ellipsis needs overflow: hidden')
  const itemCap = Number(/max-width:\s*(\d+)px/.exec(body)?.[1])
  if (!(itemCap > 0 && itemCap <= cap - 24)) {
    throw new Error(`label cap ${itemCap}px must leave room for the arrow inside the ${cap}px cap`)
  }
  // The visible label is the basename; the full path lives in the tooltip.
  if (!/const basename = path\.split/.test(composer)) throw new Error('the picker must label the folder by its basename')
  if (!/title=\{path \?/.test(composer)) throw new Error('the tooltip must carry the full path')
})

check('the bottom row styles lay the two groups out in one row', () => {
  const left = rule('ft-composer-bottom-left')
  if (!/flex-direction:\s*row/.test(left)) throw new Error('.ft-composer-bottom-left must be a row')
  if (!/align-items:\s*center/.test(left)) throw new Error('.ft-composer-bottom-left must center its selects')
  const row = rule('ft-composer-model-row')
  if (!/flex-direction:\s*row/.test(row)) throw new Error('.ft-composer-model-row must be a row')
  if (!/align-items:\s*center/.test(row)) throw new Error('.ft-composer-model-row must center its children')
  if (!/margin-left:\s*auto/.test(rule('ft-composer-bottom-right'))) throw new Error('the right group must push itself to the end')
})

check('new-task hero shrinks so the composer stays in view', () => {
  const heroRule = (cssText) => {
    const m = /(?:^|\n)\.ft-new-task \.ft-hero\s*\{([^}]*)\}/m.exec(cssText)
    if (!m) throw new Error('.ft-new-task .ft-hero rule not found')
    const body = m[1]
    if (!/min-height:\s*0\b/.test(body)) throw new Error('hero must have min-height: 0')
    if (!/overflow-y:\s*(?:auto|scroll)\b|overflow:\s*auto\b/.test(body)) throw new Error('hero must scroll vertically')
    const flex = /(?:^|[;\s])flex:\s*([^;]+)/.exec(body)?.[1]
    if (!flex || !/(?:^|\s)1\s+1\s+0(?:px)?(?:\s|$)/.test(flex)) throw new Error('hero flex must shrink from zero basis')
    return body
  }
  heroRule(css)
  const damaged = css.replace(/(\.ft-new-task \.ft-hero\s*\{[^}]*min-height:)\s*0\b/, '$1 auto')
  if (damaged === css) throw new Error('NEG mutation did not match hero min-height')
  let rejected = false
  try { heroRule(damaged) } catch { rejected = true }
  if (!rejected) throw new Error('NEG hero without min-height was accepted')
})

check('composer does not shrink', () => {
  if (!/flex-shrink:\s*0\b/.test(rule('ft-composer'))) throw new Error('.ft-composer must retain flex-shrink: 0')
})

console.log(`\nscrollSlots.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
