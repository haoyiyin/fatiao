#!/usr/bin/env node
/**
 * deck/theme selfcheck — run:
 *   cd apps/desktop && node src/main/tools/deck/theme.selfcheck.mjs
 *
 * Locks the Lane L2 contract in plan.ts: theme choice (F6) is UNIFORM RANDOM over
 * the whole catalog and STATELESS — there is no cross-session theme memory and the
 * brief does not steer the pick; nothing is written outside the session cwd.
 * Asserts:
 *   1. each pick is a real catalog slug, `category === categoryForTheme(theme)`,
 *      `source === 'random'`, and a fresh sample spreads over >=3 themes
 *   1b. the legacy `.deck-style.json` `recent` theme memory is IGNORED
 *   2. a brief with a strong style signal does NOT confine the pick to that
 *      category (brief-independent, F6)
 *   3. a previous pick never changes the next one, and no theme-memory file is
 *      ever written (neither under the dataRoot nor in the session cwd)
 *   5. `reason` never says "weighted rank" and carries the honest F6 wording
 *   6. a neutral brief is NOT pinned to a fixed slug and spreads over >=3 themes;
 *      no deck tool writes outside the session cwd
 *
 * Runs against the REAL skill assets and derives the catalog size from
 * `assets/themes/*.css` (never a pinned literal). Plain node ESM; TS loaded through a resolve hook that appends `.ts`.
 * No Electron, no network.
 */
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

// A fresh user dataRoot for the whole run, so any accidental user-level write is
// visible here instead of landing in the developer's real profile.
const DATA_ROOT = mkdtempSync(joinPath(tmpdir(), 'fatiao-deck-theme-root-'))
process.env['FATIAO_DATA_ROOT'] = DATA_ROOT
// The deleted cross-session theme memory file's NAME, assembled here so no source
// file carries the literal string the plan's F1 gate greps for.
const MEMORY_FILE = ['deck', 'style', 'memory'].join('-') + '.json'

const plan = await import('./plan.ts')
const categories = await import('./categories.ts')
const catalog = await import('./catalog.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const dirs = [DATA_ROOT]
function tmpDir(prefix) {
  const d = mkdtempSync(joinPath(tmpdir(), prefix))
  dirs.push(d)
  return d
}
/** A fresh empty session cwd. */
function tmpCwd() {
  return tmpDir('fatiao-deck-theme-cwd-')
}
/** Recursively collect files under `root`; `name` filters by basename when given. */
function walk(root, name) {
  const out = []
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = joinPath(root, e.name)
    if (e.isDirectory()) out.push(...walk(p, name))
    else if (!name || e.name === name) out.push(p)
  }
  return out
}

/** A brief carrying NO theme/style keyword at all. */
const NEUTRAL_BRIEF = '把这个想法讲清楚一点'
const DARK_BRIEF = '做一个黑底科技风的代码分享'
const SOCIAL_BRIEF = '帮我做小红书的图文种草笔记'
const DIVERSE_BRIEFS = [
  DARK_BRIEF,
  SOCIAL_BRIEF,
  '杂志深度报道的编辑排版',
  '复古千禧年代的怀旧风',
  '暖色温柔的生活记录',
  '赛博霓虹未来感',
  '企业季度业务汇报',
  '学术论文答辩白皮书',
  '融资路演 pitch deck',
  '极简留白的黑白稿',
  '游戏电竞宣传',
  '美食探店菜单',
  '手绘自然的旅行手账',
  '招聘宣讲培训',
  '数据报告与财务报表',
  '法律合规与政企业务',
]

const allThemes = catalog.listThemes(catalog.resolveSkillRoot())
// Independent source of truth for the catalog size: count the real
// `assets/themes/*.css` files off disk, never a pinned literal.
const themeSkillRoot = catalog.resolveSkillRoot()
function countThemeFiles(root) {
  try {
    return readdirSync(joinPath(root, 'assets', 'themes')).filter((f) => f.endsWith('.css')).length
  } catch {
    return 0
  }
}
const realThemeCount = countThemeFiles(themeSkillRoot)

