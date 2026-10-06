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
 *      counts sum to the theme total; every category has exactly 2 tiers; every
 *      tier holds 6–12 themes; tier ids are unique across the whole table
 *   4. the 11 deleted twin slugs (Lane D7) are absent from every taxonomy list
 *   5. every per-theme category annotation in `references/themes.md` names the
 *      category the table assigns to that slug (`FATIAO_THEMES_MD_PATH` overrides
 *      the path, so the negative control can point at a corrupted copy)
 *   plus: categoryForTheme/themesInCategory round-trip, a luminance sanity
 *   check that the dark/light split agrees with each theme's real `--bg`, and
 *   in-run negative controls for the tier partition and the 6–12 balance.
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
check('category count is exactly 8', categories.THEME_CATEGORIES.length === 8)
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
    if (c.tiers.length !== 2) {
      problems.push(`category '${c.id}' has ${c.tiers.length} tiers (need exactly 2)`)
    }
    for (const t of c.tiers) {
      tierIds.push(t.id)
      if (!Array.isArray(t.themes) || t.themes.length === 0) problems.push(`tier '${t.id}' is empty`)
      else if (t.themes.length < 6 || t.themes.length > 12) {
        problems.push(`tier '${t.id}' has ${t.themes.length} themes (need 6..12)`)
      }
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
  'every category declares exactly 2 tiers',
  categories.THEME_CATEGORIES.every((c) => c.tiers.length === 2),
)
check(
  'every tier holds 6..12 themes',
  categories.THEME_CATEGORIES.every((c) => c.tiers.every((t) => t.themes.length >= 6 && t.themes.length <= 12)),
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

// Negative control: move a theme between tiers of one category (membership union
// unchanged) so the 6–12 balance gate is the only thing that can trip.
{
  const victimCat = categories.THEME_CATEGORIES.find((c) => c.tiers.some((t) => t.themes.length === 6))
  const donorIdx = victimCat.tiers.findIndex((t) => t.themes.length === 6)
  const sinkIdx = donorIdx === 0 ? 1 : 0
  const moved = victimCat.tiers[donorIdx].themes[0]
  const mutated = categories.THEME_CATEGORIES.map((c) =>
    c.id !== victimCat.id
      ? c
      : {
          id: c.id,
          themes: c.themes,
          tiers: c.tiers.map((t, i) =>
            i === donorIdx
              ? { ...t, themes: t.themes.filter((s) => s !== moved) }
              : i === sinkIdx
                ? { ...t, themes: [...t.themes, moved] }
                : t,
          ),
        },
  )
  const broken = partitionProblems(mutated)
  check(
    'negative control: unbalancing one tier (6 -> 5 themes) turns the 6..12 gate red',
    broken.some((p) => p.includes('need 6..12')),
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

// ---- 5. themes.md per-theme category annotations agree with the table -----
const THEMES_MD_PATH =
  process.env.FATIAO_THEMES_MD_PATH ||
  join(here, '../../../../resources/skills/fatiao-slides/references/themes.md')
const labelById = new Map(categories.THEME_CATEGORIES.map((c) => [c.id, c.label]))
const md = readFileSync(THEMES_MD_PATH, 'utf8')
const annotated = []
for (const line of md.split(/\r?\n/)) {
  if (!line.startsWith('|')) continue
  const cells = line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
  if (cells.length < 3) continue
  const slug = /^`([a-z0-9-]+)`$/.exec(cells[0])
  const ann = /^(.+?) · /.exec(cells[2])
  if (!slug || !ann) continue
  annotated.push({ slug: slug[1], label: ann[1] })
}
console.log(`themes.md: ${THEMES_MD_PATH}`)
check(`themes.md annotated rows parsed (${annotated.length})`, annotated.length > 0)
check(`themes.md annotated rows == 42 (${annotated.length})`, annotated.length === 42)
const mismatched = annotated.filter((a) => labelById.get(categories.categoryForTheme(a.slug)) !== a.label)
check(
  `themes.md category annotations match the table (${
    mismatched.length === 0
      ? `all ${annotated.length} agree`
      : mismatched.map((m) => `${m.slug}="${m.label}"`).join(', ')
  })`,
  mismatched.length === 0,
)

console.log('')
if (failed === 0) {
  console.log('categories.selfcheck: PASS (0 failures)')
  process.exit(0)
}
console.log(`categories.selfcheck: FAIL (${failed} failures)`)
process.exit(1)
