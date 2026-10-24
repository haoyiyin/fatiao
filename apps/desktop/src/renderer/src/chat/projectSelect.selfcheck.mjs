#!/usr/bin/env node
/**
 * chat/projectSelect.selfcheck.mjs — the composer's project picker must look and read
 * like the approval picker sitting next to it.
 *
 * WHY this exists (issue: 项目选择框字体不对齐 + 下拉是裸选项):
 *   · The folder picker was `size="small" variant="borderless"` with no type ramp of its
 *     own, so it rendered at the composer's inherited font size while the approval
 *     Select beside it is pinned to 12px/muted by
 *     `.ft-composer-card .ft-composer-permission .ant-select-selection-item`. Two selects
 *     in the same row visibly disagreed on font size.
 *   · The dropdown rows were bare labels ("无" / "选择文件夹…"): nothing told the user what
 *     either option does. They are two-line rows now (label + one-line explanation), and
 *     the bound folder's explanation is its FULL path (it used to be in the box tooltip,
 *     where it only appeared after the basename had already been ellipsized).
 *
 * Plain node, source-string assertions only (no React/DOM/electron):
 *   node apps/desktop/src/renderer/src/chat/projectSelect.selfcheck.mjs
 *
 * Gates:
 *   1. ProjectSelect's `size` / `variant` are byte-identical to PermissionControls'.
 *      (className must differ — they are different controls.)
 *   2. The dropdown has three rows (none / current folder / pick) and EVERY row carries
 *      a non-empty `desc`, rendered through `option.data.desc`.
 *   3. `.ft-composer-project-desc` lives in the existing App.css (no new stylesheet) with
 *      the 11px / secondary / 2px / line-height-1.3 rule.
 *   4. The project select's own type ramp matches the approval control (12px).
 *   5. i18n: `chat.projectNoneHint` / `chat.projectPickHint` exist in zh AND en with the
 *      agreed copy, and are whitelisted in MessageKey.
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

/** Grab the opening `<Select …>` tag that carries `className`, as a source string. */
function selectTag(className) {
  const at = composerSrc.indexOf(`className="${className}"`)
  assert.ok(at >= 0, `className="${className}" not found in ChatComposer.tsx`)
  const start = composerSrc.lastIndexOf('<Select', at)
  assert.ok(start >= 0 && start < at, `cannot find the <Select> opening tag for ${className}`)
  const end = composerSrc.indexOf('/>', at)
  assert.ok(end > at, `cannot delimit the <Select> opening tag for ${className}`)
  return composerSrc.slice(start, end)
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
  /optionRender=\{\(option\) => \(/.test(projTag + composerSrc.slice(composerSrc.indexOf(optEnd), composerSrc.indexOf(optEnd) + 900)) &&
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
function ruleBody(selector) {
  const at = cssSrc.indexOf(selector)
  if (at < 0) return null
  const open = cssSrc.indexOf('{', at)
  if (open < 0) return null
  const close = cssSrc.indexOf('}', open)
  return close < 0 ? null : cssSrc.slice(open + 1, close)
}
const projItem = ruleBody('.ft-composer-bottom-left .ft-composer-project .ant-select-selection-item')
const permItem = ruleBody('.ft-composer-card .ft-composer-permission .ant-select-selection-item')
check('project select item rule found', projItem !== null)
check('approval select item rule found', permItem !== null)
check(
  'project select item font-size matches the approval select (12px)',
  /font-size:\s*12px/.test(projItem ?? '') && /font-size:\s*12px/.test(permItem ?? ''),
  `project=${projItem} permission=${permItem}`,
)
check('project select item colour is muted like the approval select', /color:\s*var\(--ft-text-muted\)/.test(projItem ?? ''))

// ── 5. i18n (zh + en, whitelisted) ────────────────────────────────────────────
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
const EXPECT = {
  'chat.projectNoneHint': {
    zh: '不绑定目录：Agent 在你给的工作区里自由读写',
    en: 'No folder: the agent works anywhere in your workspace',
  },
  'chat.projectPickHint': {
    zh: '选一个文件夹作为这个会话的根目录',
    en: 'Pick a folder to scope this chat',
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
