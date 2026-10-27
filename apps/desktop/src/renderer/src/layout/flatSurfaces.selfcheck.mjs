#!/usr/bin/env node
/**
 * flatSurfaces.selfcheck.mjs — round 2 lane B: the global "no box, no fill" sweep.
 *
 * Run (repo root):   node --import tsx apps/desktop/src/renderer/src/layout/flatSurfaces.selfcheck.mjs
 * (plain `node` works too — this file only reads text.)
 *
 * Why: user items #7 (alerts/notices flat), #8 (no big antd `Empty` illustration),
 * #9 (flat sandbox switch), #10 (add-model button without a fill), #13 (plugin buttons
 * flat) and the measured B1 bug (the main-chat composer card sat 17px lower than the
 * session one because `.ft-composer-outside` was only as tall as its contents) are all
 * ONE stylesheet. Nothing at runtime asserts a CSS declaration stays deleted, so a
 * later "helpful" refactor reintroduces a filled switch or a 100px empty-state
 * illustration and no test notices. These six static assertions are that gate.
 *
 * Locks:
 *   (a) `.ft-composer-outside` floors its height at >= 30px (measured target 34px) so
 *       the card does not shift depending on whether ProjectSelect renders;
 *   (b) `.ant-empty-image` is hidden;
 *   (c) the `.ant-alert` (and every variant) rules paint NO background and NO border,
 *       and no other `.ant-alert*` rule puts one back;
 *   (d) no `.ant-switch` track rule paints a filled background (transparent only);
 *       the knob (`-handle`) is what carries colour;
 *   (e) `.ant-btn-primary` sets a transparent background;
 *   (f) the add-provider Button in ModelAuthSection.tsx is `type="text"` with a
 *       leading `PlusOutlined`, not `type="primary"`.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cssPath = resolve(here, '..', 'App.css')
const tsxPath = resolve(here, 'ModelAuthSection.tsx')
const css = readFileSync(cssPath, 'utf8')
const tsx = readFileSync(tsxPath, 'utf8')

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

/* ── a comment-stripped, brace-matched CSS rule scanner (same shape as
      slots/scrollSlots.selfcheck.mjs): at-rules are containers only, their inner
      rules are scanned. ─────────────────────────────────────────────────────── */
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
          selectors: selector
            .split(',')
            .map((s) => s.trim().replace(/\s+/g, ' '))
            .filter(Boolean),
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
const firstBody = (selector) => RULES.find((r) => r.selectors.includes(selector))?.body ?? null
const flat = (body) => (body ?? '(missing rule)').replace(/\s+/g, ' ').trim()

