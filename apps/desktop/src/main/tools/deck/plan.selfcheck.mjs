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
 *   - same cwd twice differ
 *   - pickTheme (F6): UNIFORM RANDOM over the whole catalog — every theme
 *     equally likely regardless of the brief, `source` is always
 *     `random`, `category === categoryForTheme(theme)`, and it writes nothing
 *     and remembers nothing across calls
 *   - `.deck-style.json` is ONLY the planPages page-plan cache: corrupt and
 *     `{"plans":…}` state is tolerated, and a `{"recent":[…]}` theme field must
 *     NOT steer pickTheme.
 *
 * Plain node ESM; TS is loaded through a resolve hook that appends `.ts`
 * (same trick as tools/registry.selfcheck.mjs). No Electron, no network.
 */
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
const categories = await import('./categories.ts')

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
  const planA = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd: cwd1 })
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
  const planA2 = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd: cwd1 })
  check(
    'two plans in one cwd differ',
    planA.map((p) => p.family).join('|') !== planA2.map((p) => p.family).join('|'),
  )
  check('second plan still satisfies the floor', new Set(planA2.map((p) => p.family)).size >= 6 && !hasAdjacentRepeat(planA2))

  // ---- content-driven page count + semantics --------------------------
  const planContent = plan.planPages(
    {
      brief: '上线复盘',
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

  // ---- pickTheme: uniform random over the whole catalog, stateless (F6) ----
  // pickTheme ignores the cwd, so one session dir serves the whole sample.
  const pickCwd = tmpCwd()
  const pick1 = plan.pickTheme({ brief: 'x' }, { cwd: pickCwd })
  check('returned theme is a real theme', cat.themes.includes(pick1.theme))
  check(
    'pickTheme category matches categoryForTheme(theme)',
    pick1.category === (categories.categoryForTheme(pick1.theme) ?? ''),
  )
  check('pickTheme source is the frozen random value', pick1.source === 'random')
  check(
    'reason is honest and greppable (auto-picked / uniform random over all / nothing was remembered)',
    pick1.reason.includes('auto-picked') &&
      pick1.reason.includes('uniform random over all') &&
      pick1.reason.includes('nothing was remembered'),
  )
  check(`reason names the whole ${cat.themes.length}-theme catalog`, pick1.reason.includes(`uniform random over all ${cat.themes.length} themes`))
  check('reason never claims a "weighted rank"', !/weighted rank/.test(pick1.reason))
  check(
    'reason drops the now-false content clauses',
    !/brief matched category|affinity|default spread|random pick among|candidates? \[/.test(pick1.reason),
  )

  // ---- F6: catalog-wide distribution, four brief shapes, 200 calls each ----
  // F6 makes the pick independent of the brief, so all four distributions are
  // iid uniform samples over the real catalog (N from listThemes, never pinned).
  const DIST_N = 200
  const MIN_DISTINCT = 60
  const MAX_SHARE = 0.1
  const distributionOk = (d) => d.distinct >= MIN_DISTINCT && d.maxShare <= MAX_SHARE
  const distCases = [
    ['fixed signal brief', { brief: '做一个黑底科技风的代码分享' }],
    ['做一个幻灯片', { brief: '做一个幻灯片' }],
    ['empty brief', { brief: '' }],
  ]
  const dists = distCases.map(([label, input]) => {
    const counts = new Map()
    for (let i = 0; i < DIST_N; i++) {
      const p = plan.pickTheme(input, { cwd: pickCwd })
      counts.set(p.theme, (counts.get(p.theme) ?? 0) + 1)
    }
    const dist = new Map([...counts.entries()].sort())
    const maxShare = Math.max(...counts.values()) / DIST_N
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
    console.log(
      `      ${label}: ${DIST_N} picks -> ${counts.size} distinct of ${cat.themes.length}; top ${top[0]}=${top[1]} (${(maxShare * 100).toFixed(1)}%)`,
    )
    check(
      `catalog distribution (${label}): >=${MIN_DISTINCT} distinct of ${cat.themes.length}, none >${MAX_SHARE * 100}%`,
      distributionOk({ distinct: counts.size, maxShare }),
    )
    return { label, dist }
  })
  const distSig = (dist) => [...dist.entries()].map(([t, n]) => `${t}=${n}`).join(',')
  for (let i = 0; i < dists.length; i++) {
    for (let j = i + 1; j < dists.length; j++) {
      check(
        `distributions differ (${dists[i].label} vs ${dists[j].label})`,
        distSig(dists[i].dist) !== distSig(dists[j].dist),
      )
    }
  }
  // Negative control: a pinned-slug distribution must fail the same gate.
  check(
    'negative control: a pinned-slug distribution is rejected',
    !distributionOk({ distinct: 1, maxShare: 1 }),
  )

  // ---- whole-catalog reachability across 2000 draws ----
  // Every theme is equally likely, so a single theme is missed with probability
  // (1-1/N)^M; over M=2000 that is ~7e-11 per theme and <= ~6e-9 for any miss
  // (union bound), i.e. this assertion passes with probability >= 1 - 6e-9.
  const REACH_N = 2000
  {
    const seen = new Set()
    for (let i = 0; i < REACH_N; i++) seen.add(plan.pickTheme({ brief: '抽查' }, { cwd: pickCwd }).theme)
    const misses = cat.themes.filter((t) => !seen.has(t))
    const missProb = cat.themes.length * Math.pow(1 - 1 / cat.themes.length, REACH_N)
    console.log(
      `      reachability: ${seen.size}/${cat.themes.length} themes seen in ${REACH_N} draws; P(any miss) <= ${missProb.toExponential(2)}`,
    )
    check(`every one of the ${cat.themes.length} themes appears in ${REACH_N} draws`, misses.length === 0)
  }
  // Deterministic proof the picker can reach every catalog entry: sweep Math.random
  // across the unit interval; the draw must be the catalog entry at that index.
  {
    const ordered = catalog.listThemes(catalog.resolveSkillRoot())
    const orig = Math.random
    let sweepErr = ''
    try {
      for (let i = 0; i < ordered.length; i++) {
        Math.random = () => (i + 0.5) / ordered.length
        const got = plan.pickTheme({ brief: '' }, { cwd: pickCwd }).theme
        if (got !== ordered[i]) sweepErr = `index ${i}: got ${got}, expected ${ordered[i]}`
      }
    } finally {
      Math.random = orig
    }
    check(`Math.random sweep reaches all ${ordered.length} catalog entries`, sweepErr === '')
    if (sweepErr) console.log(`      sweep mismatch: ${sweepErr}`)
  }

  // ---- `.deck-style.json` is ONLY the page-plan cache -----------------
  const legacyCwd = tmpCwd()
  writeFileSync(joinPath(legacyCwd, '.deck-style.json'), JSON.stringify({ recent: ['tokyo-night'] }), 'utf8')
  let legacyPlanOk = false
  try {
    legacyPlanOk = plan.planPages({ brief: '旧格式' }, { cwd: legacyCwd }).length >= 6
  } catch {
    legacyPlanOk = false
  }
  check('v1 `recent`-only state does not break planPages', legacyPlanOk)
  // ...but a `recent` theme list must NOT steer the pick (the memory is gone):
  // pickTheme ignores the cwd entirely, so legacy state neither throws nor is read.
  {
    const legacyPick = plan.pickTheme({ brief: '旧格式' }, { cwd: legacyCwd })
    check('v1 `recent` state does not break pickTheme', cat.themes.includes(legacyPick.theme) && legacyPick.source === 'random')
    const noWriteCwd = tmpCwd()
    plan.pickTheme({ brief: '无状态' }, { cwd: noWriteCwd })
    check('pickTheme writes nothing into the cwd', !existsSync(joinPath(noWriteCwd, '.deck-style.json')))
  }
  // The page-plan cache (`{"plans":…}`) is the only thing planPages reads/writes.
  {
    const plansCwd = tmpCwd()
    writeFileSync(
      joinPath(plansCwd, '.deck-style.json'),
      JSON.stringify({ plans: { '': [{ families: ['terminal', 'table', 'mosaic'] }] } }),
      'utf8',
    )
    let plansOk = false
    try {
      plansOk = plan.planPages({ brief: '缓存' }, { cwd: plansCwd }).length >= 6
    } catch {
      plansOk = false
    }
    check('{"plans":…} page-plan cache does not break planPages', plansOk)
  }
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
