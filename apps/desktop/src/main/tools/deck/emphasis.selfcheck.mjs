#!/usr/bin/env node
/**
 * deck/emphasis selfcheck — run:
 *   node apps/desktop/src/main/tools/deck/emphasis.selfcheck.mjs
 *
 * Locks the narrative-emphasis contract on top of the real repo catalog after the
 * Wave-B change: emphasis never selects a family anymore, it only biases the
 * per-page hint.
 *   - EMPHASES = the four frozen ids; EMPHASIS_SEMANTIC_BOOST keys match
 *   - every emphasis yields a legal skeleton (fixed roles, family '', kind + hint)
 *   - each emphasis names its own buckets in the body hints
 *   - emphasis=undefined is byte-for-byte the no-emphasis skeleton (determinism)
 *   - the four emphases are not all identical
 *
 * Plain node ESM; TS is loaded through the same resolve hook other deck
 * selfchecks use. No Electron, no network — but the real catalog.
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

function planFor(emphasis) {
  const input = { brief: 'Q3 产品复盘' }
  if (emphasis !== undefined) input.emphasis = emphasis
  return plan.planPages(input, { cwd: tmpCwd() })
}
const sig = (entries) => entries.map((p) => `${p.role}:${p.kind}:${p.hint}`).join('|')

try {
  check('EMPHASES is the frozen four', JSON.stringify(plan.EMPHASES) === JSON.stringify(['data', 'story', 'process', 'compare']))
  const boost = plan.EMPHASIS_SEMANTIC_BOOST
  check('boost table covers exactly the four emphases', JSON.stringify(Object.keys(boost).sort()) === JSON.stringify([...plan.EMPHASES].sort()))
  check('boost data leads with data/number/table/matrix', JSON.stringify(boost.data) === JSON.stringify(['data', 'number', 'table', 'matrix']))
  check('boost story leads with quote/gallery/diagram', JSON.stringify(boost.story) === JSON.stringify(['quote', 'gallery', 'diagram']))
  check('boost process leads with process/timeline/checklist', JSON.stringify(boost.process) === JSON.stringify(['process', 'timeline', 'checklist']))
  check('boost compare leads with comparison/matrix/table', JSON.stringify(boost.compare) === JSON.stringify(['comparison', 'matrix', 'table']))
  check('boost buckets are non-empty strings', plan.EMPHASES.every((e) => Array.isArray(boost[e]) && boost[e].length > 0))

  // ---- ① every emphasis yields a legal skeleton -------------------------
  const plans = new Map()
  for (const e of plan.EMPHASES) {
    const p = planFor(e)
    plans.set(e, p)
    check(`emphasis ${e}: skeleton exists`, Array.isArray(p) && p.length === 8)
    check(`emphasis ${e}: page 1 role is cover`, p[0].role === 'cover')
    check(`emphasis ${e}: last page role is closing`, p[p.length - 1].role === 'closing')
    check(`emphasis ${e}: middle pages role is body`, p.slice(1, -1).every((x) => x.role === 'body'))
    check(`emphasis ${e}: family is always '' (no host selection)`, p.every((x) => x.family === ''))
    check(`emphasis ${e}: every page has a kind`, p.every((x) => typeof x.kind === 'string' && x.kind.length > 0))
    check(`emphasis ${e}: every page has a hint`, p.every((x) => typeof x.hint === 'string' && x.hint.length > 10))
  }

  // ---- ② each emphasis names its own buckets in the body hints ----------
  const hintHas = (entries, buckets) => entries.slice(1, -1).every((p) => buckets.every((b) => p.hint.includes(b)))
  for (const e of plan.EMPHASES) {
    check(`emphasis ${e}: body hints name the ${e} buckets`, hintHas(plans.get(e), boost[e]))
  }
  check('data and story hints differ', sig(plans.get('data')) !== sig(plans.get('story')))
  check('process and story hints differ', sig(plans.get('process')) !== sig(plans.get('story')))
  check('compare and story hints differ', sig(plans.get('compare')) !== sig(plans.get('story')))

  // ---- ③ emphasis=undefined === no emphasis (deterministic) ------------
  const withUndefined = planFor(undefined)
  const withoutKey = plan.planPages({ brief: 'Q3 产品复盘' }, { cwd: tmpCwd() })
  check('emphasis=undefined matches no-emphasis (pure function)', sig(withUndefined) === sig(withoutKey))
  check('emphasis=undefined leaves no emphasis clause', withUndefined.slice(1, -1).every((p) => !p.hint.includes('narrative emphasis')))

  // ---- ④ the four emphases are not all identical ----------------------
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
