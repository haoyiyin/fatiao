#!/usr/bin/env node
/**
 * traceRowFlat.selfcheck.mjs — QA-1028 #5 gate (chat tool-call row).
 *
 * run:  node apps/desktop/src/renderer/src/chat/traceRowFlat.selfcheck.mjs
 *       (plain node — no tsx, no Electron, no DOM; auto-collected by
 *        apps/desktop/scripts/run-selfchecks.mjs because it sits under src/)
 *
 * THE TWO DEFECTS (user, real Mac QA-1028)
 *   1. An agent tool-call row painted a grey box: `.ft-tool-row` carried
 *      `border: 1px solid …` + `background: var(--ft-bg-subtle)`, while the whole
 *      composer/chat surface had already gone flat (`fix/composer-flat-ui`).
 *   2. The category badge printed the generic word for the SEGMENT
 *      (「提示词」/ "Prompt") instead of the plugin's name, so a row from the pack
 *      that is now called 灵魂 still read 提示词.
 *
 * WHAT THIS GATE DOES
 *   §1 (CSS, static): `.ft-tool-row` (and the nested variant) declares NO border
 *   and NO background fill, the head keeps its hover highlight, the disclosure
 *   chevron rule survives, and no other tool-row container rule puts a fill back.
 *   §2 (badge, behaviour): `traceRowPluginSlug()` + `traceBadgeLabel()` are
 *   sliced VERBATIM out of the shipped StreamRows.tsx (brace-matched + TS types
 *   stripped), so a change to the real rule fails this file immediately. Asserts
 *   a plugin call and a prompt row both name the plugin, and that an unknown slug
 *   falls back to the category word.
 *   §3 (wiring): the row renders `{badge}` (never the inline category word) and
 *   keeps `data-category` / the status glyph / the chevron untouched.
 *
 * NEGATIVE CONTROLS (run them, watch red, restore):
 *   (a) `background: var(--ft-bg-subtle, rgba(0, 0, 0, 0.03));` back into
 *       `.ft-tool-row` → "no background" reds;
 *   (b) make `traceBadgeLabel` ignore `pluginName` (always the category word) →
 *       "names the plugin" reds.
 *   The exact commands + sha256 pairs are in the lane report.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const rowsSrc = readFileSync(join(HERE, 'StreamRows.tsx'), 'utf8').replace(/\r\n/g, '\n')
const css = readFileSync(resolve(HERE, '..', 'App.css'), 'utf8').replace(/\r\n/g, '\n')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}: ${(err && err.message) || err}`)
  }
}

/* ── CSS scanner (same shape as layout/flatSurfaces.selfcheck.mjs): comments
      stripped, braces matched, at-rules treated as containers only. ───────── */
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

const rules = cssRules(css)
/** Every declaration of `prop` in a rule body (border-radius is not `border`). */
function decls(body, prop) {
  const out = []
  const re = new RegExp(`(?:^|;|\\{)\\s*${prop}\\s*:([^;}]*)`, 'g')
  let m
  while ((m = re.exec(body)) !== null) out.push(m[1].trim())
  return out
}
const rulesFor = (selector) => rules.filter((r) => r.selectors.includes(selector))

// ── §1 flat surface ─────────────────────────────────────────────────────────
check('.ft-tool-row rule exists', () => {
  assert.ok(rulesFor('.ft-tool-row').length > 0, 'the trace row container rule must exist')
})

check('.ft-tool-row paints NO background (flat surface)', () => {
  for (const rule of rulesFor('.ft-tool-row')) {
    const bgs = decls(rule.body, 'background').concat(decls(rule.body, 'background-color'))
    assert.deepEqual(bgs, [], `.ft-tool-row must not fill: ${JSON.stringify(bgs)}`)
  }
})

check('.ft-tool-row declares NO border (only the pill radius survives)', () => {
  for (const rule of rulesFor('.ft-tool-row')) {
    assert.deepEqual(decls(rule.body, 'border'), [], '.ft-tool-row must not draw a border')
    assert.deepEqual(decls(rule.body, 'border-top'), [], 'no top border on the container')
    assert.deepEqual(decls(rule.body, 'border-bottom'), [], 'no bottom border on the container')
    assert.deepEqual(decls(rule.body, 'border-color'), [], 'no border colour on the container')
  }
})

