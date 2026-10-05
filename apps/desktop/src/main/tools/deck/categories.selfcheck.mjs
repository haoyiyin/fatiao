#!/usr/bin/env node
/**
 * deck/categories selfcheck — run:
 *   cd apps/desktop && node src/main/tools/deck/categories.selfcheck.mjs
 *
 * Locks the Lane L1 contract in categories.ts against the REAL skill assets
 * (`resources/skills/fatiao-slides/assets/themes/*.css`, 52 files):
 *   1. THEME_CATEGORIES covers all 52 slugs — no duplicate, no unknown slug
 *   2. every category is non-empty
 *   plus: categoryForTheme/themesInCategory round-trip, and a luminance sanity
 *   check that the dark/light split agrees with each theme's real `--bg`.
 *
 * Plain node ESM; TS is loaded through a resolve hook that appends `.ts`
 * (same trick as plan.selfcheck.mjs). No Electron, no network.
 */
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

const here = dirname(fileURLToPath(import.meta.url))
const THEMES_DIR = join(here, '../../../../resources/skills/fatiao-slides/assets/themes')

const categories = await import('./categories.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ---- real on-disk theme slugs -------------------------------------------
const diskSlugs = readdirSync(THEMES_DIR)
  .filter((f) => f.endsWith('.css'))
  .map((f) => f.slice(0, -4))
  .sort()
const diskSet = new Set(diskSlugs)
console.log(`themes on disk: ${diskSlugs.length} (${THEMES_DIR})`)
// The catalogue grows as themes are added; what must hold is coverage below
// (no unknown, no missing, no duplicate), not a frozen number.
check('on-disk theme count >= 50', diskSlugs.length >= 50)

// ---- 1. coverage: every disk slug placed exactly once -------------------
const listed = categories.THEME_CATEGORIES.flatMap((c) => c.themes)
const listedSet = new Set(listed)
check('membership count == on-disk count', listed.length === diskSlugs.length)
check(
  'no duplicate slug across categories',
  listed.length === listedSet.size,
)
const unknown = listed.filter((s) => !diskSet.has(s))
check(`no unknown slug (found: ${unknown.join(',') || 'none'})`, unknown.length === 0)
const missing = diskSlugs.filter((s) => !listedSet.has(s))
check(`no missing slug (missing: ${missing.join(',') || 'none'})`, missing.length === 0)
check(
  'themes sorted inside each category',
  categories.THEME_CATEGORIES.every((c) => {
    const s = [...c.themes].sort()
    return s.join('|') === c.themes.join('|')
  }),
)

// ---- 2. every category non-empty ----------------------------------------
check('category count is 8..9', categories.THEME_CATEGORIES.length >= 8 && categories.THEME_CATEGORIES.length <= 9)
check(
  'every category non-empty',
  categories.THEME_CATEGORIES.every((c) => Array.isArray(c.themes) && c.themes.length > 0),
)
check(
  'category ids unique',
  new Set(categories.THEME_CATEGORIES.map((c) => c.id)).size === categories.THEME_CATEGORIES.length,
)
check(
  'every category has label/labelEn/note',
  categories.THEME_CATEGORIES.every(
    (c) => c.label.length > 0 && c.labelEn.length > 0 && c.note.length > 0,
  ),
)

// ---- categoryForTheme / themesInCategory round-trip ---------------------
check(
  'categoryForTheme round-trips for all 52',
  diskSlugs.every((s) => {
    const id = categories.categoryForTheme(s)
    return typeof id === 'string' && categories.themesInCategory(id).includes(s)
  }),
)
check('categoryForTheme(unknown) === null', categories.categoryForTheme('not-a-theme') === null)
check('themesInCategory(unknown) === []', categories.themesInCategory('nope').length === 0)
check(
  'themesInCategory matches THEME_CATEGORIES',
  categories.THEME_CATEGORIES.every((c) => categories.themesInCategory(c.id).join('|') === c.themes.join('|')),
)

// ---- luminance sanity: dark categories really are dark ------------------
function relLuminance(hex) {
  const n = parseInt(hex.slice(1), 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}
const bgByTheme = new Map()
for (const f of readdirSync(THEMES_DIR).filter((f) => f.endsWith('.css'))) {
  const raw = readFileSync(join(THEMES_DIR, f), 'utf8')
  const m = raw.match(/--bg:\s*(#[0-9a-fA-F]{6})/)
  if (m) bgByTheme.set(f.slice(0, -4), m[1])
}
check('every theme exposes a 6-digit --bg', bgByTheme.size === diskSlugs.length)
check(
  'dark-tech themes all have dark --bg',
  categories.themesInCategory('dark-tech').every((t) => relLuminance(bgByTheme.get(t)) < 0.2),
)
check(
  'minimal-light themes are not dark',
  categories.themesInCategory('minimal-light').every((t) => relLuminance(bgByTheme.get(t)) > 0.5),
)

console.log('')
if (failed === 0) {
  console.log('categories.selfcheck: PASS (0 failures)')
  process.exit(0)
}
console.log(`categories.selfcheck: FAIL (${failed} failures)`)
process.exit(1)
