#!/usr/bin/env node
/**
 * chat/projectSelect.selfcheck.mjs — the composer's project picker must look and read
 * like an approval picker, and (since the flat-UI rework) it lives on the line UNDER the
 * composer card, not in the card.
 *
 * WHY this exists (issue: 项目选择框字体不对齐 + 下拉是裸选项):
 *   · The folder picker was `size="small" variant="borderless"` with no type ramp of its
 *     own, so it rendered at the composer's inherited font size while the approval
 *     Select is pinned to 12px/secondary by the permission rule below. #272 put BOTH
 *     pickers on the same line (`.ft-composer-outside .ft-composer-permission
 *     .ant-select-selection-item`), so this gate now compares two neighbours instead of
 *     two rows that merely sat next to each other.
 *   · The dropdown rows were bare labels ("无" / "选择文件夹…"): nothing told the user what
 *     either option does. They are two-line rows now (label + one-line explanation), and
 *     the bound folder's explanation is its FULL path (it used to be in the box tooltip,
 *     where it only appeared after the basename had already been ellipsized).
 *
 * LAYOUT CHANGE (2026-10-26 flat-UI rework, spec §1): the picker moved OUT of the card.
 *   old: `.ft-composer-card > .ft-composer-bottom-left > ProjectSelect`
 *   new: `.ft-composer-frame > .ft-composer-outside > .ft-composer-outside-left >
 *         ProjectSelect`
 * Every App.css rule that styled the picker used to be scoped to
 * `.ft-composer-bottom-left`; that selector is deleted, so the type-ramp assertions are
 * re-pointed at the `.ft-composer-outside` scope, with a NEG mutation check each.
 *
 * Plain node, source-string assertions only (no React/DOM/electron):
 *   node apps/desktop/src/renderer/src/chat/projectSelect.selfcheck.mjs
 *
 * Gates:
 *   1. ProjectSelect's `size` / `variant` / arrow behaviour are byte-identical to
 *      PermissionControls'. (className must differ — they are different controls.)
 *   2. The dropdown has three rows (none / current folder / pick) and EVERY row carries
 *      a non-empty `desc`, rendered through `option.data.desc`.
 *   3. `.ft-composer-project-desc` lives in the existing App.css (no new stylesheet) with
 *      the 11px / secondary / 2px / line-height-1.3 rule.
 *   4. The project select's own type ramp matches the approval control (12px muted),
 *      scoped to the outside line.
 *   5. i18n: `chat.projectNoneHint` / `chat.projectPickHint` exist in zh AND en with the
 *      agreed copy (projects, not loose folders), and are whitelisted in MessageKey.
 *   6. GEOMETRY (new): the picker renders inside `.ft-composer-outside-left`, i.e. outside
 *      the card, and the deleted `.ft-composer-bottom-left` scope is gone from App.css.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const composerSrc = readFileSync(resolve(here, 'ChatComposer.tsx'), 'utf8')
const cssSrc = readFileSync(resolve(here, '..', 'App.css'), 'utf8')
const i18nSrc = readFileSync(resolve(here, '..', 'i18n', 'i18n.ts'), 'utf8')

let passed = 0
function check(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } else {
    console.error(`FAIL - ${name}${detail === undefined ? '' : ` — ${detail}`}`)
    process.exitCode = 1
  }
}

/**
 * NEG half of an inverted pair: `predicate(mutated)` must THROW. In this file's idiom
 * that means the predicate is the same boolean expression the `check` above uses, wrapped
 * in an `assert.ok`, so a mutation that silently satisfies it is caught here.
 */
function rejects(name, predicate, mutated) {
  let accepted = true
  try {
    predicate(mutated)
  } catch {
    accepted = false
  }
  check(`NEG - ${name}`, accepted === false, 'the mutated source was accepted')
}

/**
 * End index (inclusive) of the JSX tag starting at `at`, ignoring `>` inside attribute
 * strings / `{}` expressions. Icons inside these selections are written with explicit
 * closing tags (`prefix={<FolderOutlined></FolderOutlined>}`) precisely because older
 * gates sliced at the first `/>`; slicing brace-aware makes the gate immune either way.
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
  throw new Error(`unterminated tag at ${at}`)
}

/** Grab the opening `<Select …>` tag that carries `className`, as a source string. */
function selectTag(className) {
  const at = composerSrc.indexOf(`className="${className}"`)
  assert.ok(at >= 0, `className="${className}" not found in ChatComposer.tsx`)
  const start = composerSrc.lastIndexOf('<Select', at)
  assert.ok(start >= 0 && start < at, `cannot find the <Select> opening tag for ${className}`)
  const end = tagEnd(composerSrc, start)
  return composerSrc.slice(start, end + 1)
}