check('nested rows keep their indent but stay flat', () => {
  const nested = rulesFor('.ft-nested-tools .ft-tool-row')
  assert.ok(nested.length > 0, 'the nested-row rule must still exist')
  for (const rule of nested) {
    assert.deepEqual(decls(rule.body, 'background'), [], 'nested rows must not fill either')
    assert.deepEqual(decls(rule.body, 'border'), [], 'nested rows must not draw a border')
  }
})

check('the hover affordance survives (flat ≠ dead)', () => {
  const hover = rulesFor('.ft-tool-row-head:hover')
  assert.ok(hover.length > 0, '.ft-tool-row-head:hover must still exist')
  assert.ok(
    hover.some((r) => decls(r.body, 'background').length > 0),
    'the hover state must still tint the row head',
  )
})

check('the disclosure chevron still has its own rule', () => {
  assert.ok(rulesFor('.ft-tool-row-chevron').length > 0, '.ft-tool-row-chevron must still be styled')
})

// ── the REAL badge rule, sliced verbatim out of the shipped source ──────────
function sliceFn(src, name) {
  const start = src.indexOf('function ' + name)
  assert.notEqual(start, -1, `helper ${name} must exist in the shipped source`)
  const paren = src.indexOf('(', start)
  assert.notEqual(paren, -1, `helper ${name} must have a parameter list`)
  let pd = 0
  let closeParen = -1
  for (let j = paren; j < src.length; j++) {
    if (src[j] === '(') pd++
    else if (src[j] === ')') {
      pd--
      if (pd === 0) {
        closeParen = j
        break
      }
    }
  }
  assert.notEqual(closeParen, -1, `helper ${name} parameter list must be balanced`)
  const bodyOpen = src.indexOf('{', closeParen)
  let depth = 0
  for (let j = bodyOpen; j < src.length; j++) {
    if (src[j] === '{') depth++
    else if (src[j] === '}') {
      depth--
      if (depth === 0) return src.slice(start, j + 1)
    }
  }
  throw new Error('unbalanced braces in ' + name)
}

const categoryLabelSrc = stripTypeScriptTypes(
  (() => {
    const start = rowsSrc.indexOf('const CATEGORY_LABEL')
    assert.notEqual(start, -1, 'CATEGORY_LABEL table must exist')
    const eq = rowsSrc.indexOf('= {', start)
    assert.notEqual(eq, -1, 'CATEGORY_LABEL must be an object literal')
    const open = rowsSrc.indexOf('{', eq)
    let depth = 0
    for (let i = open; i < rowsSrc.length; i++) {
      if (rowsSrc[i] === '{') depth++
      else if (rowsSrc[i] === '}') {
        depth--
        if (depth === 0) return rowsSrc.slice(start, i + 1)
      }
    }
    throw new Error('unbalanced CATEGORY_LABEL')
  })(),
  { mode: 'transform' },
)
const pickSrc = stripTypeScriptTypes(sliceFn(rowsSrc, 'pick'), { mode: 'transform' })
const slugSrc = stripTypeScriptTypes(sliceFn(rowsSrc, 'traceRowPluginSlug'), { mode: 'transform' })
const labelSrc = stripTypeScriptTypes(sliceFn(rowsSrc, 'traceBadgeLabel'), { mode: 'transform' })

const { traceRowPluginSlug, traceBadgeLabel } = new Function(
  `${categoryLabelSrc}\n${pickSrc}\n${slugSrc}\n${labelSrc}\n` +
    'return { traceRowPluginSlug, traceBadgeLabel }',
)()

const copy = {
  soul: { name: '灵魂', nameEn: 'Soul', prompt: true },
  ask: { name: '提问', nameEn: 'Ask' },
  automation: { name: '自动化', nameEn: 'Automation' },
}
const slugOf = (category, toolName) => traceRowPluginSlug({ category, toolName, copy })
const labelOf = (locale, category, pluginName) =>
  traceBadgeLabel({ locale, category, pluginName })

// ── §2 the badge names the plugin ───────────────────────────────────────────
check('badge names the plugin for a plugin tool call (not the generic word)', () => {
  const slug = slugOf('plugin', 'plugin.soul.prompt')
  assert.equal(slug, 'soul')
  assert.equal(labelOf('zh', 'plugin', copy.soul.name), '灵魂')
  assert.equal(labelOf('en', 'plugin', copy.soul.nameEn), 'Soul')
  assert.notEqual(labelOf('zh', 'plugin', copy.soul.name), '插件')
})

