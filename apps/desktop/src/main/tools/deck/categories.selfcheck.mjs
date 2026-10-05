#!/usr/bin/env node
/**
 * deck/categories selfcheck — run:
 *   cd apps/desktop && node src/main/tools/deck/categories.selfcheck.mjs
 *
 * Locks the Lane L1 contract in categories.ts against the REAL skill assets
 * (`resources/skills/fatiao-slides/assets/themes/*.css`, 128 files):
 *   1. THEME_CATEGORIES covers all 128 slugs — no duplicate, no unknown slug
 *   2. every category is non-empty
 *   3. every theme belongs to exactly ONE tier; every tier is non-empty; the tier
 *      counts sum to the theme total; every category has 3–5 tiers; tier ids are
 *      unique across the whole table (Lane D7)
 *   4. the 11 deleted twin slugs (Lane D7) are absent from every taxonomy list
 *   plus: categoryForTheme/themesInCategory round-trip, a luminance sanity
 *   check that the dark/light split agrees with each theme's real `--bg`, and an
 *   in-run negative control for the tier partition.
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
  'categoryForTheme round-trips for all themes',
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

// ---- 3. tiers: exhaustive partition, 3-5 per category, unique ids --------
// Deleted twins from Lane D7 — the newly-promoted D2 side of each identical
// (palette + display face) pair, whose deck now points at the kept theme.
const DELETED_TWINS = [
  'agency-pitch',
  'exhibition-programme',
  'classroom-planner',
  'venture-update',
  'studio-credential',
  'research-synthesis',
  'product-pitch',
  'product-retro',
  'pixel-review',
  'zine-profile',
  'studio-brief',
]

/**
 * Pure partition check over a `{tiers}` taxonomy — also used for the negative
 * control below. Returns one message per violation ('' = clean).
 */
function partitionProblems(cats) {
  const problems = []
  const allTierThemes = []
  const tierIds = []
  for (const c of cats) {
    if (c.tiers.length < 3 || c.tiers.length > 5) {
      problems.push(`category '${c.id}' has ${c.tiers.length} tiers (need 3..5)`)
    }
    for (const t of c.tiers) {
      tierIds.push(t.id)
      if (!Array.isArray(t.themes) || t.themes.length === 0) problems.push(`tier '${t.id}' is empty`)
      if (!t.label || !t.labelEn || !t.note) problems.push(`tier '${t.id}' is missing label/labelEn/note`)
      allTierThemes.push(...t.themes)
    }
  }
  const uniq = new Set(allTierThemes)
  if (allTierThemes.length !== uniq.size) problems.push('a theme appears in more than one tier')
  if (new Set(tierIds).size !== tierIds.length) problems.push('tier id duplicated across categories')
  const union = [...uniq].sort().join('|')
  const expected = cats.flatMap((c) => c.themes).sort().join('|')
  if (union !== expected) problems.push('tier themes do not cover the category theme list exactly')
  return problems
}

const partition = partitionProblems(categories.THEME_CATEGORIES)
check(`tier partition is clean (${partition.join('; ') || 'no problems'})`, partition.length === 0)
check(
  'every category declares 3..5 tiers',
  categories.THEME_CATEGORIES.every((c) => c.tiers.length >= 3 && c.tiers.length <= 5),
)
check(
  'every theme belongs to exactly one tier',
  (() => {
    const flat = categories.THEME_CATEGORIES.flatMap((c) => c.tiers.flatMap((t) => t.themes))
    return flat.length === listed.length && new Set(flat).size === listed.length
  })(),
)
check(
  'every tier is non-empty',
  categories.THEME_CATEGORIES.every((c) => c.tiers.every((t) => t.themes.length > 0)),
)
check(
  'tier counts sum to the theme total',
  categories.THEME_CATEGORIES.reduce((n, c) => n + c.tiers.reduce((m, t) => m + t.themes.length, 0), 0) === diskSlugs.length,
)
check(
  'tier ids are unique across all categories',
  (() => {
    const ids = categories.THEME_CATEGORIES.flatMap((c) => c.tiers.map((t) => t.id))
    return new Set(ids).size === ids.length
  })(),
)
check(
  'tierForTheme round-trips to a tier that contains the theme',
  diskSlugs.every((s) => {
    const t = categories.tierForTheme(s)
    return t !== null && t.themes.includes(s) && categories.themesInTier(t.id).includes(s)
  }),
)
check('tierForTheme(unknown) === null', categories.tierForTheme('not-a-theme') === null)
check('themesInTier(unknown) === []', categories.themesInTier('nope').length === 0)
check(
  'themesInTier matches the tier table',
  categories.THEME_CATEGORIES.every((c) =>
    c.tiers.every((t) => categories.themesInTier(t.id).join('|') === t.themes.join('|')),
  ),
)

// ---- 4. the deleted twins are gone from every taxonomy list -------------- 
check(
  `deleted twin slugs are absent from the taxonomy (${DELETED_TWINS.length})`,
  DELETED_TWINS.every((s) => !listedSet.has(s)),
)
check(
  'deleted twin slugs have no theme file on disk',
  DELETED_TWINS.every((s) => !diskSet.has(s)),
)
check(
  'every remaining slug is a real id (no deleted twin referenced)',
  listed.every((s) => !DELETED_TWINS.includes(s)),
)

// Negative control: drop one theme from the tier data (only) -> the partition must break.
{
  const victim = categories.THEME_CATEGORIES[0].tiers[0].themes[0]
  const mutated = categories.THEME_CATEGORIES.map((c) => ({
    id: c.id,
    themes: c.themes,
    tiers: c.tiers.map((t) => ({ ...t, themes: t.themes.filter((s) => s !== victim) })),
  }))
  const broken = partitionProblems(mutated)
  check(
    'negative control: removing a theme from the tier data turns the partition check red',
    broken.some((p) => p.includes('do not cover')),
  )
}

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