/** Pull a JSX prop out of a tag source string (bare string or `{expr}` form). */
function prop(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}=(?:\{([^}]*)\}|"([^"]*)")`))
  if (!m) return null
  return m[1] !== undefined ? `{${m[1]}}` : m[2]
}

// ── 1. same size / variant as the approval picker ──────────────────────────────
const permTag = selectTag('ft-composer-permission')
const projTag = selectTag('ft-composer-project')
check('approval picker still declares both size and variant', prop(permTag, 'size') !== null && prop(permTag, 'variant') !== null)
check(
  `ProjectSelect size === PermissionControls size (both "${prop(permTag, 'size')}")`,
  prop(projTag, 'size') === prop(permTag, 'size'),
  `project=${prop(projTag, 'size')} permission=${prop(permTag, 'size')}`,
)
check(
  `ProjectSelect variant === PermissionControls variant (both "${prop(permTag, 'variant')}")`,
  prop(projTag, 'variant') === prop(permTag, 'variant'),
  `project=${prop(projTag, 'variant')} permission=${prop(permTag, 'variant')}`,
)
check(
  'the two pickers keep distinct classNames (they are different controls)',
  prop(projTag, 'className') !== prop(permTag, 'className'),
)
// The picker is also locked to the approval picker's arrow behaviour.
check(
  'ProjectSelect keeps popupMatchSelectWidth={false} like the approval picker',
  prop(projTag, 'popupMatchSelectWidth') === '{false}' && prop(permTag, 'popupMatchSelectWidth') === '{false}',
)
// Icon parity: both pickers carry a prefix icon (spec decision 2 — every control has one).
check(
  'both pickers carry a prefix icon',
  /prefix=\{<[A-Z][\w]*Outlined><\/[A-Z][\w]*Outlined>\}/.test(projTag) &&
    /prefix=\{<[A-Z][\w]*Outlined><\/[A-Z][\w]*Outlined>\}/.test(permTag),
  `project=${prop(projTag, 'prefix')} permission=${prop(permTag, 'prefix')}`,
)

