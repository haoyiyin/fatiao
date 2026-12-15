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
 * card geometry honest.
 *
 * Locks (2026-10-26 flat-UI rework — the vertical left rail is GONE, the seats
 * live in the card's single bottom toolbar row and the `+` panel):
 *   1. Every cap is a real number: `3 x row + 2 x gap` is recomputed here, so a
 *      row-size change without updating the cap fails.
 *   2. Every capped seat is actually rendered through its wrapper class (CSS
 *      cannot rot into dead code), and the nav wrapper encloses its outlet.
 *   3. The composer card holds ONE bottom toolbar row — `+`, attach,
 *      PermissionControls on the left; model picker, `conversation.input.right`,
 *      send on the right — and the project folder + context gauge line is a
 *      SIBLING of the card under `.ft-composer-frame`, i.e. OUTSIDE it. The
 *      deleted rail / `-top` / `-main` / `-model-row` / `-bottom-left` markup must
 *      not come back, and neither may the toolbar's plugin strip
 *      (`.ft-composer-inline-slots`): round-2 decisions #2/#3 moved
 *      `conversation.input.left` into the `+` panel only, so the left group now
 *      ends at the permission picker.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const css = read('src/renderer/src/App.css')
const sidebar = read('src/renderer/src/layout/LeftSidebar.tsx')
// #252: the app-global nav seat (`shell.nav.item`) moved to the 52px rail, so the nav
// wrapper/outlet pair is asserted against BotRail. The sidebar keeps its footer group.
const botRail = read('src/renderer/src/layout/BotRail.tsx')
const composer = read('src/renderer/src/chat/ChatComposer.tsx')
const newTask = read('src/renderer/src/chat/NewTaskPage.tsx')
const seatMenu = read('src/renderer/src/chat/ComposerSeatMenu.tsx')
const chatPanel = read('src/renderer/src/chat/ChatPanel.tsx')
const bubble = read('src/renderer/src/chat/MessageBubble.tsx')
const settingsPanel = read('src/renderer/src/layout/SettingsPanel.tsx')

/** The composers, as [label, source] pairs — every structural lock runs on both. */
const COMPOSERS = [
  ['ChatComposer', composer],
  ['NewTaskPage', newTask],
]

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
  // Line-anchored: a compound selector like `.ft-composer-toolbar .ft-composer-model`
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

/* ── a real (comment-stripped, brace-matched) CSS rule scanner ───────────────
   The composers' new geometry uses compound / grouped selectors, which the
   line-anchored `rule()` above deliberately refuses to answer for. This scanner
   yields every leaf rule (at-rules are containers only: their inner rules are
   scanned, the @-rule itself is not a rule). */
function cssRules(text) {
  const cssText = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  let start = 0
  for (let i = 0; i < cssText.length; i++) {
    const ch = cssText[i]
    if (ch === '{') {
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
    } else if (ch === '}') {
      start = i + 1
    }
  }
  return out
}
const RULES = cssRules(css)
/** Bodies of every rule whose selector list contains `selector` byte-exactly. */
const bodiesOf = (selector) => RULES.filter((r) => r.selectors.includes(selector)).map((r) => r.body)
const bodyOf = (selector) => bodiesOf(selector)[0] ?? null
/** Bodies of every rule with a selector matching `re`. */
const bodiesLike = (re) => RULES.filter((r) => r.selectors.some((s) => re.test(s))).map((r) => r.body)
const selectorTexts = RULES.flatMap((r) => r.selectors)

/** Declarations, normalised onto one line, for a helpful failure message. */
const flat = (body) => (body ?? '(missing rule)').replace(/\s+/g, ' ').trim()
const need = (cond, msg) => {
  if (!cond) throw new Error(msg)
}

const cap = (row, gap) => 3 * row + 2 * gap
const count = (src, needle) => src.split(needle).length - 1
/** Count a `ft-*` class as its OWN token (so `ft-composer-toolbar` does not match
 *  `ft-composer-toolbar-left`). */
const countClass = (src, cls) => (src.match(new RegExp(`(?<![\\w-])${cls}(?![\\w-])`, 'g')) ?? []).length

/**
 * End index (inclusive) of the JSX tag that starts at `at`, ignoring any `>` that
 * sits inside an attribute value, a `{}` expression or a quoted string.
 *
 * This is the L1 §4-deviation-#5 hazard: icons inside `<Select>` are written with
 * explicit closing tags (`prefix={<StarOutlined></StarOutlined>}`) precisely so
 * older gates that sliced at the first `/>` could not truncate the tag. Slicing
 * here is brace/quote aware, so it cannot truncate on a `>` inside an attribute.
 */
/**
 * Blank out TS/TSX comments but KEEP the character offsets, so a `'` or `"` inside a
 * comment (`ChatComposer's picker`, `"add model"`) cannot be mistaken for the start of
 * a JSX string literal and swallow the rest of the file.
 */
function blankComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))
}

