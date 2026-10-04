#!/usr/bin/env node
/**
 * deck/emphasis selfcheck — run:
 *   node apps/desktop/src/main/tools/deck/emphasis.selfcheck.mjs
 *
 * Locks the L5 narrative-emphasis contract on top of the real repo catalog:
 *   - EMPHASES = the four frozen ids; EMPHASIS_SEMANTIC_BOOST keys match
 *   - every emphasis still yields a legal plan (>= 6 families, no repeats,
 *     no adjacent repeat, cover first / closing last)
 *   - `data` leads more data-class families than `story`
 *   - `process` leads more process-class families than `story`
 *   - emphasis=undefined is byte-for-byte the no-emphasis plan (determinism)
 *   - the four emphases do not all produce the same sequence
 *
 * Plain node ESM; TS is loaded through the same resolve hook other deck
 * selfchecks use. No Electron, no network — but the real catalog/FAMILIES.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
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
  const d = mkdtempSync(joinPath(tmpdir(), 'fatiao-deck-emphasis-'))
  dirs.push(d)
  return d
}

const DENSITY = new Map(catalog.FAMILIES.map((f) => [f.slug, f.density]))
const SLUGS = new Set(catalog.FAMILIES.map((f) => f.slug))

function hasAdjacentRepeat(entries) {
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].family === entries[i - 1].family) return true
  }
  return false
}
function adjacentDensityDiffer(entries) {
  for (let i = 1; i < entries.length; i++) {
    if (DENSITY.get(entries[i - 1].family) === DENSITY.get(entries[i].family)) return false
  }
  return true
}
function planFor(emphasis) {
  const input = { brief: 'Q3 产品复盘' }
  if (emphasis !== undefined) input.emphasis = emphasis
  return plan.planPages(input, { cwd: tmpCwd() })
}
const sig = (entries) => entries.map((p) => p.family).join('|')
const countIn = (entries, families) => entries.filter((p) => families.includes(p.family)).length

// The acceptance lists from the L5 contract.
const DATA_FAMILIES = ['chart-trend', 'chart-bars', 'table-sparse', 'table', 'kpi-row', 'hero-number', 'matrix-2x2']
const PROCESS_FAMILIES = ['steps-vertical', 'process-steps', 'flow-pipeline', 'timeline-vertical', 'timeline-h', 'gantt', 'roadmap']

try {
  // ---- the emphasis catalog itself ------------------------------------
  check('EMPHASES is the frozen four', JSON.stringify(plan.EMPHASES) === JSON.stringify(['data', 'story', 'process', 'compare']))
  const boost = plan.EMPHASIS_SEMANTIC_BOOST
  check('boost table covers exactly the four emphases', JSON.stringify(Object.keys(boost).sort()) === JSON.stringify([...plan.EMPHASES].sort()))
  check(
    'boost data leads with data/number/table/matrix',
    JSON.stringify(boost.data) === JSON.stringify(['data', 'number', 'table', 'matrix']),
  )
  check('boost story leads with quote/gallery/diagram', JSON.stringify(boost.story) === JSON.stringify(['quote', 'gallery', 'diagram']))
  check(
    'boost process leads with process/timeline/checklist',
    JSON.stringify(boost.process) === JSON.stringify(['process', 'timeline', 'checklist']),
  )
  check(
    'boost compare leads with comparison/matrix/table',
    JSON.stringify(boost.compare) === JSON.stringify(['comparison', 'matrix', 'table']),
  )
  check('boost buckets are non-empty strings', plan.EMPHASES.every((e) => Array.isArray(boost[e]) && boost[e].length > 0))

  // ---- ① every emphasis yields a legal plan ---------------------------
  const plans = new Map()
  for (const e of plan.EMPHASES) {
    const p = planFor(e)
    plans.set(e, p)
    check(`emphasis ${e}: plan exists`, Array.isArray(p) && p.length === 8)
    check(`emphasis ${e}: page 1 role is cover`, p[0].role === 'cover')
    check(`emphasis ${e}: last page role is closing`, p[p.length - 1].role === 'closing')
    check(`emphasis ${e}: middle pages role is body`, p.slice(1, -1).every((x) => x.role === 'body'))
    check(`emphasis ${e}: all families are catalog slugs`, p.every((x) => SLUGS.has(x.family)))
    check(`emphasis ${e}: >= 6 distinct families`, new Set(p.map((x) => x.family)).size >= 6)
    check(`emphasis ${e}: no family repeats in one plan`, new Set(p.map((x) => x.family)).size === p.length)
    check(`emphasis ${e}: no adjacent repeat`, !hasAdjacentRepeat(p))
    check(`emphasis ${e}: adjacent density differs`, adjacentDensityDiffer(p))
  }

  // ---- ② data plan leads more data-class families than story ----------
  const dataPlan = plans.get('data')
  const storyPlan = plans.get('story')
  const dataInData = countIn(dataPlan, DATA_FAMILIES)
  const dataInStory = countIn(storyPlan, DATA_FAMILIES)
  console.log(`      data-class families: data=${dataInData} story=${dataInStory} (data=${sig(dataPlan)}) (story=${sig(storyPlan)})`)
  check('data plan has more data-class families than story plan', dataInData > dataInStory)

  // ---- ③ process plan leads more process-class families than story ----
  const processPlan = plans.get('process')
  const procInProcess = countIn(processPlan, PROCESS_FAMILIES)
  const procInStory = countIn(storyPlan, PROCESS_FAMILIES)
  console.log(`      process-class families: process=${procInProcess} story=${procInStory} (process=${sig(processPlan)})`)
  check('process plan has more process-class families than story plan', procInProcess > procInStory)

  // ---- ④ emphasis=undefined === no emphasis (deterministic) -----------
  const withUndefined = planFor(undefined)
  const withoutKeyInput = { brief: 'Q3 产品复盘' }
  const withoutKey = plan.planPages(withoutKeyInput, { cwd: tmpCwd() })
  check('emphasis=undefined matches no-emphasis (same fresh cwd state)', sig(withUndefined) === sig(withoutKey))
  check('emphasis=undefined plan is still legal', new Set(withUndefined.map((x) => x.family)).size >= 6)

  // ---- ⑤ the four emphases are not all identical ----------------------
  const sigs = plan.EMPHASES.map((e) => sig(plans.get(e)))
  check('the four emphases are not pairwise identical', new Set(sigs).size >= 2)
  console.log(`      sequences: ${plan.EMPHASES.map((e, i) => `${e}=${sigs[i]}`).join(' ; ')}`)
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
  console.log(`\nemphasis.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('\nemphasis.selfcheck: all passed')