check('badge resolves the api tool-name form too (plugin_<slug>_<tool>)', () => {
  assert.equal(slugOf('plugin', 'plugin_soul_prompt'), 'soul')
  assert.equal(slugOf('plugin', 'plugin_desktop-pet_smile'), 'desktop-pet')
})

check('a prompt row is badged with the pack that owns the system prompt (灵魂, not 提示词)', () => {
  assert.equal(slugOf('prompt', 'system_prompt'), 'soul')
  assert.equal(labelOf('zh', 'prompt', copy.soul.name), '灵魂')
  assert.notEqual(labelOf('zh', 'prompt', copy.soul.name), '提示词')
  assert.equal(labelOf('en', 'prompt', copy.soul.nameEn), 'Soul')
})

check('prompt pack = the enabled declarer, sorted (same rule as resolvePromptTemplate)', () => {
  assert.equal(
    traceRowPluginSlug({
      category: 'prompt',
      toolName: 'system_prompt',
      copy: { zeta: { prompt: true }, alpha: { prompt: true }, ask: {} },
    }),
    'alpha',
  )
})

check('unknown slug falls back to the category word (never blanks the badge)', () => {
  assert.equal(slugOf('plugin', 'plugin.ghost.doThing'), 'ghost')
  assert.equal(labelOf('zh', 'plugin', undefined), '插件')
  assert.equal(labelOf('en', 'plugin', undefined), 'Plugin')
  assert.equal(labelOf('zh', 'prompt', undefined), '提示词')
  assert.equal(labelOf('en', 'prompt', undefined), 'Prompt')
  // An uninstalled prompt pack => no declarer => category word.
  assert.equal(
    traceRowPluginSlug({ category: 'prompt', toolName: 'system_prompt', copy: { ask: {} } }),
    null,
  )
})

check('non-plugin rows keep the plain category word', () => {
  assert.equal(slugOf('terminal', 'bash'), null)
  assert.equal(labelOf('zh', 'terminal', undefined), '终端')
  assert.equal(slugOf('skill', 'skill_author'), null)
  assert.equal(labelOf('en', 'skill', undefined), 'Skill')
  assert.equal(slugOf('tool', 'read_file'), null)
})

check('a blank/whitespace pack name never wins over the category word', () => {
  assert.equal(labelOf('zh', 'plugin', '   '), '插件')
  assert.equal(labelOf('zh', 'plugin', ''), '插件')
})

// ── §3 render wiring ────────────────────────────────────────────────────────
const rowStart = rowsSrc.indexOf('export function ToolCallRow')
const rowEnd = rowsSrc.indexOf('export function ReasoningStreamRow')
assert.ok(rowStart !== -1 && rowEnd > rowStart, 'ToolCallRow and ReasoningStreamRow must both exist')
const rowSrc = rowsSrc.slice(rowStart, rowEnd)

check('the row renders the resolved badge, not the inline category word', () => {
  assert.ok(
    rowSrc.includes('<span className="ft-tool-row-cat" title={badge}>'),
    'the badge must render the resolved label (title = same text)',
  )
  assert.ok(
    rowSrc.includes('{badge}'),
    'the badge text slot must be the resolved label',
  )
  assert.equal(
    rowSrc.includes('title={pick(locale, CATEGORY_LABEL[cat])}'),
    false,
    'the stale generic label must be gone',
  )
})

check('the badge is resolved from the plugin registry + tool name', () => {
  assert.ok(rowSrc.includes('traceRowPluginSlug({'), 'the slug must come from the shared rule')
  assert.ok(rowSrc.includes('pluginName: pluginBadgeName('), 'the plugin name must be resolved')
  assert.ok(rowSrc.includes('toolName: message.toolName'), 'the row feeds its real tool name in')
})

check('everything else about the trace row is untouched', () => {
  assert.ok(rowSrc.includes('data-category={cat}'), 'data-category is still shipped (selfchecks pin it)')
  assert.ok(
    rowSrc.includes("data-state={running ? 'running' : ok ? 'ok' : 'fail'}"),
    'status state is unchanged',
  )
  assert.ok(
    rowSrc.includes('<span aria-hidden="true">{CATEGORY_ICON[cat]}</span>'),
    'the category glyph still leads the badge',
  )
  assert.ok(rowSrc.includes('aria-expanded={open}'), 'the disclosure is unchanged')
  assert.ok(
    rowSrc.includes('<span className="ft-tool-row-chevron">{open ? \'▾\' : \'▸\'}</span>'),
    'the chevron still renders',
  )
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