function tagEnd(rawSrc, at) {
  const src = blankComments(rawSrc)
  if (src[at] !== '<') throw new Error(`tagEnd: index ${at} is not a '<'`)
  let brace = 0
  let quote = null
  for (let i = at; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      continue
    }
    if (c === '{') brace++
    else if (c === '}') brace--
    else if (c === '>' && brace === 0) return i
  }
  throw new Error(`tagEnd: unterminated tag at ${at}`)
}

/** Bounds [start, end) of the whole JSX element that starts at `at`. */
function jsxBounds(rawSrc, at) {
  const src = blankComments(rawSrc)
  const openEnd = tagEnd(src, at)
  const openText = src.slice(at, openEnd + 1)
  if (/\/\s*>$/.test(openText)) return [at, openEnd + 1]
  const name = /^<\s*([A-Za-z][\w.]*)/.exec(openText)?.[1]
  if (!name) throw new Error(`jsxBounds: cannot read the tag name at ${at}`)
  let depth = 0
  let i = at
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt < 0) break
    const te = tagEnd(src, lt)
    const text = src.slice(lt, te + 1)
    if (new RegExp(`^</${name}[\\s>]`).test(text)) {
      depth--
      if (depth === 0) return [at, te + 1]
    } else if (new RegExp(`^<${name}[\\s/>]`).test(text) && !/\/\s*>$/.test(text)) {
      depth++
    }
    i = te + 1
  }
  throw new Error(`jsxBounds: no closing </${name}> for the element at ${at}`)
}

/** The JSX element whose opening tag carries `needle` (e.g. a className). */
function elementWith(src, needle) {
  const at = src.indexOf(needle)
  if (at < 0) throw new Error(`elementWith: '${needle}' not found`)
  const tagStart = src.lastIndexOf('<', at)
  if (tagStart < 0) throw new Error(`elementWith: no tag before '${needle}'`)
  const [start, end] = jsxBounds(src, tagStart)
  return src.slice(start, end)
}

/** TS/TSX comments may *mention* a class name; only real markup counts. */
const stripTsComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

/** Every `ft-*` class token emitted by a source file (comments stripped). */
const classTokens = (src) => new Set(stripTsComments(src).match(/ft-[A-Za-z0-9-]+/g) ?? [])

/** Classes the flat rework deleted: no tsx may emit them again. */
const DEAD_TOKENS = [
  'ft-composer-left-rail',
  'ft-composer-left-rail-slot',
  'ft-composer-left-rail-top',
  'ft-composer-bottom-left',
  'ft-composer-bottom-left-top',
  'ft-composer-bottom-right',
  'ft-composer-model-row',
  'ft-composer-inline-slots',
  'ft-composer-inline-slots-hidden',
  'ft-composer-top',
  'ft-composer-main',
  'ft-context-ring',
]

/** The old vertical-rail / shared-row card, verbatim, used as the NEG sample. */
const OLD_CARD = `
  const card = (
    <div className="ft-composer-card">
      <div className="ft-composer-top">
        <div className="ft-composer-left-rail">
          <div className="ft-composer-left-rail-slot">
            <HostSlotOutlet name="conversation.input.left" />
          </div>
        </div>
        <div className="ft-composer-main">
          <div className="ft-composer-input-wrap"><RefChipInput /></div>
          <div className="ft-composer-model-row">
            <div className="ft-composer-bottom-right">
              <ContextUsageRing usage={null} locale={locale} />
            </div>
          </div>
        </div>
      </div>
      <div className="ft-composer-bottom-left">
        <div className="ft-composer-bottom-left-top"><PermissionControls /></div>
        <ProjectSelect />
      </div>
    </div>
  )
`

