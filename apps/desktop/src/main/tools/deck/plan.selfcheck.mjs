#!/usr/bin/env node
/**
 * deck/plan selfcheck — run:
 *   node apps/desktop/src/main/tools/deck/plan.selfcheck.mjs
 *
 * Locks the Wave-B skeleton contract (plan.ts + catalog.ts):
 *   - catalog: every theme in the real theme directory / 37 families, every
 *     family has a `when`
 *   - planPages NO LONGER picks families: family is always '', roles are fixed
 *     (cover first / closing last / body middle), every page carries kind + hint,
 *     and the same input yields the same skeleton (deterministic, no cwd memory)
 *   - content drives the body `kind` (number / process / comparison / …)
 *   - emphasis only biases the hint, never the (absent) family
 *   - the block catalog (blocks.index.json) is read from disk and filterable;
 *     a missing index returns null (the tools fail closed, never fall back)
 *   - pickTheme (F6): UNIFORM RANDOM over the whole catalog — every theme
 *     equally likely regardless of the brief, `source` is always `random`,
 *     `category === categoryForTheme(theme)`, and it writes nothing.
 *
 * Plain node ESM; TS loaded through a resolve hook. No Electron, no network.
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

const skillRoot = catalog.resolveSkillRoot()
function countThemeFiles(root) {
  try {
    return readdirSync(joinPath(root, 'assets', 'themes')).filter((f) => f.endsWith('.css')).length
  } catch {
    return 0
  }
}
const realThemeCount = countThemeFiles(skillRoot)

const sigPages = (entries) => entries.map((p) => `${p.role}:${p.kind}:${p.hint}`).join('|')

try {
  // ---- catalog ---------------------------------------------------------
  const cat = plan.deckCatalog()
  check(`catalog themes match the theme directory (${cat.themes.length} == ${realThemeCount})`, cat.themes.length === realThemeCount)
  check(`listThemes() reads exactly the real theme files (${catalog.listThemes(skillRoot).length})`, catalog.listThemes(skillRoot).length === realThemeCount)
  {
    const fakeRoot = tmpCwd()
    mkdirSync(joinPath(fakeRoot, 'assets', 'themes'), { recursive: true })
    writeFileSync(joinPath(fakeRoot, 'assets', 'themes', 'only-one.css'), '', 'utf8')
    check('negative control: theme-count gate follows the real directory (temp dir fails)', countThemeFiles(fakeRoot) === 1 && countThemeFiles(fakeRoot) !== realThemeCount)
  }
  check('catalog families = 37', cat.families.length === 37)
  check('every family has a `when`', cat.families.every((f) => typeof f.when === 'string' && f.when.length > 4))
  check('family slugs unique', new Set(cat.families.map((f) => f.slug)).size === 37)
  check('catalog themes are the theme files', cat.themes.includes('tokyo-night') && cat.themes.includes('poster-acid'))

  // ---- planPages: roles, empty family, kind + hint ---------------------
  const cwd1 = tmpCwd()
  const planA = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd: cwd1 })
  check('default starter has 8 pages', planA.length === 8)
  check('page 1 role is cover', planA[0].role === 'cover')
  check('last page role is closing', planA[planA.length - 1].role === 'closing')
  check('middle pages role is body', planA.slice(1, -1).every((p) => p.role === 'body'))
  check('planPages no longer chooses a family (family === "")', planA.every((p) => p.family === ''))
  check('every page has a headline', planA.every((p) => typeof p.headline === 'string' && p.headline.length > 0))
  check('every page has a kind', planA.every((p) => typeof p.kind === 'string' && p.kind.length > 0))
  check('every page has a hint', planA.every((p) => typeof p.hint === 'string' && p.hint.length > 10))
  check('cover/closing kinds are cover/closing', planA[0].kind === 'cover' && planA[planA.length - 1].kind === 'closing')
  check('body hints name catalog blocks', planA.slice(1, -1).every((p) => /hero-number|chart|steps|quote|terminal|table|mosaic|body block/.test(p.hint)))

  // ---- deterministic: same input -> same skeleton, no cwd memory -------
  const planA2 = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd: cwd1 })
  const planB = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd: tmpCwd() })
  check('same input -> identical skeleton', sigPages(planA) === sigPages(planA2))
  check('skeleton does not depend on the cwd', sigPages(planA) === sigPages(planB))
  check('planPages writes no .deck-style.json', !existsSync(joinPath(cwd1, '.deck-style.json')))

  // ---- content-driven kinds -------------------------------------------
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
  check('content body kinds are inferred (number / process / comparison)', planContent[1].kind === 'number' && planContent[2].kind === 'process' && planContent[3].kind === 'comparison')
  check('content headlines come from the blocks', planContent[1].headline === '留存 42%' && planContent[3].headline === '方案对比')

  // ---- emphasis is a hint bias only -----------------------------------
  check('EMPHASES is the frozen four', JSON.stringify(plan.EMPHASES) === JSON.stringify(['data', 'story', 'process', 'compare']))
  const boost = plan.EMPHASIS_SEMANTIC_BOOST
  check('boost table covers exactly the four emphases', JSON.stringify(Object.keys(boost).sort()) === JSON.stringify([...plan.EMPHASES].sort()))
  check('boost data leads with data/number/table/matrix', JSON.stringify(boost.data) === JSON.stringify(['data', 'number', 'table', 'matrix']))
  check('boost story leads with quote/gallery/diagram', JSON.stringify(boost.story) === JSON.stringify(['quote', 'gallery', 'diagram']))
  check('boost process leads with process/timeline/checklist', JSON.stringify(boost.process) === JSON.stringify(['process', 'timeline', 'checklist']))
  check('boost compare leads with comparison/matrix/table', JSON.stringify(boost.compare) === JSON.stringify(['comparison', 'matrix', 'table']))
  const dataPlan = plan.planPages({ brief: 'x', emphasis: 'data' }, { cwd: tmpCwd() })
  const storyPlan = plan.planPages({ brief: 'x', emphasis: 'story' }, { cwd: tmpCwd() })
  check('emphasis never sets a family', [...dataPlan, ...storyPlan].every((p) => p.family === ''))
  check('emphasis data names its buckets in the hint', dataPlan.slice(1, -1).every((p) => p.hint.includes('"data"') && /data \/ number \/ table \/ matrix/.test(p.hint)))
  check('emphasis story names its buckets in the hint', storyPlan.slice(1, -1).every((p) => p.hint.includes('"story"')))
  check('data and story hints differ', sigPages(dataPlan) !== sigPages(storyPlan))
  const unset = plan.planPages({ brief: 'x' }, { cwd: tmpCwd() })
  check('no emphasis -> no emphasis clause in the hint', unset.slice(1, -1).every((p) => !p.hint.includes('narrative emphasis')))

  // ---- block catalog is read from disk, not hard-coded ----------------
  const blocks = catalog.readBlocksIndex(skillRoot)
  check('readBlocksIndex reads blocks.index.json', Array.isArray(blocks) && blocks.length > 0)
  check('catalog has all three roles', blocks && ['cover', 'body', 'closing'].every((r) => blocks.some((b) => b.role === r)))
  check('catalog has primary + heritage tiers', blocks && ['primary', 'heritage'].every((t) => blocks.some((b) => b.tier === t)))
  check('every block has a when', blocks && blocks.every((b) => b.when.length > 4))
  const coverOnly = catalog.filterBlocks(blocks, { role: 'cover' })
  check('filterBlocks by role', coverOnly.length >= 2 && coverOnly.every((b) => b.role === 'cover'))
  const heritage = catalog.filterBlocks(blocks, { tier: 'heritage' })
  check('filterBlocks by tier', heritage.length >= 1 && heritage.every((b) => b.tier === 'heritage'))
  const chart = catalog.filterBlocks(blocks, { tag: 'chart' })
  check('filterBlocks by tag', chart.length >= 1 && chart.every((b) => b.tags.includes('chart')))
  const q = catalog.filterBlocks(blocks, { query: 'timeline' })
  check('filterBlocks by keyword', q.length >= 1 && q.every((b) => /timeline/.test(`${b.slug} ${b.when} ${b.tags.join(' ')}`)))
  const roleMap = catalog.blockRoleMap(blocks)
  check('blockRoleMap maps slug -> role', roleMap['cover-split'] === 'cover' && roleMap['table'] === 'body')
  // Negative control: a root without the index returns null (callers must fail closed).
  check('readBlocksIndex returns null when the index is missing', catalog.readBlocksIndex(tmpCwd()) === null)
  {
    const broken = tmpCwd()
    mkdirSync(joinPath(broken, 'templates', 'single-page'), { recursive: true })
    writeFileSync(joinPath(broken, catalog.BLOCKS_INDEX_FILE), '{ not json', 'utf8')
    check('readBlocksIndex returns null on a corrupt index', catalog.readBlocksIndex(broken) === null)
  }

  // ---- pickTheme: uniform random over the whole catalog, stateless (F6) ----
  const pickCwd = tmpCwd()
  const pick1 = plan.pickTheme({ brief: 'x' }, { cwd: pickCwd })
  check('returned theme is a real theme', cat.themes.includes(pick1.theme))
  check('pickTheme category matches categoryForTheme(theme)', pick1.category === (categories.categoryForTheme(pick1.theme) ?? ''))
  check('pickTheme source is the frozen random value', pick1.source === 'random')
  check(
    'reason is honest and greppable (auto-picked / uniform random over all / nothing was remembered)',
    pick1.reason.includes('auto-picked') && pick1.reason.includes('uniform random over all') && pick1.reason.includes('nothing was remembered'),
  )
  check(`reason names the whole ${cat.themes.length}-theme catalog`, pick1.reason.includes(`uniform random over all ${cat.themes.length} themes`))
  check('reason never claims a "weighted rank"', !/weighted rank/.test(pick1.reason))
  check('reason drops the now-false content clauses', !/brief matched category|affinity|default spread|random pick among|candidates? \[/.test(pick1.reason))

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
    console.log(`      ${label}: ${DIST_N} picks -> ${counts.size} distinct of ${cat.themes.length}; top ${top[0]}=${top[1]} (${(maxShare * 100).toFixed(1)}%)`)
    check(`catalog distribution (${label}): >=${MIN_DISTINCT} distinct of ${cat.themes.length}, none >${MAX_SHARE * 100}%`, distributionOk({ distinct: counts.size, maxShare }))
    return { label, dist }
  })
  const distSig = (dist) => [...dist.entries()].map(([t, n]) => `${t}=${n}`).join(',')
  for (let i = 0; i < dists.length; i++) {
    for (let j = i + 1; j < dists.length; j++) {
      check(`distributions differ (${dists[i].label} vs ${dists[j].label})`, distSig(dists[i].dist) !== distSig(dists[j].dist))
    }
  }
  check('negative control: a pinned-slug distribution is rejected', !distributionOk({ distinct: 1, maxShare: 1 }))

  const REACH_N = 2000
  {
    const seen = new Set()
    for (let i = 0; i < REACH_N; i++) seen.add(plan.pickTheme({ brief: '抽查' }, { cwd: pickCwd }).theme)
    const misses = cat.themes.filter((t) => !seen.has(t))
    console.log(`      reachability: ${seen.size}/${cat.themes.length} themes seen in ${REACH_N} draws`)
    check(`every one of the ${cat.themes.length} themes appears in ${REACH_N} draws`, misses.length === 0)
  }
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

  // ---- legacy `.deck-style.json` is inert ------------------------------
  const legacyCwd = tmpCwd()
  writeFileSync(joinPath(legacyCwd, '.deck-style.json'), JSON.stringify({ recent: ['tokyo-night'], plans: { '': [{ families: ['terminal'] }] } }), 'utf8')
  let legacyOk = false
  try {
    legacyOk = plan.planPages({ brief: '旧格式' }, { cwd: legacyCwd }).length >= 6
  } catch {
    legacyOk = false
  }
  check('legacy .deck-style.json does not break planPages (it is not read)', legacyOk)
  check('planPages leaves a legacy .deck-style.json untouched', existsSync(joinPath(legacyCwd, '.deck-style.json')))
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
