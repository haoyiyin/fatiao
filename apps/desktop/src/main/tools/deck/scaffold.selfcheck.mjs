#!/usr/bin/env node
/**
 * deck/scaffold selfcheck — run:
 *   node apps/desktop/src/main/tools/deck/scaffold.selfcheck.mjs
 *
 * Locks the Wave-B scaffold contract (scaffold.ts):
 *   - one <style> + one <script> block, no <link>, no external src/href
 *   - 1920x1080 single-file shell with `<div class="deck">`
 *   - NO page sections: the shell carries a per-page plan comment (role/kind/hint)
 *   - base.css + theme css + fonts.css + runtime.js all inlined
 *   - same input -> identical shell (deterministic; variety now comes from the agent)
 *   - loadBlockSection lands a catalog block with its slug + page number; unknown /
 *     invalid slugs throw (fail-closed)
 *   - every catalog block template loads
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
const { scaffoldHtml, loadBlockSection, restampSection } = await import('./scaffold.ts')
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
function countThemeFiles(root) {
  try {
    return readdirSync(joinPath(root, 'assets', 'themes')).filter((f) => f.endsWith('.css')).length
  } catch {
    return 0
  }
}
const realThemeCount = countThemeFiles(skillRoot)

try {
  // ---- build one shell ------------------------------------------------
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

  // ---- the shell carries a plan, not pages ----------------------------
  check('skeleton ships NO page sections', count(html, '<section data-page="') === 0)
  check('plan comment names the pages', html.includes('page plan') && pages.every((p) => html.includes(p.role)))
  check('plan comment names the hints', pages.every((p) => html.includes('hint=')))
  const openDeck = html.indexOf('<div class="deck"')
  const closeDeck = html.indexOf('</div>', openDeck)
  check('the deck canvas is empty (sections land later via deck.addPage)', openDeck >= 0 && html.slice(openDeck, closeDeck).indexOf('<section') < 0)

  // ---- deterministic shell --------------------------------------------
  const second = scaffoldHtml(pages, theme, { skillRoot })
  check('same plan + theme -> identical shell', second.html === html)

  // ---- loadBlockSection: the addPage primitive ------------------------
  const sec1 = loadBlockSection(skillRoot, 'cover-split', { page: 1, active: true })
  check('loadBlockSection stamps data-family', sec1.includes('data-family="cover-split"'))
  check('loadBlockSection stamps data-page', sec1.includes('data-page="1"'))
  check('loadBlockSection page 1 keeps is-active', /\bclass="[^"]*\bis-active\b/.test(sec1))
  check('loadBlockSection returns only the <section>', sec1.trim().startsWith('<section') && sec1.trim().endsWith('</section>'))
  check('loadBlockSection drops the template <style>/<link>', !/<style\b|<link\b/i.test(sec1))
  const sec3 = loadBlockSection(skillRoot, 'hero-number', { page: 3, active: false })
  check('loadBlockSection page >1 strips is-active', !/\bis-active\b/.test(sec3))
  check('loadBlockSection page 3 stamps data-page="3"', sec3.includes('data-page="3"'))
  let threwInvalid = false
  try {
    loadBlockSection(skillRoot, 'Not A Slug', { page: 1 })
  } catch {
    threwInvalid = true
  }
  check('loadBlockSection throws on an invalid slug (fail-closed)', threwInvalid)
  let threwUnknown = false
  try {
    loadBlockSection(skillRoot, 'definitely-not-a-block', { page: 1 })
  } catch {
    threwUnknown = true
  }
  check('loadBlockSection throws on a missing template (fail-closed)', threwUnknown)

  // ---- restampSection: renumber without changing the body -------------
  const restamped = restampSection(sec1, 4, 'cover-split', false)
  check('restampSection renumbers the page', restamped.includes('data-page="4"') && !restamped.includes('data-page="1"'))
  check('restampSection toggles is-active off', !/\bis-active\b/.test(restamped))
  check('restampSection leaves the inner HTML intact', restamped.replace(/<section[^>]*>/, '').trim() === sec1.replace(/<section[^>]*>/, '').trim())

  // ---- every catalog block loads --------------------------------------
  const blocks = catalog.readBlocksIndex(skillRoot)
  let allBlocksOk = !!blocks
  for (const b of blocks ?? []) {
    try {
      const h = loadBlockSection(skillRoot, b.slug, { page: 2 })
      if (!h.includes(`data-family="${b.slug}"`)) allBlocksOk = false
    } catch {
      allBlocksOk = false
    }
  }
  check(`all ${blocks ? blocks.length : 0} catalog blocks load`, allBlocksOk)
  check(`scaffold sees every theme in the real theme directory (${themes.length} == ${realThemeCount})`, themes.length === realThemeCount && realThemeCount > 0)

  // H2 assembly order: the explicit-theme gate must run BEFORE planPages, so a
  // refusal cannot leave memory behind (pickerGate proves behaviour; this pins order).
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