/**
 * Structural lock: the card holds exactly ONE toolbar row, and the project /
 * gauge line is a sibling of the card under the frame (outside it).
 * Returns nothing; throws with a reason on violation.
 */
function assertCardGeometry(label, rawSrc) {
  const src = stripTsComments(rawSrc)
  const tokens = classTokens(src)
  for (const dead of DEAD_TOKENS) {
    need(!tokens.has(dead), `${label}: the deleted class .${dead} is back in the DOM`)
  }

  // Exactly one card, one toolbar, one outside line, one frame.
  for (const [cls, times] of [
    ['ft-composer-frame', 1],
    ['ft-composer-card', 1],
    ['ft-composer-toolbar', 1],
    ['ft-composer-toolbar-left', 1],
    ['ft-composer-toolbar-right', 1],
    ['ft-composer-outside', 1],
    ['ft-composer-outside-left', 1],
    ['ft-composer-outside-right', 1],
    // Round-2 decisions #2/#3: the toolbar strip is GONE — the seat it used to
    // host is reachable only through the `+` panel.
    ['ft-composer-inline-slots', 0],
  ]) {
    need(countClass(src, cls) === times, `${label}: expected ${times} x ${cls}, found ${countClass(src, cls)}`)
  }

  // The outside line is NOT inside the card: the card element ends before it, and
  // the frame is the only ancestor both of them share.
  const cardEl = elementWith(src, 'className="ft-composer-card"')
  need(!cardEl.includes('ft-composer-outside'), `${label}: the outside line is still nested inside the card`)
  need(!cardEl.includes('ProjectSelect'), `${label}: ProjectSelect must live on the outside line, not in the card`)
  need(!cardEl.includes('ContextUsageBar'), `${label}: the context gauge must live on the outside line, not in the card`)
  const frameEl = elementWith(src, 'className="ft-composer-frame"')
  need(frameEl.includes('{card}') && frameEl.includes('{outside}'), `${label}: the frame must render card + outside`)
  need(
    frameEl.indexOf('{card}') < frameEl.indexOf('{outside}'),
    `${label}: the outside line must render AFTER the card`,
  )
  const outsideEl = elementWith(src, 'className="ft-composer-outside"')
  need(!outsideEl.includes('ft-composer-toolbar'), `${label}: the toolbar belongs inside the card, not the outside line`)
  need(!outsideEl.includes('ft-composer-card'), `${label}: the outside line must not re-create the card`)

  // The toolbar row order: + -> attach -> `@` | model -> input.right -> send (the
  // outside line must not steal any of them). #272 moved PermissionControls OUT of the
  // card, so it is no longer a cell in this row — it is asserted on the outside-left
  // group right below, together with Select Project.
  const cardAt = src.indexOf('className="ft-composer-card"')
  const outsideAt = src.indexOf('className="ft-composer-outside"')
  const inCard = src.slice(cardAt, outsideAt > cardAt ? outsideAt : src.length)
  const order = [
    ['the `+` seat-menu trigger', '<ComposerSeatMenu'],
    ['the attach button', 'ft-composer-upload-corner'],
    ['the `@` bot-mention button', 'ft-composer-mention'],
    ['the model Select', 'className="ft-composer-model"'],
    ['the conversation.input.right strip', 'name="conversation.input.right"'],
    ['the send button', 'ft-composer-send'],
  ]
  let prev = -1
  let prevName = ''
  for (const [name, needle] of order) {
    const at = inCard.indexOf(needle)
    need(at >= 0, `${label}: the toolbar lost ${name} (${needle})`)
    need(at > prev, `${label}: ${name} must come after ${prevName} in the toolbar row`)
    prev = at
    prevName = name
  }
  const leftAt = inCard.indexOf('ft-composer-toolbar-left')
  const rightAt = inCard.indexOf('ft-composer-toolbar-right')
  need(leftAt > 0 && rightAt > leftAt, `${label}: the toolbar needs a left group before the right group`)
  for (const needle of ['<ComposerSeatMenu', 'ft-composer-upload-corner', 'ft-composer-mention']) {
    const at = inCard.indexOf(needle)
    need(at > leftAt && at < rightAt, `${label}: ${needle} must sit in .ft-composer-toolbar-left`)
  }
  for (const needle of ['className="ft-composer-model"', 'name="conversation.input.right"', 'ft-composer-send']) {
    const at = inCard.indexOf(needle)
    need(at > rightAt, `${label}: ${needle} must sit in .ft-composer-toolbar-right`)
  }
  // #272: the card carries no picker at all, and the outside-left group is
  // `ProjectSelect` -> `PermissionControls`.
  need(!inCard.includes('<PermissionControls'), `${label}: PermissionControls must NOT sit in the card (#272)`)
  const outsideLeft = elementWith(src, 'className="ft-composer-outside-left"')
  need(outsideLeft.includes('<PermissionControls'), `${label}: PermissionControls must sit on the outside-left line`)
  need(
    outsideLeft.indexOf('<ProjectSelect') < outsideLeft.indexOf('<PermissionControls'),
    `${label}: PermissionControls must sit right of Select Project on the outside line`,
  )

  // The toolbar strip is gone (round-2 decisions #2/#3), which is also what keeps
  // the horizontal-wrapper count at exactly 2 (composer.bar + input.right): the
  // strip was the third one.
  need(
    !tokens.has('ft-composer-inline-slots'),
    `${label}: the deleted toolbar strip is back in the DOM`,
  )
  need(
    !src.includes('name="conversation.input.left"'),
    `${label}: the toolbar must not mount the conversation.input.left outlet any more`,
  )
}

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

