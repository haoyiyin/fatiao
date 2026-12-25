#!/usr/bin/env node
/**
 * layout/rtlPolish.selfcheck.mjs
 *
 * Why this gate exists: the real-device Arabic (dir="rtl") screenshots exposed
 * layout/composer polish defects that no pure geometry unit could catch — the
 * sidebar list overran the footer/scrollbar on Windows, session/search/bot copy
 * ignored the RTL start edge, the send glyph pointed the wrong way, and the
 * model picker could paint empty parentheses left by missing metadata.
 *
 * This gate pins the CSS contracts (base logical/scroll hygiene + RTL overrides)
 * and the ModelPicker empty-parenthesis/badge guard, with negative controls for
 * every rule. It also re-asserts the pre-existing RTL invariants this work must
 * not break (heatmap inner LTR pin, .ft-dir-arrow mirror, toolbar-right override).
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/layout/rtlPolish.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripEmptyParentheses } from '../chat/ModelPicker.tsx'

const HERE = dirname(fileURLToPath(import.meta.url))
const CSS = readFileSync(join(HERE, '..', 'App.css'), 'utf8')
const PICKER = readFileSync(join(HERE, '..', 'chat', 'ModelPicker.tsx'), 'utf8')
const COMPOSER = readFileSync(join(HERE, '..', 'chat', 'ChatComposer.tsx'), 'utf8')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL ${name}: ${err?.message ?? err}`)
  }
}

/** Top-level CSS leaf rules; at-rules are containers and skipped. */
function cssRules(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  let i = 0
  while (i < clean.length) {
    const open = clean.indexOf('{', i)
    if (open < 0) break
    const selector = clean.slice(i, open).trim()
    let depth = 1
    let j = open + 1
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth++
      else if (clean[j] === '}') depth--
      j++
    }
    if (!selector.startsWith('@')) {
      out.push({
        selectors: selector.split(',').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean),
        body: clean.slice(open + 1, j - 1),
      })
    }
    i = j
  }
  return out
}

const normDecl = (body, prop) =>
  [...body.matchAll(new RegExp(`(?:^|[;\\s])${prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+);`, 'g'))]
    .map((m) => m[1].trim())

function hasDecl(rules, selector, prop, valueRe) {
  return rules
    .filter((r) => r.selectors.includes(selector))
    .some((r) => normDecl(r.body, prop).some((v) => valueRe.test(v)))
}

function hasRule(rules, selector) {
  return rules.some((r) => r.selectors.includes(selector))
}