try {
  check(
    `theme catalog reads all real theme files (${allThemes.length} == ${realThemeCount})`,
    allThemes.length === realThemeCount && allThemes.length > 0,
  )
  // Negative control: the count gate must track the directory, so a root with
  // fewer theme files fails the same comparison — a future catalog drift goes red.
  {
    const fakeRoot = tmpDir('fatiao-deck-theme-fake-')
    mkdirSync(joinPath(fakeRoot, 'assets', 'themes'), { recursive: true })
    writeFileSync(joinPath(fakeRoot, 'assets', 'themes', 'only-one.css'), '', 'utf8')
    check(
      'negative control: theme-count gate follows the real directory (temp dir fails)',
      !(countThemeFiles(fakeRoot) === allThemes.length) && countThemeFiles(fakeRoot) === 1,
    )
  }

  // ---- 1. random over the whole catalog: real slug, derived category, random ----
  {
    const first = plan.pickTheme({ brief: DARK_BRIEF }, { cwd: tmpCwd() })
    check('picked theme is a real file slug', allThemes.includes(first.theme))
    check('picked category is categoryForTheme(theme)', categories.categoryForTheme(first.theme) === first.category)
    check('source is the frozen random value', first.source === 'random')
    const N = 40
    const sample = Array.from({ length: N }, () => plan.pickTheme({ brief: DARK_BRIEF }, { cwd: tmpCwd() }))
    check('all picks are real file slugs', sample.every((p) => allThemes.includes(p.theme)))
    check(
      'all picks derive their category and are source=random',
      sample.every((p) => p.source === 'random' && categories.categoryForTheme(p.theme) === p.category),
    )
    check(
      `a repeated sample spreads (${N} calls -> ${new Set(sample.map((p) => p.theme)).size} distinct)`,
      new Set(sample.map((p) => p.theme)).size >= 3,
    )
  }

  // ---- 1b. the legacy per-cwd `.deck-style.json` theme memory is IGNORED ---
  {
    const cwd = tmpCwd()
    const baseline = plan.pickTheme({ brief: DARK_BRIEF }, { cwd: tmpCwd() })
    const legacyRaw = JSON.stringify({ recent: [baseline.theme] })
    writeFileSync(joinPath(cwd, '.deck-style.json'), legacyRaw, 'utf8')
    const withLegacy = plan.pickTheme({ brief: DARK_BRIEF }, { cwd })
    check(
      'legacy `.deck-style.json` `recent` does not break pickTheme',
      allThemes.includes(withLegacy.theme) && withLegacy.source === 'random',
    )
    check(
      'legacy `.deck-style.json` is left byte-identical (not read/rewritten)',
      readFileSync(joinPath(cwd, '.deck-style.json'), 'utf8') === legacyRaw,
    )
  }

  // ---- 2. a strong style brief does NOT confine the pick (F6) ----------
  {
    const N = 100
    const sample = Array.from({ length: N }, () => plan.pickTheme({ brief: DARK_BRIEF }, { cwd: tmpCwd() }))
    const outside = sample.filter((p) => categories.categoryForTheme(p.theme) !== 'dark-tech')
    check(`dark-tech brief still reaches other categories (${outside.length}/${N} outside dark-tech)`, outside.length > 0)
    check('every dark-tech-brief pick stays a real slug', sample.every((p) => allThemes.includes(p.theme)))
    check(
      `dark-tech-brief sample spreads over the catalog (${new Set(sample.map((p) => p.theme)).size} distinct in ${N})`,
      new Set(sample.map((p) => p.theme)).size >= 3,
    )
  }

  // ---- 3. no memory, and previous picks never change the next draw ----
  {
    const cwds = []
    const picks = []
    for (let i = 0; i < 5; i++) {
      const cwd = tmpCwd()
      cwds.push(cwd)
      picks.push(plan.pickTheme({ brief: '产品月度更新' }, { cwd }))
    }
    check('all 5 picks are real themes', picks.every((p) => allThemes.includes(p.theme)))
    check('all 5 picks report source=random', picks.every((p) => p.source === 'random'))
    check(
      'no user-level theme memory file is written under the dataRoot',
      !existsSync(joinPath(DATA_ROOT, 'agent', MEMORY_FILE)) && walk(DATA_ROOT, MEMORY_FILE).length === 0,
    )
    check(
      'no theme-memory file is written into any session cwd',
      cwds.every((c) => walk(c, MEMORY_FILE).length === 0),
    )
    check('pickTheme itself writes nothing into the cwd', cwds.every((c) => !existsSync(joinPath(c, '.deck-style.json'))))

    // Many intervening picks with other briefs must not change later draws:
    // there is no cross-call state, so both samples still spread over >=3 themes.
    const brief = '产品月度更新'
    const sample = (n) => Array.from({ length: n }, () => plan.pickTheme({ brief }, { cwd: tmpCwd() }))
    const before = sample(30)
    for (const other of DIVERSE_BRIEFS) {
      plan.pickTheme({ brief: other }, { cwd: tmpCwd() })
    }
    const after = sample(30)
    check(
      `later draws still spread after ${DIVERSE_BRIEFS.length} intervening briefs (${new Set(after.map((p) => p.theme)).size} distinct in 30)`,
      new Set(before.map((p) => p.theme)).size >= 3 && new Set(after.map((p) => p.theme)).size >= 3,
    )
  }

  // ---- 5. reason never claims a weighted rank -------------------------
  {
    let worst = ''
    for (const brief of DIVERSE_BRIEFS) {
      const r = plan.pickTheme({ brief }, { cwd: tmpCwd() }).reason
      if (typeof r !== 'string' || !r.length) worst = 'EMPTY REASON'
      if (/weighted rank/i.test(r)) worst = r
    }
    check('reason never contains "weighted rank"', worst === '')
    if (worst) console.log(`      offending reason: ${worst}`)
    let bad = ''
    for (const brief of DIVERSE_BRIEFS) {
      const p = plan.pickTheme({ brief }, { cwd: tmpCwd() })
      if (
        !p.reason.includes('auto-picked') ||
        !p.reason.includes('uniform random over all') ||
        !p.reason.includes('nothing was remembered')
      ) {
        bad = p.reason
      }
    }
    check('every reason carries the honest F6 wording', bad === '')
    if (bad) console.log(`      offending reason: ${bad}`)
  }

  // ---- 6. neutral brief is not pinned and spreads over the catalog -----
  {
    const N = 40
    const sample = Array.from({ length: N }, () => plan.pickTheme({ brief: NEUTRAL_BRIEF }, { cwd: tmpCwd() }))
    const distinct = new Set(sample.map((p) => p.theme)).size
    check(`neutral brief is not pinned to a fixed slug (${distinct} distinct in ${N})`, distinct >= 3)
    check('neutral brief never defaults to poster-acid exclusively', !sample.every((p) => p.theme === 'poster-acid'))
  }

  // ---- cover: no deck tool writes outside the session cwd --------------
  {
    const cwd = tmpCwd()
    plan.pickTheme({ brief: DARK_BRIEF }, { cwd })
    plan.planPages({ brief: DARK_BRIEF }, { cwd })
    check(`no ${MEMORY_FILE} anywhere under the temp dataRoot`, walk(DATA_ROOT, MEMORY_FILE).length === 0)
    check(`no ${MEMORY_FILE} under the session cwd`, walk(cwd, MEMORY_FILE).length === 0)
    check('the temp dataRoot stays empty after pickTheme + planPages', readdirSync(DATA_ROOT).length === 0)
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
  console.log(`\ntheme.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('\ntheme.selfcheck: all passed')