// ── the `+` panel: occupied-seat list capped at 3 rows ──────────────────────
/**
 * Cap arithmetic for `.ft-composer-seatmenu-list`, derived from the CSS itself:
 * `max-height` must be exactly `3 x row + 2 x gap`, where `row` is the panel
 * row's min-height and `gap` is the list's own gap. Returns the numbers so the
 * NEG mutation can re-run the same arithmetic on a damaged copy.
 */
function seatMenuCapNumbers(cssText) {
  const rules = cssRules(cssText)
  const bodyOf = (sel) => rules.find((r) => r.selectors.includes(sel))?.body
  const list = bodyOf('.ft-composer-seatmenu-list')
  if (list === undefined) throw new Error('.ft-composer-seatmenu-list rule not found in App.css')
  if (!/overflow-y:\s*auto/.test(list)) throw new Error('the seat list must scroll, not clip')
  const max = Number(/max-height:\s*(\d+)px/.exec(list)?.[1])
  const gap = Number(/[;\s]gap:\s*(\d+)px/.exec(list)?.[1])
  const rowBody =
    bodyOf('.ft-composer-seatmenu-row') ??
    (() => {
      throw new Error('.ft-composer-seatmenu-row rule not found in App.css')
    })()
  const row = Number(/(?:min-)?height:\s*(\d+)px/.exec(rowBody)?.[1])
  if (!(max > 0)) throw new Error('.ft-composer-seatmenu-list has no max-height')
  if (!(row > 0)) throw new Error('.ft-composer-seatmenu-row has no height')
  if (!Number.isFinite(gap)) throw new Error('.ft-composer-seatmenu-list has no gap')
  if (max !== cap(row, gap)) throw new Error(`seat-list cap ${max}px != 3 x ${row} + 2 x ${gap} = ${cap(row, gap)}px`)
  return { max, row, gap }
}