/** A declaration value, `!important` stripped. */
function decl(body, prop) {
  const m = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;}]+)`, 'i').exec(body ?? '')
  return m ? m[1].replace(/\s*!important\s*$/i, '').trim() : null
}

/** First `<Tag …>` starting at/after `from`, brace- and quote-aware (no truncation
 *  on a `>` that lives inside an attribute value). */
function tagAt(src, from) {
  const start = src.indexOf('<', from)
  if (start < 0) return null
  let i = start + 1
  let quote = null
  let braces = 0
  while (i < src.length) {
    const ch = src[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '{') braces++
    else if (ch === '}') braces--
    else if (ch === '>' && braces === 0) {
      return { text: src.slice(start, i + 1), end: i + 1 }
    }
    i++
  }
  return null
}

// ── (a) the meta line under the card has a height floor ───────────────────────────
check('(a) .ft-composer-outside pins a min-height of at least 30px', () => {
  const body = firstBody('.ft-composer-outside')
  assert.ok(body !== null, '.ft-composer-outside rule not found in App.css')
  const minH = decl(body, 'min-height')
  assert.ok(minH !== null, `.ft-composer-outside declares no min-height: ${flat(body)}`)
  const px = Number(/(\d+(?:\.\d+)?)px/.exec(minH)?.[1])
  assert.ok(
    Number.isFinite(px) && px >= 30,
    `.ft-composer-outside min-height must be >= 30px (measured target 34px), got "${minH}"`,
  )
})

// ── (b) the Empty illustration is gone ───────────────────────────────────────────
check('(b) .ant-empty-image is display: none', () => {
  const body = firstBody('.ant-empty-image')
  assert.ok(body !== null, '.ant-empty-image rule not found in App.css (illustration is back)')
  assert.equal(decl(body, 'display'), 'none', `.ant-empty-image must be display:none, got "${flat(body)}"`)
})

// ── (c) alerts carry no box of their own ─────────────────────────────────────────
check('(c) every .ant-alert variant drops background AND border', () => {
  const VARIANTS = ['.ant-alert', '.ant-alert-info', '.ant-alert-success', '.ant-alert-warning', '.ant-alert-error']
  for (const sel of VARIANTS) {
    assert.ok(RULES.some((r) => r.selectors.includes(sel)), `no rule covers ${sel}`)
  }
  // The neutralising rule: one (grouped) rule that names all five and sets both.
  const neutral = RULES.find(
    (r) =>
      VARIANTS.every((sel) => r.selectors.includes(sel)) &&
      ['transparent', 'none'].includes(decl(r.body, 'background')) &&
      decl(r.body, 'border') === 'none',
  )
  assert.ok(neutral !== null, 'no rule neutralises background AND border on all five .ant-alert variants')
  // …and nothing anywhere else paints a filled/bordered alert back on.
  for (const r of RULES) {
    if (!r.selectors.some((s) => /^\.ant-alert(?![\w-])/.test(s))) continue
    const bg = decl(r.body, 'background')
    const border = decl(r.body, 'border')
    if (bg !== null) assert.equal(bg, 'transparent', `.ant-alert background must stay transparent: ${r.selectors} { ${flat(r.body)} }`)
    if (border !== null) assert.equal(border, 'none', `.ant-alert border must stay none: ${r.selectors} { ${flat(r.body)} }`)
  }
})

// ── (d) the switch track is an outline, not a pill ───────────────────────────────
check('(d) no .ant-switch track rule paints a filled background', () => {
  // Root `.ant-switch[.ant-switch-checked][:hover]` — anything that is NOT the knob.
  const trackRules = RULES.filter(
    (r) => r.selectors.some((s) => /^\.ant-switch(?![\w-])/.test(s)) && !r.selectors.some((s) => /-handle/.test(s)),
  )
  assert.ok(trackRules.length > 0, 'no .ant-switch rule found in App.css')
  const withTrackBg = trackRules.filter((r) => decl(r.body, 'background') !== null)
  assert.ok(withTrackBg.length > 0, 'the switch has no background declaration at all (antd default fill is back)')
  for (const r of withTrackBg) {
    assert.equal(
      decl(r.body, 'background'),
      'transparent',
      `switch track must be transparent: ${r.selectors.join(', ')} { ${flat(r.body)} }`,
    )
  }
  // The checked state must still be legible: bright border + a solid knob.
  const checkedBorder = RULES.filter(
    (r) => r.selectors.some((s) => /^\.ant-switch\.ant-switch-checked(?![\w-])/.test(s)),
  ).some((r) => decl(r.body, 'border-color') === 'var(--ft-text-title)')
  assert.ok(checkedBorder, 'the checked switch must brighten its border to --ft-text-title')
  const knob = RULES.filter((r) => r.selectors.some((s) => /^\.ant-switch(?:\.ant-switch-checked)? \.ant-switch-handle::before$/.test(s)))
  assert.ok(knob.length > 0, 'the switch knob (.ant-switch-handle::before) must be styled')
  assert.ok(
    knob.some((r) => decl(r.body, 'background') === 'var(--ft-text-title)'),
    'the checked knob must be a solid --ft-text-title',
  )
})

// ── (e) the primary button has no fill ───────────────────────────────────────────
check('(e) .ant-btn-primary sets a transparent background', () => {
  const primary = RULES.filter((r) => r.selectors.some((s) => /^\.ant-btn-primary(?![\w-])/.test(s)))
  assert.ok(primary.length > 0, 'no .ant-btn-primary rule in App.css')
  // Hover is the ONE place a tint is allowed; every other primary rule must stay clear.
  const fills = primary.filter(
    (r) => decl(r.body, 'background') !== null && !r.selectors.some((s) => /:hover$/.test(s)),
  )
  assert.ok(fills.length > 0, '.ant-btn-primary declares no background — antd keeps painting the accent fill')
  for (const r of fills) {
    assert.equal(
      decl(r.body, 'background'),
      'transparent',
      `primary button must not be filled: ${r.selectors.join(', ')} { ${flat(r.body)} }`,
    )
  }
  const hover = primary.find((r) => r.selectors.some((s) => /:hover$/.test(s)))
  assert.ok(hover !== undefined, 'the primary button needs an explicit hover (antd would fill it)')
  assert.equal(decl(hover.body, 'background'), 'var(--ft-bg-hover)', 'primary hover must be --ft-bg-hover')
})

// ── (f) the add-provider button is a flat text button ────────────────────────────
check('(f) the add-provider button is not type="primary"', () => {
  const buttons = []
  for (let i = 0; i < tsx.length; i++) {
    if (tsx.startsWith('<Button', i)) {
      const tag = tagAt(tsx, i)
      if (tag) {
        buttons.push(tag.text)
        i = tag.end - 1
      }
    }
  }
  const addTags = buttons.filter((t) => /onClick=\{openAddProvider\}/.test(t))
  assert.equal(addTags.length, 1, `expected exactly one add-provider <Button>, found ${addTags.length}`)
  const tag = addTags[0]
  assert.ok(!/type="primary"/.test(tag), `the add-provider button must not be type="primary": ${tag}`)
  assert.ok(/type="text"/.test(tag), `the add-provider button must be type="text": ${tag}`)
  assert.ok(/icon=\{<PlusOutlined\s*\/>\}/.test(tag), `the add-provider button needs a leading PlusOutlined: ${tag}`)
})

console.log(`\nflatSurfaces.selfcheck.mjs: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