// ── 2. three two-line rows, every one with a non-empty desc ────────────────────
const optStart = composerSrc.indexOf('const options = [', composerSrc.indexOf('export function ProjectSelect'))
const optEnd = composerSrc.indexOf('\n  ]', optStart)
assert.ok(optStart >= 0 && optEnd > optStart, 'cannot delimit the ProjectSelect options array')
const optBlock = composerSrc.slice(optStart, optEnd + 4)
const descCount = (optBlock.match(/\bdesc:/g) ?? []).length
check('the dropdown builds 3 rows with a desc each (none / current / pick)', descCount === 3, `desc: × ${descCount}`)
check('row 1 (chat.projectNone) carries chat.projectNoneHint', /label: t\(locale, 'chat\.projectNone'\)/.test(optBlock) && /desc: t\(locale, 'chat\.projectNoneHint'\)/.test(optBlock))
check('no row has an empty / hardcoded desc (every desc is copy or the real path)', !/desc:\s*(''|""|``)/.test(optBlock) && !/['"`][^'"`]*[\u4e00-\u9fff]/.test(optBlock.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')))
check('the bound folder row carries the FULL path as its desc', /desc: path\b/.test(optBlock))
check('row 3 (chat.projectPick) carries chat.projectPickHint', /label: t\(locale, 'chat\.projectPick'\)/.test(optBlock) && /desc: t\(locale, 'chat\.projectPickHint'\)/.test(optBlock))
check(
  'optionRender draws the label over option.data.desc (two-line row)',
  /<div>\{option\.data\.label\}<\/div>/.test(composerSrc) &&
    /<div className="ft-composer-project-desc">\{option\.data\.desc\}<\/div>/.test(composerSrc),
)

// ── 3. the desc style lives in the EXISTING stylesheet ────────────────────────
const descRuleAt = cssSrc.indexOf('.ft-composer-project-desc {')
assert.ok(descRuleAt >= 0, '.ft-composer-project-desc rule missing from App.css (do not create a new css file)')
const descRule = cssSrc.slice(descRuleAt, cssSrc.indexOf('}', descRuleAt))
check('desc rule: font-size 11px', /font-size:\s*11px/.test(descRule))
check('desc rule: secondary text colour', /color:\s*var\(--ft-text-secondary\)/.test(descRule))
check('desc rule: margin-top 2px', /margin-top:\s*2px/.test(descRule))
check('desc rule: line-height 1.3', /line-height:\s*1\.3/.test(descRule))

// ── 4. project select type ramp == approval select type ramp (12px muted) ─────
/** Find a rule by (a prefix of) its selector list and return its declaration body.
 *  Selectors may span several lines end with a comma, so we anchor on the selector
 *  text and then take the FIRST `{` after it (the rule's own opening brace). */
function ruleBody(cssText, selector) {
  const at = cssText.indexOf(selector)
  if (at < 0) return null
  const open = cssText.indexOf('{', at)
  if (open < 0) return null
  const close = cssText.indexOf('}', open)
  return close < 0 ? null : cssText.slice(open + 1, close)
}
// The picker's rules moved with the control: the scope is the outside line now.
const OUTSIDE_ITEM_SEL = '.ft-composer-outside .ft-composer-project .ant-select-selection-item'
// #272 — the approval picker moved onto this same line, so its ramp is scoped the same way.
const PERMISSION_ITEM_SEL = '.ft-composer-outside .ft-composer-permission .ant-select-selection-item'
const permItem = ruleBody(cssSrc, PERMISSION_ITEM_SEL)
check('approval select item rule found', permItem !== null)
const projItem = ruleBody(cssSrc, OUTSIDE_ITEM_SEL)
// The type-ramp predicate, reused by the NEG mutation below.
const outsideItemIsTypeRamped = (cssText) => {
  const body = ruleBody(cssText, OUTSIDE_ITEM_SEL)
  assert.ok(body !== null, `no \`${OUTSIDE_ITEM_SEL}\` rule in App.css`)
  assert.ok(/font-size:\s*12px/.test(body), `project item font-size must be 12px, got: ${body}`)
  assert.ok(/color:\s*var\(--ft-text-secondary\)/.test(body), 'project item colour must be --ft-text-secondary (muted measured unreadable on device)')
  assert.ok(/text-overflow:\s*ellipsis/.test(body), 'a long folder name must ellipsize')
  assert.ok(/max-width:\s*\d+px/.test(body), 'the label needs a max-width cap')
  return body
}
check('project select item rule found on the outside line', projItem !== null, OUTSIDE_ITEM_SEL)
check(
  'project select item font-size matches the approval select (12px)',
  /font-size:\s*12px/.test(projItem ?? '') && /font-size:\s*12px/.test(permItem ?? ''),
  `project=${projItem} permission=${permItem}`,
)
check(
  'project select item colour is secondary (muted 0.35 alpha measured unreadable at 12px)',
  /color:\s*var\(--ft-text-secondary\)/.test(projItem ?? ''),
)
check('the type-ramp predicate accepts the shipped stylesheet', (() => {
  try {
    outsideItemIsTypeRamped(cssSrc)
    return true
  } catch {
    return false
  }
})())
// NEG: an unstyled (14px, full-contrast) project item must be rejected by that predicate.
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const negMutated = cssSrc.replace(
  new RegExp(`(${reEscape(OUTSIDE_ITEM_SEL)}\\s*\\{[^}]*font-size:\\s*)12px`),
  '$114px',
)
check('NEG mutation actually rewrote the project item rule', negMutated !== cssSrc)
rejects('a 14px / full-contrast project item rule', outsideItemIsTypeRamped, negMutated)

// ── 5. geometry: the picker lives on the outside line, not in the card ────────
/** Bounds [start, end) of the JSX element that opens at `at`. */
function jsxBounds(src, at) {
  const openEnd = tagEnd(src, at)
  if (/\/\s*>$/.test(src.slice(at, openEnd + 1))) return [at, openEnd + 1]
  const name = /^<\s*([A-Za-z][\w.]*)/.exec(src.slice(at, openEnd + 1))?.[1]
  assert.ok(name !== undefined, `cannot read the tag name at ${at}`)
  let depth = 0
  let i = at
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    assert.ok(lt >= 0, `no closing </${name}> after ${at}`)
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
  throw new Error(`no closing </${name}> for the element at ${at}`)
}

/**
 * The layout predicate: the picker is rendered on the outside line, and its element is
 * NOT inside the card element. Reused verbatim by the NEG mutation below.
 */
function pickerIsOutsideTheCard(src) {
  const outsideLeftAt = src.indexOf('className="ft-composer-outside-left"')
  assert.ok(outsideLeftAt >= 0, 'no .ft-composer-outside-left group in the composer')
  const projectAt = src.indexOf('<ProjectSelect')
  assert.ok(projectAt >= 0, 'ProjectSelect is not rendered at all')
  assert.ok(projectAt > outsideLeftAt, 'ProjectSelect must render inside .ft-composer-outside-left')
  const cardAt = src.indexOf('className="ft-composer-card"')
  assert.ok(cardAt >= 0, 'no .ft-composer-card in the composer')
  const cardStart = src.lastIndexOf('<', cardAt)
  const [, cardEnd] = jsxBounds(src, cardStart)
  assert.ok(!src.slice(cardStart, cardEnd).includes('<ProjectSelect'), 'ProjectSelect is inside the card again')
  assert.ok(projectAt > cardEnd, `ProjectSelect must render after the card closes (card ends at ${cardEnd})`)
}
check('ProjectSelect lives on the outside line, outside the card', (() => {
  try {
    pickerIsOutsideTheCard(composerSrc)
    return true
  } catch (e) {
    return e.message
  }
})())
// NEG: nesting the picker back inside the card must be rejected by that predicate.
rejects('the picker nested back inside the card', pickerIsOutsideTheCard, (() => {
  const cardAt = composerSrc.indexOf('className="ft-composer-card"')
  const cardStart = composerSrc.lastIndexOf('<', cardAt)
  const [, cardEnd] = jsxBounds(composerSrc, cardStart)
  const closeAt = cardEnd - '</div>'.length
  return composerSrc.slice(0, closeAt) + '<ProjectSelect />' + composerSrc.slice(closeAt)
})())

// ── 6. the deleted `.ft-composer-bottom-left` scope is gone from App.css ──────
check(
  'App.css no longer styles the picker through .ft-composer-bottom-left',
  !cssSrc.includes('.ft-composer-bottom-left'),
  'the deleted group scope must be removed with the rail',
)
// NEG: a resurrected bottom-left rule must be rejected by the same predicate.
rejects(
  'a resurrected .ft-composer-bottom-left rule',
  (cssText) => assert.equal(cssText.includes('.ft-composer-bottom-left'), false, 'bottom-left scope is back'),
  `${cssSrc}\n.ft-composer-bottom-left { display: flex; }\n`,
)

// ── 7. i18n (zh + en, whitelisted) ────────────────────────────────────────────
function extractObj(marker) {
  const s = i18nSrc.indexOf(marker)
  assert.ok(s >= 0, `not found: ${marker}`)
  const open = i18nSrc.indexOf('{', s)
  let depth = 0
  let i = open
  for (; i < i18nSrc.length; i++) {
    if (i18nSrc[i] === '{') depth++
    else if (i18nSrc[i] === '}') {
      depth--
      if (depth === 0) {
        i += 1
        break
      }
    }
  }
  return Function('return ' + i18nSrc.slice(open, i))()
}
const zh = extractObj('const zh: Record<MessageKey, string> = {')
const en = extractObj('const en: Record<MessageKey, string> = {')
// User decision 2026-10-27: the picker is about PROJECTS, not loose folders.
const EXPECT = {
  'chat.projectNoneHint': {
    zh: '不绑定项目',
    en: 'Not bound to a project',
  },
  'chat.projectPickHint': {
    zh: '选择一个项目作为当前会话的根目录',
    en: "Choose a project as this chat's root folder",
  },
}
for (const [key, want] of Object.entries(EXPECT)) {
  check(`zh carries '${key}' with the agreed copy`, zh[key] === want.zh, JSON.stringify(zh[key]))
  check(`en carries '${key}' with the agreed copy`, en[key] === want.en, JSON.stringify(en[key]))
  check(`'${key}' is whitelisted in the MessageKey union`, i18nSrc.includes(`| '${key}'`))
}
// Both files must actually consume the keys through t(locale, key) — no hardcoded copy.
check(
  'ProjectSelect reads both hints through t(locale, …)',
  /t\(locale, 'chat\.projectNoneHint'\)/.test(composerSrc) && /t\(locale, 'chat\.projectPickHint'\)/.test(composerSrc),
)

console.log(`\nprojectSelect.selfcheck.mjs: ${passed} passed / ${process.exitCode ? '1+' : '0'} failed`)
if (process.exitCode) process.exit(process.exitCode)
