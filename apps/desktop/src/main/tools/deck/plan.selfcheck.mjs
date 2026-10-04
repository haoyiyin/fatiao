#!/usr/bin/env node
/**
 * deck/plan selfcheck — run:
 *   node apps/desktop/src/main/tools/deck/plan.selfcheck.mjs
 *
 * Locks the L3 diversity-v2 contract (plan.ts + catalog.ts):
 *   - catalog: every theme in the real theme directory / 37 families, every
 *     family has a `when`
 *   - planPages: >= 6 distinct families, no repeats, no adjacent repeat,
 *     adjacent density differs, cover first / closing last
 *   - same cwd twice differs; different audiences differ
 *   - pickTheme: content-driven + user-level memory (`dataRoot`), returns
 *     `{theme, reason, category, source}`, same-audience walk differs across
 *     sessions, audiences differ, every catalog theme reachable over a cycle
 *   - old `.deck-style.json` format (`{"recent":[...]}`) is still read
 *
 * Plain node ESM; TS is loaded through a resolve hook that appends `.ts`
 * (same trick as tools/registry.selfcheck.mjs). No Electron, no network.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'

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

const plan = await import('./plan.ts')
const catalog = await import('./catalog.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const dirs = []
function tmpCwd() {
  const d = mkdtempSync(joinPath(tmpdir(), 'fatiao-deckplan-'))
  dirs.push(d)
  return d
}

const DENSITY = new Map(catalog.FAMILIES.map((f) => [f.slug, f.density]))
const SLUGS = new Set(catalog.FAMILIES.map((f) => f.slug))

// Independent source of truth for the catalog size: count the real
// `assets/themes/*.css` files off disk, never a pinned literal.
const skillRoot = catalog.resolveSkillRoot()
function countThemeFiles(root) {
  try {
    return readdirSync(joinPath(root, 'assets', 'themes')).filter((f) => f.endsWith('.css')).length
  } catch {
    return 0
  }
}
const realThemeCount = countThemeFiles(skillRoot)
function themeCountGate(root, reported) {
  return reported === countThemeFiles(root)
}

function adjacentDensityDiffer(entries) {
  for (let i = 1; i < entries.length; i++) {
    if (DENSITY.get(entries[i - 1].family) === DENSITY.get(entries[i].family)) return false
  }
  return true
}
function hasAdjacentRepeat(entries) {
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].family === entries[i - 1].family) return true
  }
  return false
}

try {
  // ---- catalog ---------------------------------------------------------
  // Theme counts are DERIVED from the real theme directory (the catalog grew
  // 52 -> 86 once and the old hand-pinned numbers rotted).
  const cat = plan.deckCatalog()
  check(
    `catalog themes match the theme directory (${cat.themes.length} == ${realThemeCount})`,
    themeCountGate(skillRoot, cat.themes.length),
  )
  check(`listThemes() reads exactly the real theme files (${catalog.listThemes(skillRoot).length})`, catalog.listThemes(skillRoot).length === realThemeCount)
  // Negative control: the gate must track the directory, so a root with fewer
  // theme files fails the same comparison — a future catalog drift goes red.
  {
    const fakeRoot = tmpCwd()
    mkdirSync(joinPath(fakeRoot, 'assets', 'themes'), { recursive: true })
    writeFileSync(joinPath(fakeRoot, 'assets', 'themes', 'only-one.css'), '', 'utf8')
    check(
      'negative control: theme-count gate follows the real directory (temp dir fails)',
      !themeCountGate(fakeRoot, cat.themes.length) && countThemeFiles(fakeRoot) === 1,
    )
  }
  check('catalog families = 37', cat.families.length === 37)
  check('every family has a `when`', cat.families.every((f) => typeof f.when === 'string' && f.when.length > 4))
  check('family slugs unique', new Set(cat.families.map((f) => f.slug)).size === 37)
  check('catalog themes are the theme files', cat.themes.includes('tokyo-night') && cat.themes.includes('poster-acid'))

  // ---- planPages basic shape ------------------------------------------
  const cwd1 = tmpCwd()
  const planA = plan.planPages({ brief: 'Q3 产品复盘', audience: 'tech-share' }, { cwd: cwd1 })
  check('default starter has 8 pages', planA.length === 8)
  check('page 1 role is cover', planA[0].role === 'cover')
  check('last page role is closing', planA[planA.length - 1].role === 'closing')
  check('middle pages role is body', planA.slice(1, -1).every((p) => p.role === 'body'))
  check('all families are catalog slugs', planA.every((p) => SLUGS.has(p.family)))
  check('every page has a headline', planA.every((p) => typeof p.headline === 'string' && p.headline.length > 0))
  const distinctA = new Set(planA.map((p) => p.family)).size
  check('starter has >= 6 distinct families', distinctA >= 6)
  check('no family repeats in one plan', distinctA === planA.length)
  check('no adjacent repeat', !hasAdjacentRepeat(planA))
  check('adjacent density differs', adjacentDensityDiffer(planA))

  // ---- same cwd, two calls differ -------------------------------------
  const planA2 = plan.planPages({ brief: 'Q3 产品复盘', audience: 'tech-share' }, { cwd: cwd1 })
  check(
    'two plans in one cwd differ',
    planA.map((p) => p.family).join('|') !== planA2.map((p) => p.family).join('|'),
  )
  check('second plan still satisfies the floor', new Set(planA2.map((p) => p.family)).size >= 6 && !hasAdjacentRepeat(planA2))

  // ---- different audiences differ -------------------------------------
  const planExec = plan.planPages({ brief: 'Q3 产品复盘', audience: 'exec' }, { cwd: tmpCwd() })
  const planCyber = plan.planPages({ brief: 'Q3 产品复盘', audience: 'cyber' }, { cwd: tmpCwd() })
  check('exec vs tech-share sequences differ', planExec.map((p) => p.family).join('|') !== planA.map((p) => p.family).join('|'))
  check('exec vs cyber sequences differ', planExec.map((p) => p.family).join('|') !== planCyber.map((p) => p.family).join('|'))

  // ---- content-driven page count + semantics --------------------------
  const planContent = plan.planPages(
    {
      brief: '上线复盘',
      audience: 'pitch',
      content: [
        { title: '留存 42%', points: ['7 日留存'] },
        { title: '步骤', points: ['注册', '激活'] },
        { title: '方案对比', points: ['A vs B'] },
      ],
    },
    { cwd: tmpCwd() },
  )
  check('content blocks -> cover + blocks + closing', planContent.length === 6)
  check('content plan has >= 6 distinct families', new Set(planContent.map((p) => p.family)).size >= 6)

  // ---- pickTheme (content-driven, user-level memory) ------------------
  const themeRootA = tmpCwd()
  const pick1 = plan.pickTheme({ brief: 'x', audience: 'exec' }, { cwd: tmpCwd(), dataRoot: themeRootA })
  const pick2 = plan.pickTheme({ brief: 'x', audience: 'exec' }, { cwd: tmpCwd(), dataRoot: themeRootA })
  check('returned theme is a real theme', cat.themes.includes(pick1.theme))
  check('pickTheme returns a real category', typeof pick1.category === 'string' && pick1.category.length > 0)
  check(
    'pickTheme source is one of the frozen values',
    ['content', 'memory-rotation', 'audience'].includes(pick1.source),
  )
  check('same audience advances the theme (shared dataRoot)', pick1.theme !== pick2.theme)
  check(`reason names the ${cat.themes.length}-theme catalog`, pick1.reason.includes(`from ${cat.themes.length} themes`))
  check('reason never claims a "weighted rank"', !/weighted rank/.test(pick1.reason))

  const themeTech = plan.pickTheme({ brief: 'x', audience: 'tech-share' }, { cwd: tmpCwd(), dataRoot: tmpCwd() })
  const themeExec = plan.pickTheme({ brief: 'x', audience: 'exec' }, { cwd: tmpCwd(), dataRoot: tmpCwd() })
  check('different audiences pick different themes', themeTech.theme !== themeExec.theme)

  // ---- every catalog theme reachable over a cycle (one shared dataRoot) -----
  const reachRoot = tmpCwd()
  const reachable = new Set()
  for (let i = 0; i < cat.themes.length; i++) {
    reachable.add(plan.pickTheme({ brief: 'walk', audience: 'academic' }, { cwd: tmpCwd(), dataRoot: reachRoot }).theme)
  }
  check(`all ${cat.themes.length} themes reachable over a cycle`, reachable.size === cat.themes.length)

  // ---- rememberTheme: an explicit (caller-supplied) theme enters rotation ----
  // The bug: a caller-pinned slug was reported as "chosen by the user" and never
  // recorded, so the next auto-pick re-offered it. rememberTheme records it into
  // the same user-level memory pickTheme reads.
  {
    const brief = 'Q3 产品复盘'
    const audience = 'exec'
    const freshPick = plan.pickTheme({ brief, audience }, { cwd: tmpCwd(), dataRoot: tmpCwd() }).theme
    const rememberedRoot = tmpCwd()
    plan.rememberTheme(tmpCwd(), rememberedRoot, freshPick)
    const afterRemember = plan.pickTheme({ brief, audience }, { cwd: tmpCwd(), dataRoot: rememberedRoot }).theme
    check('rememberTheme moves a pinned theme into rotation (next pick differs)', afterRemember !== freshPick)

    const noopRoot = tmpCwd()
    plan.rememberTheme(tmpCwd(), noopRoot, 'definitely-not-a-theme')
    const afterNoop = plan.pickTheme({ brief, audience }, { cwd: tmpCwd(), dataRoot: noopRoot }).theme
    const cleanRoot = tmpCwd()
    const clean = plan.pickTheme({ brief, audience }, { cwd: tmpCwd(), dataRoot: cleanRoot }).theme
    check('rememberTheme ignores unknown slugs (no memory poisoning)', afterNoop === clean)
    // An empty slug must be a no-op even without a dataRoot (legacy per-cwd path).
    let rememberEmptyThrew = false
    try {
      plan.rememberTheme(tmpCwd(), undefined, '')
    } catch {
      rememberEmptyThrew = true
    }
    check('rememberTheme("") never throws', !rememberEmptyThrew)
  }

  // ---- old-format `.deck-style.json` tolerated ------------------------
  const legacyCwd = tmpCwd()
  writeFileSync(joinPath(legacyCwd, '.deck-style.json'), JSON.stringify({ recent: ['tokyo-night'] }), 'utf8')
  let legacyPlanOk = false
  let legacyThemeOk = false
  try {
    const lp = plan.planPages({ brief: '旧格式', audience: 'exec' }, { cwd: legacyCwd })
    legacyPlanOk = lp.length >= 6
  } catch {
    legacyPlanOk = false
  }
  try {
    legacyThemeOk = cat.themes.includes(plan.pickTheme({ brief: '旧格式', audience: 'exec' }, { cwd: legacyCwd }).theme)
  } catch {
    legacyThemeOk = false
  }
  check('v1 `recent`-only state does not break planPages', legacyPlanOk)
  check('v1 `recent`-only state does not break pickTheme', legacyThemeOk)
  const corruptCwd = tmpCwd()
  writeFileSync(joinPath(corruptCwd, '.deck-style.json'), '{ not json', 'utf8')
  let corruptOk = false
  try {
    corruptOk = plan.planPages({ brief: 'x' }, { cwd: corruptCwd }).length >= 6
  } catch {
    corruptOk = false
  }
  check('corrupt .deck-style.json is tolerated', corruptOk)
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
  console.log(`\nplan.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('\nplan.selfcheck: all passed')