function cssFailures(cssText) {
  const rules = cssRules(cssText)
  const failures = []
  const need = (cond, msg) => {
    if (!cond) failures.push(msg)
  }
  const needDecl = (selector, prop, valueRe, why) =>
    need(hasDecl(rules, selector, prop, valueRe), why ?? `${selector} lost ${prop} ${valueRe}`)

  // ── sidebar scroll hygiene (Windows bottom-edge clipping) ────────────────
  needDecl('.ft-sidebar', 'min-height', /^0$/, '.ft-sidebar must be min-height: 0')
  needDecl('.ft-sidebar', 'overflow', /^hidden$/, '.ft-sidebar must clip its flex children (overflow: hidden)')
  needDecl('.ft-sidebar-list', 'flex', /^1 1 0$/, '.ft-sidebar-list must be flex: 1 1 0')
  needDecl('.ft-sidebar-list', 'min-height', /^0$/, '.ft-sidebar-list must set min-height: 0 (scrollbar/footer overlap)')
  needDecl('.ft-sidebar-list', 'overflow-y', /^auto$/, '.ft-sidebar-list must own vertical scrolling')
  needDecl('.ft-sidebar-list', 'padding-bottom', /^[1-9]\d*px$/, '.ft-sidebar-list needs bottom breathing room above the footer')
  needDecl('.ft-sidebar-list-header', 'flex-shrink', /^0$/, '.ft-sidebar-list-header must not shrink')

  // ── logical sidebar/search/header alignment + truncation ────────────────
  needDecl('.ft-session-item', 'padding-inline-start', /^12px$/, '.ft-session-item lost logical start padding')
  needDecl('.ft-session-item', 'padding-inline-end', /^3px$/, '.ft-session-item lost logical end padding')
  needDecl('.ft-session-item', 'text-align', /^start$/, '.ft-session-item must align start')
  needDecl('.ft-session-title', 'text-align', /^start$/, '.ft-session-title must align start')
  needDecl('.ft-session-title', 'text-overflow', /^ellipsis$/, '.ft-session-title lost ellipsis truncation')
  needDecl('.ft-session-title', 'overflow', /^hidden$/, '.ft-session-title must clip overflowing title')
  needDecl('.ft-session-title', 'white-space', /^nowrap$/, '.ft-session-title must stay single-line')
  needDecl('.ft-session-title', 'unicode-bidi', /^plaintext$/, '.ft-session-title must keep its mixed-direction ellipsis fix')
  needDecl('.ft-group-row', 'padding-inline-start', /^12px$/, '.ft-group-row lost logical start padding')
  needDecl('.ft-group-row', 'padding-inline-end', /^4px$/, '.ft-group-row lost logical end padding')
  needDecl('.ft-group-label', 'text-align', /^start$/, '.ft-group-label must align start')
  needDecl('.ft-group-label', 'text-overflow', /^ellipsis$/, '.ft-group-label lost ellipsis')
  needDecl('.ft-sidebar-bot-titles', 'text-align', /^start$/, '.ft-sidebar-bot-titles must align start')
  needDecl('.ft-sidebar-bot-name', 'text-align', /^start$/, '.ft-sidebar-bot-name must align start')
  needDecl('.ft-sidebar-bot-badge', 'text-align', /^start$/, '.ft-sidebar-bot-badge must align start')
  needDecl('.ft-search-panel .ant-input-affix-wrapper > .ant-input', 'text-align', /^start$/, 'sidebar search input must align start')
  needDecl('.ft-search-panel .ant-input-affix-wrapper > .ant-input', 'min-width', /^0$/, 'sidebar search input must be allowed to shrink')

  // ── RTL overrides for sidebar, search, bubbles, composer ─────────────────
  for (const sel of [
    "[dir='rtl'] .ft-sidebar-brand",
    "[dir='rtl'] .ft-sidebar-list-header",
    "[dir='rtl'] .ft-sidebar-bot-titles",
    "[dir='rtl'] .ft-sidebar-bot-name",
    "[dir='rtl'] .ft-sidebar-bot-badge",
    "[dir='rtl'] .ft-session-title",
    "[dir='rtl'] .ft-search-panel .ant-input-affix-wrapper > .ant-input",
    "[dir='rtl'] .ft-bubble-wrap",
    "[dir='rtl'] .ft-bubble-name",
    "[dir='rtl'] .ft-bubble-meta",
  ]) {
    needDecl(sel, 'text-align', /^start$/, `${sel} must align start`)
  }
  needDecl("[dir='rtl'] .ft-sidebar-bot-titles", 'align-items', /^flex-start$/, 'RTL bot header column must align to its start edge')
  needDecl("[dir='rtl'] .ft-nav-dot", 'margin-left', /^0$/, 'RTL unread dot must drop physical margin-left')
  needDecl("[dir='rtl'] .ft-nav-dot", 'margin-inline-start', /^auto$/, 'RTL unread dot must use logical margin-inline-start:auto')
  needDecl("[dir='rtl'] .ft-session-item", 'padding-inline-start', /^12px$/, 'RTL session row keeps start padding on the right')
  needDecl("[dir='rtl'] .ft-session-item", 'padding-inline-end', /^3px$/, 'RTL session row keeps end padding on the left')
  needDecl("[dir='rtl'] .ft-group-row", 'padding-inline-start', /^12px$/, 'RTL group row keeps start padding')
  needDecl("[dir='rtl'] .ft-group-row", 'padding-inline-end', /^4px$/, 'RTL group row keeps end padding')
  needDecl("[dir='rtl'] .ft-search-panel .ant-input-affix-wrapper > .ant-input", 'direction', /^rtl$/, 'RTL search input must follow rtl')

  needDecl("[dir='rtl'] .ft-chat", 'direction', /^rtl$/, 'RTL chat stream must stay rtl')
  needDecl("[dir='rtl'] .ft-composer", 'direction', /^rtl$/, 'RTL composer must stay rtl')
  needDecl("[dir='rtl'] .ft-composer-toolbar", 'direction', /^rtl$/, 'RTL composer toolbar must stay rtl')
  needDecl("[dir='rtl'] .ft-bubble-wrap-user", 'align-items', /^flex-end$/, 'RTL user bubble keeps end alignment')
  needDecl("[dir='rtl'] .ft-bubble-wrap-assistant", 'align-items', /^flex-start$/, 'RTL assistant bubble keeps start alignment')
  needDecl("[dir='rtl'] .ft-assistant-row", 'flex-direction', /^row$/, 'RTL assistant row must not reverse avatar/content order')
  needDecl("[dir='rtl'] .ft-assistant-row", 'min-width', /^0$/, 'RTL assistant row must be allowed to shrink')
  needDecl("[dir='rtl'] .ft-bubble-actions", 'text-align', /^start$/, 'RTL bubble actions keep start alignment')
  needDecl("[dir='rtl'] .ft-bubble-actions", 'margin-left', /^0$/, 'RTL bubble actions drop physical margin-left')
  needDecl("[dir='rtl'] .ft-bubble-actions", 'margin-right', /^0$/, 'RTL bubble actions drop physical margin-right')
  needDecl("[dir='rtl'] .ft-composer-send .anticon-send", 'transform', /^scaleX\(-1\)$/, 'RTL send arrow must mirror')

  // ── pre-existing RTL invariants that must remain untouched ───────────────
  needDecl('.ft-dir-arrow', 'display', /^inline-block$/, '.ft-dir-arrow base rule disappeared')
  needDecl("[dir='rtl'] .ft-dir-arrow", 'transform', /^scaleX\(-1\)$/, '.ft-dir-arrow lost its RTL mirror')
  needDecl("[dir='rtl'] .ft-composer-toolbar-right", 'margin-inline-start', /^auto$/, 'RTL toolbar-right lost its end pin')
  needDecl("[dir='rtl'] .ft-composer-outside-right", 'margin-inline-start', /^auto$/, 'RTL outside-right lost its end pin')
  needDecl("[dir='rtl'] .ft-heatmap-body", 'direction', /^ltr$/, 'RTL heatmap inner boxes must stay ltr-pinned')
  needDecl("[dir='rtl'] .ft-heatmap-months", 'direction', /^ltr$/, 'RTL heatmap months must stay ltr-pinned')
  need(!hasRule(rules, "[dir='rtl'] .ft-heatmap-scroll"), 'RTL heatmap scroller must stay on the document direction (heatmapPin relies on rtl)')
  return failures
}

