#!/usr/bin/env node
/**
 * runModelPick.selfcheck.mjs — run:
 *   node apps/desktop/src/main/agent/runModelPick.selfcheck.mjs
 *
 * Locks the "which model does agent:run use when the caller sent no override"
 * seam. The bug this pins: the resolver jumped from `lastModel` straight to
 * `runnable[0]`, so a fresh install (seeded `llmModel`, `lastModel` null) ran the
 * catalog head — `auto` — and then PERSISTED it as `lastModel`, freezing every
 * later run there. `settings.llmModel` (设置 → 模型 default) was dead code.
 *
 *   ① ORDER — lastModel → settings pair → catalog head, first runnable wins.
 *   ② INVENTED — a candidate identical to the pair the caller would auto-fill
 *      carries no user intent and never outranks the configured default.
 *   ③ GUARDS — unset/blank/malformed/non-runnable candidates are skipped;
 *      garbage input never throws and never invents a pair.
 *   ④ WIRING — agentIpc persists a choice ONLY when it was not the invented head.
 *
 * Reverse-verification (each mutation run once, expected to FAIL, then restored):
 *   · dropping the `invented` skip reddens "the invented head does not outrank
 *     the configured default";
 *   · dropping `settingsPair(s)` from the candidate list reddens both ORDER
 *     checks that need the settings default.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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

const { pickRunModel, settingsPair } = await import('./runModelPick.ts')

const here = dirname(fileURLToPath(import.meta.url))
const ipcSrc = readFileSync(join(here, '../agentIpc.ts'), 'utf8')

let checks = 0
let failed = 0
const check = (name, cond) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failed += 1
  }
}

const pair = (providerId, modelId) => ({ providerId, modelId })
// A provider-pack catalog, verbatim order: `auto` is the head.
const RUNNABLE = [
  pair('plugin_demo', 'auto'),
  pair('plugin_demo', 'muse-spark-1.3-contributor'),
  pair('plugin_demo', 'mimo-v2.6-flash'),
]
const HEAD = RUNNABLE[0]
const CONFIGURED = pair('plugin_demo', 'mimo-v2.6-flash')

// ════════════════════════════════════════════════════════════════════════════
// ① ORDER
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ① order ──')

check('lastModel wins over the configured default', pickRunModel([pair('plugin_demo', 'muse-spark-1.3-contributor'), CONFIGURED], RUNNABLE)?.modelId === 'muse-spark-1.3-contributor')
check('the configured default is used when lastModel is null', pickRunModel([null, CONFIGURED], RUNNABLE)?.modelId === 'mimo-v2.6-flash')
check('no candidate → null (the caller applies its own head fallback)', pickRunModel([null, null], RUNNABLE) === null)
check('a stale lastModel falls through to the configured default', pickRunModel([pair('plugin_demo', 'gone'), CONFIGURED], RUNNABLE)?.modelId === 'mimo-v2.6-flash')
check('the answer does not depend on the runnable order', pickRunModel([null, CONFIGURED], [...RUNNABLE].reverse())?.modelId === 'mimo-v2.6-flash')

// ════════════════════════════════════════════════════════════════════════════
// ② INVENTED HEAD — the regression this whole module exists for
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ② invented head ──')

check(
  'the invented head does not outrank the configured default',
  pickRunModel([HEAD, CONFIGURED], RUNNABLE, { invented: HEAD })?.modelId === 'mimo-v2.6-flash',
)
check(
  '…and the old resolver shape really would have picked the head (control)',
  pickRunModel([HEAD], RUNNABLE)?.modelId === 'auto',
)
check(
  'a head the user explicitly RE-chose still wins (only the invented value is skipped)',
  pickRunModel([HEAD], RUNNABLE, { invented: CONFIGURED })?.modelId === 'auto',
)
check(
  'inventing nothing changes nothing',
  pickRunModel([HEAD, CONFIGURED], RUNNABLE, { invented: null })?.modelId === 'auto',
)
check(
  'nothing but the invented head → null, so the caller keeps its fallback',
  pickRunModel([HEAD], RUNNABLE, { invented: HEAD }) === null,
)
check(
  'explicit sessionModelOverride equal to the invented head wins over bot default and lastModel',
  pickRunModel(
    [HEAD, pair('plugin_demo', 'muse-spark-1.3-contributor'), CONFIGURED, CONFIGURED],
    RUNNABLE,
    { invented: HEAD, explicitCount: 2 },
  )?.modelId === 'auto',
)
check(
  'explicit botDefaultModel equal to the invented head wins over lastModel and settingsPair',
  pickRunModel(
    [null, HEAD, CONFIGURED, pair('plugin_demo', 'muse-spark-1.3-contributor')],
    RUNNABLE,
    { invented: HEAD, explicitCount: 2 },
  )?.modelId === 'auto',
)
check(
  'remembered fallback candidates are still filtered against the invented head',
  pickRunModel([null, null, HEAD, CONFIGURED], RUNNABLE, { invented: HEAD, explicitCount: 2 })?.modelId ===
    'mimo-v2.6-flash',
)

// ════════════════════════════════════════════════════════════════════════════
// ③ GUARDS — never throw, never invent
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ③ guards ──')

check('null half → skipped', settingsPair({ llmProvider: 'plugin_demo', llmModel: null }) === null)
check('blank half → skipped', settingsPair({ llmProvider: '', llmModel: 'mimo-v2.6-flash' }) === null)
check('whitespace-only half → skipped', settingsPair({ llmProvider: '  ', llmModel: 'x' }) === null)
check('both halves → the pair', JSON.stringify(settingsPair({ llmProvider: 'plugin_demo', llmModel: 'mimo-v2.6-flash' })) === JSON.stringify(CONFIGURED))
check('settings missing entirely → null', settingsPair(undefined) === null && settingsPair({}) === null)
check('a non-runnable candidate is never returned', pickRunModel([pair('plugin_demo', 'nope')], RUNNABLE) === null)
check('a candidate with a non-string id is skipped', pickRunModel([{ providerId: 1, modelId: 'auto' }, CONFIGURED], RUNNABLE)?.modelId === 'mimo-v2.6-flash')
check('candidates = null → null', pickRunModel(null, RUNNABLE) === null)
check('runnable = null → null', pickRunModel([CONFIGURED], null) === null)
check('runnable = {} (not an array) → null', pickRunModel([CONFIGURED], {}) === null)
check('never throws on hostile input', (() => {
  try {
    pickRunModel([null, 4, 'x', undefined, CONFIGURED], RUNNABLE)
    settingsPair({ llmProvider: 7, llmModel: [] })
    return true
  } catch {
    return false
  }
})())

// ════════════════════════════════════════════════════════════════════════════
// ④ WIRING — the seat persists only a real choice
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ④ wiring (agentIpc) ──')

check('agentIpc calls the shared selector with explicit candidates protected',
  ipcSrc.includes('const explicitCandidates = [sessionModelOverride, botDefaultModel]') &&
  ipcSrc.includes('[...explicitCandidates, s.lastModel, settingsPair(s)]') &&
  ipcSrc.includes('invented: inventedHead ?? null') &&
  ipcSrc.includes('explicitCount: explicitCandidates.length'))
check('…and still falls back to the catalog head for the RUN itself', ipcSrc.includes('inventedHead = runnable.length > 0 ? runnable[0] : undefined'))
check('the head is flagged as invented only when no explicit candidate matched',
  ipcSrc.includes('let explicitChosen = false') &&
  ipcSrc.includes('explicitChosen = explicitCandidates.some(') &&
  ipcSrc.includes('inventedByUs = !!effectiveOverride && effectiveOverride === inventedHead && !explicitChosen'))
check('explicit composer model persists even when it equals catalog head', ipcSrc.includes('if (effectiveOverride && (explicitOverride || !inventedByUs)) {'))
check('caller-less catalog head remains protected from persistence', ipcSrc.includes('const explicitOverride = !!effectiveOverride') && ipcSrc.includes('(explicitOverride || !inventedByUs)'))
check('the module is side-effect free (no I/O, clock or randomness)', !/\bawait\b|readFileSync|node:fs|Date\.now|Math\.random|new Date/.test(readFileSync(join(here, 'runModelPick.ts'), 'utf8')))

console.log(
  failed === 0
    ? `\nPASS: ${checks} assertions — settings.llmModel outranks the invented catalog head, and the head is never persisted as a choice.`
    : `\nFAIL: ${failed} of ${checks} invariant(s) broken.`,
)
process.exit(failed === 0 ? 0 : 1)