check('the `+` seat list is capped at 3 rows, then scrolls', () => {
  const { row, gap, max } = seatMenuCapNumbers(css)
  if (!/scrollbar-width:\s*thin/.test(bodyOf('.ft-composer-seatmenu-list') ?? '')) {
    throw new Error('the seat list must keep the thin-scrollbar idiom')
  }
  // NEG: a cap that drifted by one row must be rejected by the same arithmetic.
  const damaged = css.replace(
    /(\.ft-composer-seatmenu-list\s*\{[^}]*max-height:\s*)\d+px/,
    `$1${cap(row, gap) + row}px`,
  )
  if (damaged === css) throw new Error('NEG mutation did not match the seat-list max-height')
  let rejected = false
  try {
    seatMenuCapNumbers(damaged)
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error(`NEG seat-list cap of ${max + row}px was accepted`)
})

// ── the card's single toolbar row ───────────────────────────────────────────
check('the composer card holds ONE toolbar row (no rail, no second control row)', () => {
  const toolbar = bodyOf('.ft-composer-toolbar')
  need(toolbar !== null, '.ft-composer-toolbar rule not found in App.css')
  need(/display:\s*flex/.test(toolbar), '.ft-composer-toolbar must be a flex row')
  need(/flex-direction:\s*row/.test(toolbar), '.ft-composer-toolbar must lay its groups in one ROW')
  need(/align-items:\s*center/.test(toolbar), '.ft-composer-toolbar must centre its controls')
  need(/(?:^|[;\s])gap:\s*2px/.test(toolbar), '.ft-composer-toolbar must use the agreed 2px gap')
  need(!/flex-wrap:\s*wrap/.test(toolbar), 'a wrapping toolbar is not one row')

  const left = bodyOf('.ft-composer-toolbar-left')
  need(left !== null && /display:\s*flex/.test(left) && /align-items:\s*center/.test(left), '.ft-composer-toolbar-left must be a centred flex row')
  const right = bodyOf('.ft-composer-toolbar-right')
  need(right !== null && /display:\s*flex/.test(right) && /align-items:\s*center/.test(right), '.ft-composer-toolbar-right must be a centred flex row')
  need(/margin-(?:left|inline-start):\s*auto/.test(right), 'the right group must push itself to the end of the toolbar row')
  need(/min-width:\s*0/.test(right), 'the right group must be allowed to shrink the model picker')

  // NEG: a stacked toolbar must be rejected by this same predicate.
  const damaged = css.replace(
    /(\.ft-composer-toolbar\s*\{[^}]*flex-direction:\s*)row/,
    '$1column',
  )
  if (damaged === css) throw new Error('NEG mutation did not match .ft-composer-toolbar flex-direction')
  const damagedBody = cssRules(damaged).find((r) => r.selectors.includes('.ft-composer-toolbar'))?.body ?? ''
  let rejected = false
  try {
    need(/flex-direction:\s*row/.test(damagedBody), 'stacked toolbar accepted')
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error('NEG column-stacked .ft-composer-toolbar was accepted')
})

/**
 * Source-side predicate for round-2 decisions #2/#3: no composer may emit the
 * toolbar strip or mount the `conversation.input.left` outlet. The strip's
 * `.ft-composer-inline-slots` CSS rules are another lane's file, so nothing here
 * reads App.css for it.
 */
function noToolbarStrip(label, src) {
  if (stripTsComments(src).includes('ft-composer-inline-slots')) {
    throw new Error(`${label}: .ft-composer-inline-slots is emitted again`)
  }
  if (src.includes('seatMenuOpen')) {
    throw new Error(`${label}: the dead seat-menu hidden-class plumbing is back`)
  }
  if (src.includes('name="conversation.input.left"')) {
    throw new Error(`${label}: the conversation.input.left outlet is back in the composer`)
  }
  return true
}

check('the inline conversation.input.left strip is gone from both composers', () => {
  for (const [label, src] of COMPOSERS) noToolbarStrip(label, src)
  // The seat still has a home: the `+` panel queries it exactly once and renders its
  // occupants through the outlet (the outlet's name is `{section.seat}`, not a literal).
  if (count(seatMenu, "useSlotEntries('conversation.input.left')") !== 1) {
    throw new Error('the `+` panel must query conversation.input.left exactly once')
  }
  if (count(seatMenu, 'name={section.seat}') !== 1) {
    throw new Error('the `+` panel must mount the seat outlet from its section')
  }
  // NEG: the same predicate must reject a composer that re-mounts the strip.
  let rejected = false
  try {
    noToolbarStrip('NEG', composer.replace(
      '<ComposerSeatMenu',
      '<div className="ft-composer-inline-slots" />\n          <ComposerSeatMenu',
    ))
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error('NEG re-mounted .ft-composer-inline-slots was accepted')
})

check('the toolbar LEFT group mounts no plugin outlet (no glyph beside the permission picker)', () => {
  // Round-2 decisions #2/#3 stated as a shape: a plugin rendered inside the left group
  // IS the strip under another name. Model/right seats stay in the right group.
  for (const [label, src] of COMPOSERS) {
    const left = elementWith(src, 'className="ft-composer-toolbar-left"')
    need(!left.includes('<HostSlotOutlet'), `${label}: a plugin outlet is mounted in the toolbar left group`)
  }
  // NEG: the strip's outlet put back into the left group must be rejected.
  let rejected = false
  try {
    const damaged = composer.replace(
      '<ComposerSeatMenu',
      '<HostSlotOutlet name="conversation.input.left" />\n          <ComposerSeatMenu',
    )
    const left = elementWith(damaged, 'className="ft-composer-toolbar-left"')
    need(!left.includes('<HostSlotOutlet'), 'NEG outlet accepted')
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error('NEG plugin outlet in the toolbar left group was accepted')
})

check('the outside line sits UNDER the card and holds project + gauge', () => {
  const outside = bodyOf('.ft-composer-outside')
  need(outside !== null, '.ft-composer-outside rule not found in App.css')
  need(/display:\s*flex/.test(outside) && /align-items:\s*center/.test(outside), '.ft-composer-outside must be a centred flex row')
  // 12px horizontal == the card's inner padding, so the folder glyph lines up with
  // the `+` button above it and the gauge ends on the send button's edge.
  need(/padding:\s*6px\s+12px\s+0/.test(outside), '.ft-composer-outside must use the agreed 6px/12px top padding')
  const left = bodyOf('.ft-composer-outside-left')
  need(left !== null && /gap:\s*4px/.test(left) && /font-size:\s*11px/.test(left), '.ft-composer-outside-left needs gap 4px + 11px meta type')
  need(/color:\s*var\(--ft-text-muted\)/.test(left), 'the outside line must read as muted meta text')
  const right = bodyOf('.ft-composer-outside-right')
  need(right !== null && /margin-(?:left|inline-start):\s*auto/.test(right), '.ft-composer-outside-right must be pushed to the end')
  need(/font-size:\s*11px/.test(right), '.ft-composer-outside-right needs the 11px meta type')
  need(/color:\s*var\(--ft-text-muted\)/.test(right), 'the outside line must read as muted meta text')
  // The frame is the positioning context both rows share.
  const frame = bodyOf('.ft-composer-frame')
  need(frame !== null && /position:\s*relative/.test(frame), '.ft-composer-frame must be position: relative')
})

check('the composer bottom row is one line: + attach permission slots | model right send', () => {
  for (const [label, src] of COMPOSERS) assertCardGeometry(label, src)
  // NEG: the pre-rework rail card must be rejected by the same predicate.
  let rejected = false
  try {
    assertCardGeometry('OLD_CARD', OLD_CARD)
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error('NEG card with the vertical left rail was accepted')
})

check('the bottom row is OUTSIDE the card, on the frame, so it starts at the card edge', () => {
  // Source-structure half of the same claim, plus the CSS side: the card stacks its
  // input wrap over the toolbar, and the outside line is not inside either of them.
  for (const [label, src] of COMPOSERS) {
    const cardEl = elementWith(src, 'className="ft-composer-card"')
    const inputWrap = elementWith(src, 'className="ft-composer-input-wrap"')
    need(
      cardEl.indexOf('ft-composer-input-wrap') < cardEl.indexOf('ft-composer-toolbar'),
      `${label}: the toolbar must come AFTER the input wrap inside the card`,
    )
    need(!inputWrap.includes('ft-composer-toolbar'), `${label}: the toolbar is still nested in the input row`)
    need(!inputWrap.includes('ft-composer-outside'), `${label}: the outside line is still nested in the input row`)
    const outsideAt = src.indexOf('className="ft-composer-outside"')
    const cardBounds = jsxBounds(src, src.lastIndexOf('<', src.indexOf('className="ft-composer-card"')))
    need(
      outsideAt > cardBounds[1],
      `${label}: the outside line must start after the card closes (card ends at ${cardBounds[1]}, outside at ${outsideAt})`,
    )
  }
  const card = rule('ft-composer-card')
  if (!/flex-direction:\s*column/.test(card)) throw new Error('.ft-composer-card must stack input wrap over the toolbar')

  // NEG: move the outside line INSIDE the card and the same predicate must fail.
  const cardAt = composer.indexOf('className="ft-composer-card"')
  const outsideTagAt = composer.indexOf('<div className="ft-composer-outside">')
  const outsideBounds = jsxBounds(composer, outsideTagAt)
  const outsideSeg = composer.slice(outsideBounds[0], outsideBounds[1])
  const cardBoundsForNeg = jsxBounds(composer, composer.lastIndexOf('<', cardAt))
  const withoutOutside = composer.slice(0, outsideBounds[0]) + composer.slice(outsideBounds[1])
  // Insert INSIDE the card: just before the card's own `</div>`.
  const cardCloseTagAt = cardBoundsForNeg[1] - '</div>'.length
  const nested = withoutOutside.slice(0, cardCloseTagAt) + outsideSeg + withoutOutside.slice(cardCloseTagAt)
  let rejected = false
  try {
    assertCardGeometry('NEG_nested', nested)
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error('NEG outside line nested inside the card was accepted')
})

check('the horizontal cap scrolls one line sideways', () => {
  const body = rule('ft-slot-scroll-x')
  if (!/overflow-x:\s*auto/.test(body)) throw new Error('horizontal cap needs overflow-x auto')
  if (!/flex-direction:\s*row/.test(body)) throw new Error('horizontal cap must lay its occupants in a row')
  if (!/white-space:\s*nowrap/.test(body)) throw new Error('horizontal cap must not wrap onto a second line')
  if (/flex-wrap:\s*wrap/.test(body)) throw new Error('a wrapping cap is not a cap')
})

check('the capped scroll containers share a thin scrollbar', () => {
  const vertical = ['ft-nav-items-scroll', 'ft-input-dock-scroll', 'ft-composer-dock-scroll', 'ft-footer-action-scroll', 'ft-composer-seatmenu-list']
  for (const cls of vertical) {
    if (!selectorTexts.some((s) => s.includes(`.${cls}::-webkit-scrollbar`) && !s.includes('-thumb'))) {
      throw new Error(`${cls} has no ::-webkit-scrollbar rule`)
    }
  }
  for (const cls of ['ft-slot-scroll-x']) {
    const ok = RULES.some(
      (r) =>
        r.selectors.some((s) => s.includes(`.${cls}::-webkit-scrollbar`) && !s.includes('-thumb')) &&
        /height:\s*8px/.test(r.body),
    )
    if (!ok) throw new Error(`${cls} needs a horizontal scrollbar rule (height: 8px)`)
  }
})

check('every capped seat is rendered through its wrapper', () => {
  // One nav seat, on the rail (the collapsed-sidebar duplicate died with #252).
  if (count(botRail, 'name="shell.nav.item"') !== 1) throw new Error('expected one nav outlet on the rail')
  if (count(sidebar, 'name="shell.nav.item"') !== 0) throw new Error('the sidebar must not mount the nav seat any more')
  if (count(botRail, 'ft-rail-scroll--plugins') !== 1) throw new Error('the rail nav cluster must be wrapped')
  if (count(sidebar, 'ft-footer-action-scroll') !== 1) throw new Error('the footer action group must be wrapped')
  for (const [name, src] of COMPOSERS) {
    if (count(src, 'name="conversation.input.dock"') !== 1) throw new Error(`${name}: input.dock outlet missing`)
    if (count(src, 'ft-input-dock-scroll') !== 1) throw new Error(`${name}: input.dock is not wrapped`)
    if (count(src, 'name="conversation.composer.dock"') !== 1) throw new Error(`${name}: composer.dock outlet missing`)
    if (count(src, 'ft-composer-dock-scroll') !== 1) throw new Error(`${name}: composer.dock is not wrapped`)
    if (count(src, 'name="conversation.composer.bar"') !== 1) throw new Error(`${name}: composer.bar outlet missing`)
    // Round-2 decisions #2/#3: the composer no longer mounts input.left at all.
    if (count(src, 'name="conversation.input.left"') !== 0) throw new Error(`${name}: the toolbar strip's input.left outlet is back`)
    if (count(src, 'name="conversation.input.right"') !== 1) throw new Error(`${name}: input.right outlet missing`)
    // Exactly TWO horizontal wrappers per composer: composer.bar and input.right.
    // The inline left strip is its own cap and must NOT add a third (the strip does
    // not nest one, which assertCardGeometry above already locks).
    if (count(src, 'ft-slot-scroll-x') !== 2) throw new Error(`${name}: composer bar / input.right must both be wrapped (and nothing else)`)
  }
  if (count(seatMenu, "useSlotEntries('conversation.input.left')") !== 1) throw new Error('the seat menu must query the input.left seat')
  if (count(seatMenu, 'ft-composer-seatmenu-list') !== 1) throw new Error('the seat menu body is not wrapped in .ft-composer-seatmenu-list')
  if (count(seatMenu, 'ft-composer-seatmenu-empty') !== 1) throw new Error('the seat menu lost its empty state')
  for (const [name, src] of [['ChatPanel', chatPanel], ['MessageBubble', bubble]]) {
    if (count(src, 'ft-slot-scroll-x') !== 1) throw new Error(`${name}: the header / actions seat is not wrapped`)
  }
  if (count(settingsPanel, 'ft-slot-scroll-x') !== 1) throw new Error('the settings tab strip is not wrapped')
})

check('the nav wrapper encloses the outlet (not the other way round)', () => {
  const wrapOpen = botRail.indexOf('<div className="ft-rail-scroll ft-rail-scroll--plugins">')
  const outlet = botRail.indexOf('name="shell.nav.item"', wrapOpen)
  const wrapClose = botRail.indexOf('</div>', outlet)
  if (!(wrapOpen >= 0 && outlet > wrapOpen && wrapClose > outlet)) throw new Error('nav outlet is outside the scroll wrapper')
})

check('the project picker fits its label, capped, then ellipsizes', () => {
  // Scope moved with the control: the picker now lives on the OUTSIDE line, not in
  // the deleted `.ft-composer-bottom-left` group.
  if (selectorTexts.some((s) => s.includes('.ft-composer-bottom-left'))) {
    throw new Error('the deleted .ft-composer-bottom-left selector is still in App.css')
  }
  const rootBody = bodiesLike(/^\.ft-composer-outside\b.*\.ft-composer-project\.ant-select$/)[0]
  need(rootBody !== undefined, 'no `.ft-composer-outside… .ft-composer-project.ant-select` rule in App.css')
  // A bare `width: Npx` — max-width/min-width are fine (and needed).
  if (/(?:^|[;\s])width:\s*\d+px/.test(rootBody)) throw new Error('the picker must not reserve a fixed width')
  if (!/width:\s*auto/.test(rootBody)) throw new Error('the picker must size to its label')
  const capPx = Number(/max-width:\s*(\d+)px/.exec(rootBody)?.[1])
  if (!(capPx > 0)) throw new Error('the picker needs a max-width cap')

  const itemBody = bodiesLike(/^\.ft-composer-outside\b.*\.ft-composer-project\s+\.ant-select-selection-item$/)[0]
  need(itemBody !== undefined, 'no `.ft-composer-outside… .ft-composer-project .ant-select-selection-item` rule in App.css')
  if (!/text-overflow:\s*ellipsis/.test(itemBody)) throw new Error('a long folder name must ellipsize')
  if (!/overflow:\s*hidden/.test(itemBody)) throw new Error('ellipsis needs overflow: hidden')
  const itemCap = Number(/max-width:\s*(\d+)px/.exec(itemBody)?.[1])
  if (!(itemCap > 0 && itemCap <= capPx - 24)) {
    throw new Error(`label cap ${itemCap}px must leave room for the arrow inside the ${capPx}px cap`)
  }
  // The visible label is the basename; the full path lives in the tooltip.
  if (!/const basename = path\.split/.test(composer)) throw new Error('the picker must label the folder by its basename')
  if (!/title=\{path \?/.test(composer)) throw new Error('the tooltip must carry the full path')

  // NEG: the same predicate must reject a picker pinned to a fixed width.
  const damaged = css.replace(
    /(\.ft-composer-outside[^{]*\.ft-composer-project\.ant-select\s*\{[^}]*width:\s*)auto/,
    '$1 180px',
  )
  if (damaged === css) throw new Error('NEG mutation did not match the project picker width')
  const damagedRoot = cssRules(damaged).filter((r) => r.selectors.some((s) => /^\.ft-composer-outside\b.*\.ft-composer-project\.ant-select$/.test(s)))[0]?.body ?? ''
  let rejected = false
  try {
    need(!/(?:^|[;\s])width:\s*\d+px/.test(damagedRoot) && /width:\s*auto/.test(damagedRoot), 'fixed width accepted')
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error('NEG fixed-width project picker was accepted')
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