function pickerFailures(src) {
  const failures = []
  const need = (cond, msg) => {
    if (!cond) failures.push(msg)
  }
  need(/export function stripEmptyParentheses\(/.test(src), 'ModelPicker must export stripEmptyParentheses')
  need(src.includes('option.label'), 'ModelPicker lost its label reference')
  need(/stripEmptyParentheses\(option\.label\)/.test(src), 'option labels are not stripped of empty parentheses')
  need(/stripEmptyParentheses\(option\.badge\.text\)/.test(src), 'badge text is not stripped/emptied safely')
  need(/delete next\.badge/.test(src), 'empty badge is not removed')
  need(/const badge = option\.badge && badgeText \?/.test(src), 'empty badge text is not collapsed to undefined')
  need(/normalizePickerOption\(selectedRaw\)/.test(src), 'selected option bypasses normalization')
  need(/options:\s*filtered\.options\.map\(\(option\) => normalizePickerOption\(option\)\)/.test(src), 'visible options bypass normalization')
  need(/const displayPlaceholder = stripEmptyParentheses\(placeholder\)/.test(src), 'placeholder is not stripped of empty parentheses')
  need(/title=\{selected \? selected\.label : displayPlaceholder\}/.test(src), 'trigger title does not use sanitized placeholder')
  need(/<span className="ft-model-picker-value">\{selected \? selected\.label : displayPlaceholder\}<\/span>/.test(src), 'trigger value does not use sanitized placeholder')
  // Keep the exact badge markup the existing fatiaoaiPicker gate pins.
  need(src.includes('{selected?.badge ? ('), 'trigger badge gate changed shape')
  need(src.includes('{option.badge ? ('), 'row badge gate changed shape')
  need(src.includes('<span className="ft-composer-option-label">{option.label}</span>'), 'option label span changed shape')
  return failures
}

function expectRed(label, source, mutate, guard) {
  const broken = mutate(source)
  assert.notStrictEqual(broken, source, `negative control did not mutate: ${label}`)
  const failures = guard(broken)
  check(`NEG ${label}`, () => assert.ok(failures.length > 0, 'broken source was still accepted'))
}

check('CSS RTL/layout contracts hold on App.css', () => {
  assert.deepEqual(cssFailures(CSS), [])
})
check('ModelPicker empty-suffix/empty-badge guard holds', () => {
  assert.deepEqual(pickerFailures(PICKER), [])
})

check('stripEmptyParentheses removes empty ASCII/full-width pairs but keeps real text', () => {
  assert.equal(stripEmptyParentheses('Provider / Model ()'), 'Provider / Model')
  assert.equal(stripEmptyParentheses('Provider / Model ( )'), 'Provider / Model')
  assert.equal(stripEmptyParentheses('Provider / Model （ ）'), 'Provider / Model')
  assert.equal(stripEmptyParentheses('()'), '')
  assert.equal(stripEmptyParentheses('A (())'), 'A')
  assert.equal(stripEmptyParentheses('Model (Pro)'), 'Model (Pro)')
  assert.equal(stripEmptyParentheses(undefined), '')
  assert.equal(stripEmptyParentheses(null), '')
})
check('NEG old un-sanitized label would leak empty parentheses', () => {
  const legacy = 'Provider / Model ()'
  assert.notEqual(legacy, stripEmptyParentheses(legacy))
})

check('ChatComposer mounts ModelPicker with translated empty-model placeholder (no hardcoded suffix)', () => {
  assert.match(COMPOSER, /composer\.model\.noneConfigured/)
  assert.match(COMPOSER, /<ModelPicker[\s\S]*?placeholder=\{[\s\S]*?composer\.model\.noneConfigured/)
  assert.doesNotMatch(COMPOSER, /composer\.model\.noneConfigured'\)\s*\+\s*['"]\s*\(\s*\)/)
})

// ── negative controls: each mutation must redden the matching guard ─────────
expectRed(
  'sidebar list loses min-height:0 (scrollbar overlaps footer)',
  CSS,
  (s) => s.replace(/(\.ft-sidebar-list\s*\{[^}]*?)min-height:\s*0;/, '$1'),
  cssFailures,
)
expectRed(
  'sidebar list loses bottom padding',
  CSS,
  (s) => s.replace(/(\.ft-sidebar-list\s*\{[^}]*?)padding-bottom:\s*14px;/, '$1'),
  cssFailures,
)
expectRed(
  'session title falls back to physical left alignment',
  CSS,
  (s) => s.replace(/(\.ft-session-title\s*\{[^}]*?)text-align:\s*start;/, '$1text-align: left;'),
  cssFailures,
)
expectRed(
  'RTL send arrow mirror is removed',
  CSS,
  (s) => s.replace(/\[dir='rtl'\] \.ft-composer-send \.anticon-send\s*\{[^}]*\}/, ''),
  cssFailures,
)
expectRed(
  'RTL bubble actions rule is removed',
  CSS,
  (s) => s.replace(/\[dir='rtl'\] \.ft-bubble-actions\s*\{[^}]*\}/, ''),
  cssFailures,
)
expectRed(
  'RTL heatmap scroller is wrongly pinned to ltr',
  CSS,
  (s) => `${s}\n[dir='rtl'] .ft-heatmap-scroll { direction: ltr; }\n`,
  cssFailures,
)
expectRed(
  'visible options stop normalizing labels/badges',
  PICKER,
  (s) => s.replace(
    'options: filtered.options.map((option) => normalizePickerOption(option)),',
    'options: filtered.options,',
  ),
  pickerFailures,
)
expectRed(
  'empty badge guard is dropped',
  PICKER,
  (s) => s.replace(
    'const badge = option.badge && badgeText ? { ...option.badge, text: badgeText } : undefined',
    'const badge = option.badge',
  ),
  pickerFailures,
)
expectRed(
  'placeholder bypasses empty-parenthesis sanitation',
  PICKER,
  (s) => s.replace(
    'const displayPlaceholder = stripEmptyParentheses(placeholder)',
    'const displayPlaceholder = placeholder',
  ),
  pickerFailures,
)

console.log(`\nrtlPolish.selfcheck.mjs: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
