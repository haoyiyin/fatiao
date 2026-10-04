#!/usr/bin/env node
/**
 * deck/theme selfcheck — run:
 *   cd apps/desktop && node src/main/tools/deck/theme.selfcheck.mjs
 *
 * Locks the Lane L2 contract in plan.ts: theme choice is CONTENT-DRIVEN
 * (`scoreCategoriesForBrief`) and remembers what it used in a USER-LEVEL file
 * (`<dataRoot>/agent/deck-style-memory.json`), so a new session does not reset
 * the rotation. Asserts:
 *   1. same (brief, audience, empty memory) twice -> the SAME theme (deterministic)
 *   2. two different briefs (dark-tech vs 小红书) -> different CATEGORIES
 *   3. same dataRoot + fresh empty cwd, 5 calls -> NOT all the same theme
 *      (cross-session memory works) and the memory file lives under dataRoot
 *   4. every catalog theme is reachable across diverse briefs (no unreachable theme)
 *   5. `reason` never says "weighted rank" (the old misleading copy is gone)
 *   6. a neutral brief does NOT default to the fixed `poster-acid`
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

const dirs = []
function tmpDir(prefix) {
  const d = mkdtempSync(joinPath(tmpdir(), prefix))
  dirs.push(d)
  return d
}
/** A fresh empty session cwd. */
function tmpCwd() {
  return tmpDir('fatiao-deck-theme-cwd-')
}
/** A fresh empty user dataRoot. */
function tmpDataRoot() {
  return tmpDir('fatiao-deck-theme-root-')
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

  // ---- 1. deterministic for the same (brief, audience, empty memory) ---
  {
    const root = tmpDataRoot()
    const first = plan.pickTheme({ brief: DARK_BRIEF, audience: 'tech-share' }, { cwd: tmpCwd(), dataRoot: root })
    const second = plan.pickTheme({ brief: DARK_BRIEF, audience: 'tech-share' }, { cwd: tmpCwd(), dataRoot: tmpDataRoot() })
    check(
      `same (brief,audience,empty memory) twice -> same theme (${first.theme})`,
      first.theme === second.theme && first.theme.length > 0,
    )
    check(
      'same (brief,audience,empty memory) twice -> same category',
      first.category === second.category,
    )
    check('picked theme is a real file slug', allThemes.includes(first.theme))
    check('picked category is a real category', categories.categoryForTheme(first.theme) === first.category)
  }

  // ---- 1b. the legacy per-cwd `.deck-style.json` is still READ ---------
  {
    const cwd = tmpCwd()
    const baseline = plan.pickTheme({ brief: DARK_BRIEF, audience: 'tech-share' }, { cwd: tmpCwd(), dataRoot: tmpDataRoot() }).theme
    writeFileSync(joinPath(cwd, '.deck-style.json'), JSON.stringify({ recent: [baseline] }), 'utf8')
    const withLegacy = plan.pickTheme(
      { brief: DARK_BRIEF, audience: 'tech-share' },
      { cwd, dataRoot: tmpDataRoot() },
    ).theme
    check(
      `legacy .deck-style.json recent is honoured (${baseline} avoided -> ${withLegacy})`,
      withLegacy !== baseline,
    )
  }

  // ---- 2. different briefs -> different categories ---------------------
  {
    const dark = plan.pickTheme({ brief: DARK_BRIEF }, { cwd: tmpCwd(), dataRoot: tmpDataRoot() })
    const social = plan.pickTheme({ brief: SOCIAL_BRIEF }, { cwd: tmpCwd(), dataRoot: tmpDataRoot() })
    check(
      `dark-tech brief -> dark-tech theme (${dark.theme} / ${dark.category})`,
      categories.categoryForTheme(dark.theme) === 'dark-tech',
    )
    check(
      `小红书 brief -> social theme (${social.theme} / ${social.category})`,
      categories.categoryForTheme(social.theme) === 'social',
    )
    check('the two briefs land in different categories', dark.category !== social.category)
    check('content pick is reported as source=content', dark.source === 'content' && social.source === 'content')
  }

  // ---- 3. cross-session rotation under one dataRoot -------------------
  {
    const root = tmpDataRoot()
    const picks = []
    for (let i = 0; i < 5; i++) {
      picks.push(plan.pickTheme({ brief: '产品月度更新', audience: 'tech-share' }, { cwd: tmpCwd(), dataRoot: root }).theme)
    }
    check(
      `5 sessions (fresh empty cwd, shared dataRoot) do not all collide (${picks.join(', ')})`,
      new Set(picks).size >= 2,
    )
    check('all 5 cross-session picks are real themes', picks.every((t) => allThemes.includes(t)))
    const memPath = joinPath(root, 'agent', 'deck-style-memory.json')
    check(`memory is written user-level under dataRoot (${memPath})`, existsSync(memPath))
    let recentOk = false
    try {
      const state = JSON.parse(readFileSync(memPath, 'utf8'))
      recentOk = Array.isArray(state.recent) && state.recent.slice(0, 5).join(',') === picks.slice().reverse().join(',')
    } catch {
      recentOk = false
    }
    check('memory file records the cross-session recents (newest first)', recentOk)
    // The session cwd must NOT hold the theme memory any more.
    const bareCwd = tmpCwd()
    plan.pickTheme({ brief: '产品月度更新', audience: 'tech-share' }, { cwd: bareCwd, dataRoot: tmpDataRoot() })
    check('theme memory is NOT written into the session cwd', !existsSync(joinPath(bareCwd, '.deck-style.json')))
  }

  // ---- 4. every catalog theme reachable across diverse briefs ---------
  {
    const root = tmpDataRoot()
    const reachable = new Set()
    for (let round = 0; round < 40 && reachable.size < allThemes.length; round++) {
      for (const brief of DIVERSE_BRIEFS) {
        reachable.add(plan.pickTheme({ brief, audience: undefined }, { cwd: tmpCwd(), dataRoot: root }).theme)
      }
    }
    const unreachable = allThemes.filter((t) => !reachable.has(t))
    check(
      `all ${allThemes.length} themes reachable under diverse briefs (${reachable.size}/${allThemes.length})`,
      reachable.size === allThemes.length,
    )
    if (unreachable.length) console.log(`      unreachable: ${unreachable.join(', ')}`)
  }

  // ---- 5. reason never claims a weighted rank -------------------------
  {
    const root = tmpDataRoot()
    let worst = ''
    for (const brief of DIVERSE_BRIEFS) {
      for (const audience of [undefined, 'tech-share', 'exec', 'social', 'academic']) {
        const r = plan.pickTheme({ brief, audience }, { cwd: tmpCwd(), dataRoot: root }).reason
        if (typeof r !== 'string' || !r.length) worst = 'EMPTY REASON'
        if (/weighted rank/i.test(r)) worst = r
      }
    }
    check('reason never contains "weighted rank"', worst === '')
    if (worst) console.log(`      offending reason: ${worst}`)
  }

  // ---- 6. neutral brief is not pinned to poster-acid ------------------
  {
    const root = tmpDataRoot()
    const neutral = plan.pickTheme({ brief: NEUTRAL_BRIEF }, { cwd: tmpCwd(), dataRoot: root })
    check(
      `neutral brief does not default to poster-acid (${neutral.theme})`,
      neutral.theme !== 'poster-acid',
    )
    // And with no audience the first three neutral picks are a spread, not one theme.
    const spread = new Set()
    for (let i = 0; i < 3; i++) spread.add(plan.pickTheme({ brief: NEUTRAL_BRIEF }, { cwd: tmpCwd(), dataRoot: root }).theme)
    check(`neutral brief spreads over sessions (${[...spread].join(', ')})`, spread.size === 3)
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
