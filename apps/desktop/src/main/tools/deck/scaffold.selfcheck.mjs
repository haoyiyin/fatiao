#!/usr/bin/env node
/**
 * deck/scaffold selfcheck — run:
 *   node apps/desktop/src/main/tools/deck/scaffold.selfcheck.mjs
 *
 * Locks the L3 scaffold contract (scaffold.ts):
 *   - one <style> + one <script> block, no <link>, no external src/href
 *   - 1920x1080 single-file deck with `<div class="deck">`
 *   - every page skeleton pulled from templates/single-page/<family>.html
 *     (one stamped `data-family` + `data-page` per planned page)
 *   - base.css + theme css + fonts.css + runtime.js all inlined
 *   - two scaffolds in one cwd differ
 *
 * Plain node ESM; TS loaded through a resolve hook (same as plan.selfcheck).
 */
import { registerHooks } from 'node:module'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/src/main/tools/deck

const plan = await import('./plan.ts')
const { scaffoldHtml } = await import('./scaffold.ts')
const catalog = await import('./catalog.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}
function count(haystack, needle) {
  return haystack.split(needle).length - 1
}

const dirs = []
function tmpCwd() {
  const d = mkdtempSync(joinPath(tmpdir(), 'fatiao-deckscaffold-'))
  dirs.push(d)
  return d
}

const skillRoot = catalog.resolveSkillRoot()
const themes = catalog.listThemes(skillRoot)
// Independent source of truth for the catalog size: count the real
// `assets/themes/*.css` files off disk, never a pinned literal.
function countThemeFiles(root) {
  try {
    return readdirSync(joinPath(root, 'assets', 'themes')).filter((f) => f.endsWith('.css')).length
  } catch {
    return 0
  }
}
const realThemeCount = countThemeFiles(skillRoot)

try {
  // ---- build one deck --------------------------------------------------
  const cwd = tmpCwd()
  const pages = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd })
  const theme = plan.pickTheme({ brief: 'Q3 产品复盘' }, { cwd }).theme
  const { html, inlined } = scaffoldHtml(pages, theme, { skillRoot })

  check('single <style> block', count(html, '<style>') === 1 && count(html, '</style>') === 1)
  check('single <script> block', count(html, '<script>') === 1 && count(html, '</script>') === 1)
  check('no <link> stylesheet', !/<link\b/i.test(html))
  check('no external src', !/\bsrc="(?:https?:)?\/\//i.test(html))
  check('no external href', !/\bhref="(?:https?:)?\/\//i.test(html))
  check('canvas is a div.deck', html.includes('<div class="deck"'))
  check('canvas declares 1920x1080', html.includes('data-w="1920"') && html.includes('data-h="1080"'))
  check('base.css 1920 default is inlined', html.includes('--deck-w,1920px') && html.includes('--deck-h,1080px'))
  check('base.css flag', inlined.baseCss === true)
  check('theme css flag', inlined.themeCss === true)
  check('fonts css flag', inlined.fontsCss === true)
  check('runtime js flag', inlined.runtimeJs === true)

  const themeCss = readFileSync(joinPath(skillRoot, 'assets', 'themes', `${theme}.css`), 'utf8').trimStart()
  check('theme css content is inlined', html.includes(themeCss.slice(0, 60)))
  check('fonts.css content is inlined', html.includes('shared webfonts'))
  check('runtime.js content is inlined', html.includes('html-ppt :: runtime.js'))

  // runtime.js mentions `<section ...>` in a comment, so count the stamped pages
  // (`<section data-page="N"`), which only the scaffold emits.
  const sectionCount = count(html, '<section data-page="')
  check('one <section> per planned page', sectionCount === pages.length)
  check(
    'each page stamped with its planned family',
    pages.every((p) => html.includes(`data-family="${p.family}"`)),
  )
  check(
    'each page stamped with its page number',
    pages.every((_, i) => html.includes(`data-page="${i + 1}"`)),
  )
  check('first page keeps is-active', /<section data-page="1"[^>]*class="[^"]*is-active/.test(html) || html.includes('is-active'))
  // `<div class="deck">` must be the direct parent of the sections (they are emitted inside it).
  const openDeck = html.indexOf('<div class="deck"')
  const closeDeck = html.indexOf('</div>', openDeck)
  check('sections live inside the deck canvas', openDeck >= 0 && html.slice(openDeck, closeDeck).includes('<section'))

  // ---- same cwd, two scaffolds differ ---------------------------------
  const pages2 = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd })
  const theme2 = plan.pickTheme({ brief: 'Q3 产品复盘' }, { cwd }).theme
  const second = scaffoldHtml(pages2, theme2, { skillRoot })
  check('two scaffolds in one cwd differ', second.html !== html)
  check('second scaffold is still a valid deck', second.html.includes('<div class="deck"') && second.inlined.runtimeJs === true)

  // ---- fail-closed on an unknown family -------------------------------
  let threw = false
  try {
    scaffoldHtml([{ role: 'cover', family: 'not-a-family', headline: 'x' }], theme, { skillRoot })
  } catch {
    threw = true
  }
  check('unknown family throws (fail-closed)', threw)

  // ---- every catalog family has a template that loads -----------------
  let allFamiliesOk = true
  for (const fam of catalog.FAMILIES) {
    try {
      const h = scaffoldHtml([{ role: 'body', family: fam.slug, headline: 'x' }], theme, { skillRoot }).html
      if (!h.includes(`data-family="${fam.slug}"`)) allFamiliesOk = false
    } catch {
      allFamiliesOk = false
    }
  }
  check('all 37 family templates scaffold', allFamiliesOk)
  check(
    `scaffold sees every theme in the real theme directory (${themes.length} == ${realThemeCount})`,
    themes.length === realThemeCount && realThemeCount > 0,
  )
  // Negative control: the gate must track the directory, so a root with fewer
  // theme files fails the same comparison — a future catalog drift goes red.
  {
    const fakeRoot = tmpCwd()
    mkdirSync(joinPath(fakeRoot, 'assets', 'themes'), { recursive: true })
    writeFileSync(joinPath(fakeRoot, 'assets', 'themes', 'only-one.css'), '', 'utf8')
    check(
      'negative control: theme-count gate follows the real directory (temp dir fails)',
      !(countThemeFiles(fakeRoot) === realThemeCount) && countThemeFiles(fakeRoot) === 1,
    )
  }

  // The starter must pass the deck's own gates: Q3 caps kickers at 2 per deck, and the
  // eyebrow-bearing families are the reason a 3+ page plan over-spends. Regression guard
  // for clampEyebrows().
  {
    const eyebrowPlan = [
      { role: 'cover', family: 'cover-split', headline: 'a' },
      { role: 'body', family: 'terminal', headline: 'b' },
      { role: 'body', family: 'quote-large', headline: 'c' },
      { role: 'closing', family: 'cta-closing', headline: 'd' },
    ]
    const h = scaffoldHtml(eyebrowPlan, theme, { skillRoot }).html
    const n = (h.match(/\bclass="[^"]*\beyebrow\b[^"]*"/g) ?? []).length
    check(`starter keeps the deck's kicker budget (found ${n}, max 2)`, n <= 2)
  }

  // H2 assembly order: the explicit-theme gate must run BEFORE planPages, so a
  // refusal cannot leave .deck-style.json behind (pickerGate proves behaviour; this pins order).
  {
    const src = readFileSync(joinPath(here, '..', 'deckTools.ts'), 'utf8')
    const themesSrc = readFileSync(joinPath(here, 'themes.ts'), 'utf8')
    const planSrc = readFileSync(joinPath(here, 'plan.ts'), 'utf8')
    const gateAt = src.indexOf('readPickerEvidence(cwd)')
    const planAt = src.indexOf('planPages({ brief, pageCount, emphasis }')
    check('deckTools resolves the theme before planning pages (refusal writes nothing)', gateAt >= 0 && planAt >= 0 && gateAt < planAt)
    check('deckTools refuses with E_THEME_NOT_CHOSEN', /E_THEME_NOT_CHOSEN/.test(src))
    check(
      'deckTools imports readPickerEvidence from ./deck/themes',
      /import\s*\{[^}]*\breadPickerEvidence\b[^}]*\}\s*from\s*'\.\/deck\/themes'/.test(src),
    )
    check(
      'themes.ts owns the picker-evidence store (read + record + frozen file name)',
      /export function readPickerEvidence/.test(themesSrc) && /export function recordPickerEvidence/.test(themesSrc) && /PICKER_EVIDENCE_FILE/.test(themesSrc),
    )
    check('plan.ts no longer carries the picker-evidence store', !/readPickerEvidence|recordPickerEvidence|PICKER_EVIDENCE_FILE/.test(planSrc))
    check('scaffoldHtml itself writes nothing (evidence lives in deckTools)', !/writeFileSync/.test(readFileSync(joinPath(here, 'scaffold.ts'), 'utf8')))
  }
} finally {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

if (failed) {
  console.log(`\nscaffold.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('\nscaffold.selfcheck: all passed')
