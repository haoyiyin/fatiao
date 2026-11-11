#!/usr/bin/env node
/**
 * thinkingLevel selfcheck — issue #238 Lane A gate.
 *
 *   node apps/desktop/src/main/agent/thinkingLevel.selfcheck.mjs
 *
 * What this pins (each line cites the source of truth it is pinning):
 *
 *  A. FROZEN product contract — exactly four levels, exact order, exact labels,
 *     default `medium`, and the downward chain `ultra > high > medium > low`.
 *  B. External value handling — every non-member (including `xhigh`/`max`/
 *     `minimal`/`off`/case variants/whitespace/objects) is REJECTED, and a
 *     missing stored value is the ONLY thing that becomes `medium`.
 *  C. `modelKey` collision safety — `${providerId}::${modelId}` with per-part
 *     escaping. The naive join really does collide (asserted), and our join is
 *     proven injective over an adversarial corpus + reverses exactly.
 *  D. Capability mapping on synthetic models covering every real capability
 *     shape pi can express, including the hostile ones (`['high']` only,
 *     `['low','high']`, `['max']` only). The rule is: `low` maps to the
 *     model's LOWEST usable level, `ultra` to its HIGHEST, `medium`/`high`
 *     resolve DOWNWARD (clamping up to the floor only when nothing below
 *     exists). `off` is a no-reasoning state, never an emitted level; only
 *     models with no reasoning capability send no override at all.
 *  E. Differential + invariant sweep over the ENTIRE installed pi-ai catalog
 *     (every builtin model × all four levels):
 *       · our resolution equals an independently written oracle,
 *       · every emitted level is in pi's own `getSupportedThinkingLevels()`,
 *         which makes pi's internal `clampThinkingLevel()` an identity,
 *       · `low` lands on that model's floor and `ultra` on its ceiling,
 *       · `medium`/`high` never land above their own target unless the
 *         model's floor is already above it (the only legal up-clamp),
 *       · a reasoning-capable model only resolves to null when it declares no
 *         positive level at all,
 *       · `{reasoning}` is the only key emitted — no product label ever
 *         reaches a request.
 *  F. Real pi-ai anchors: models that actually exist in the pinned catalog
 *     where pi's own clamp WOULD upgrade, proven against pi's live function.
 *  G. Source pins on the installed pi-ai: per-api request translation lives in
 *     pi (`reasoning_effort`, `thinking.budget_tokens`, `thinkingConfig`,
 *     `reasoning:{effort}`, …), so this module must not hand-build wire fields.
 *  H. Mutation guards on the resolver source: the pure source guard (downward
 *     loop, floor clamp, `ultra` → ceiling, `off` out of the ladder) is green on
 *     today's file and RED on broken copies, and every mutation asserts the
 *     text really changed before the guard sees it.
 *
 * Requires the repo's installed deps (`@earendil-works/pi-ai@0.80.10`, pinned in
 * apps/desktop/package.json). Missing deps is a hard failure, not a skip: the
 * capability contract is the whole point of this gate.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

const tl = await import('./thinkingLevel.ts')

let failed = 0
let skipped = 0
function ok(label, cond, detail = '') {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}${detail ? ' — ' + detail : ''}`)
  }
}
function skip(label, why) {
  skipped++
  console.log(`SKIP  ${label} — ${why}`)
}

// ── deps: the capability sections need the installed pinned pi-ai ────────────
// The contract sections (A–D) are dependency-free and always run; the capability
// parity sections (E–G) need the installed package and fail loudly without it.
let pi
let builtin
let depError = null
try {
  pi = await import('@earendil-works/pi-ai')
  builtin = await import('@earendil-works/pi-ai/providers/all')
} catch (e) {
  depError = e
}

// ─── A. frozen product contract ──────────────────────────────────────────────

ok('levels are exactly low/medium/high/ultra', JSON.stringify(tl.THINKING_LEVELS) === '["low","medium","high","ultra"]', JSON.stringify(tl.THINKING_LEVELS))
ok('levels array is frozen', Object.isFrozen(tl.THINKING_LEVELS))
ok('default level is medium', tl.DEFAULT_THINKING_LEVEL === 'medium', String(tl.DEFAULT_THINKING_LEVEL))
ok('default level is a member', tl.THINKING_LEVELS.includes(tl.DEFAULT_THINKING_LEVEL))
ok(
  'labels are exactly 低/中/高/极致',
  JSON.stringify(tl.THINKING_LEVEL_LABELS) === JSON.stringify({ low: '低', medium: '中', high: '高', ultra: '极致' }),
  JSON.stringify(tl.THINKING_LEVEL_LABELS),
)
ok('labels cover exactly the four levels', Object.keys(tl.THINKING_LEVEL_LABELS).join(',') === tl.THINKING_LEVELS.join(','))
ok(
  'ranks are 0..3 in product order',
  tl.THINKING_LEVELS.map((l) => tl.thinkingLevelRank(l)).join(',') === '0,1,2,3',
  tl.THINKING_LEVELS.map((l) => tl.thinkingLevelRank(l)).join(','),
)
ok('nextLower: ultra→high', tl.nextLowerThinkingLevel('ultra') === 'high')
ok('nextLower: high→medium', tl.nextLowerThinkingLevel('high') === 'medium')
ok('nextLower: medium→low', tl.nextLowerThinkingLevel('medium') === 'low')
ok('nextLower: low→null (low stays low)', tl.nextLowerThinkingLevel('low') === null)

// ─── B. external value rejection ─────────────────────────────────────────────

const VALID = ['low', 'medium', 'high', 'ultra']
ok('isThinkingLevel accepts exactly the four', VALID.every((v) => tl.isThinkingLevel(v)))
const INVALID = [
  'minimal', 'xhigh', 'max', 'off', 'none', 'LOW', 'Low', ' medium', 'medium ', '', ' ', 'ultra\n',
  null, undefined, 0, 1, true, false, {}, [], ['medium'], { level: 'medium' }, Symbol.iterator,
]
const acceptedInvalid = INVALID.filter((v) => tl.isThinkingLevel(v) || tl.parseThinkingLevel(v) !== null)
ok('every non-member is rejected', acceptedInvalid.length === 0, acceptedInvalid.map((v) => String(v)).join('|'))
ok('parseThinkingLevel("xhigh") is rejected (pi level, not product level)', tl.parseThinkingLevel('xhigh') === null)
ok('thinkingLevelOrDefault(missing) is medium', tl.thinkingLevelOrDefault(undefined) === 'medium')
ok('thinkingLevelOrDefault(null) is medium', tl.thinkingLevelOrDefault(null) === 'medium')
ok('thinkingLevelOrDefault("") is medium', tl.thinkingLevelOrDefault('') === 'medium')
ok('thinkingLevelOrDefault valid value is itself', tl.thinkingLevelOrDefault('ultra') === 'ultra')
ok('thinkingLevelOrDefault invalid value is REJECTED (not coerced)', tl.thinkingLevelOrDefault('max') === null && tl.thinkingLevelOrDefault('中') === null)

// ─── C. modelKey collision safety ────────────────────────────────────────────

ok('modelKey uses the frozen separator', tl.MODEL_KEY_SEPARATOR === '::')
ok('modelKey emits the plain form for plain ids', tl.modelKey('anthropic', 'claude-opus-4-5') === 'anthropic::claude-opus-4-5', tl.modelKey('anthropic', 'claude-opus-4-5'))
ok('modelKey escapes ":" inside a part', tl.modelKey('amazon-bedrock', 'amazon.nova-2-lite-v1:0') === 'amazon-bedrock::amazon.nova-2-lite-v1%3A0', tl.modelKey('amazon-bedrock', 'amazon.nova-2-lite-v1:0'))

// the naive join really is ambiguous — this is why escaping is mandatory
const NAIVE = (p, m) => `${p}::${m}`
ok(
  'negative control: the naive join collides',
  NAIVE('a::b', 'c') === NAIVE('a', 'b::c') && NAIVE('a::b', 'c') === 'a::b::c',
  NAIVE('a::b', 'c'),
)
ok('ours does not collide on that pair', tl.modelKey('a::b', 'c') !== tl.modelKey('a', 'b::c'), `${tl.modelKey('a::b', 'c')} vs ${tl.modelKey('a', 'b::c')}`)

const ADVERSARIAL = [
  ['a', 'b'], ['a::b', 'c'], ['a', 'b::c'], ['a:', ':b'], ['a::', '::b'], ['a%3Ab', 'c'], ['a', 'b%3Ac'],
  ['a%', '%b'], ['%25', '%3A'], ['%%', '%%'], ['x:y:z', 'w'], ['x', 'y:z:w'], ['::', '::'], [':', ':'],
  ['anthropic', 'claude-opus-4-5'], ['amazon-bedrock', 'amazon.nova-2-lite-v1:0'], ['custom_x', 'm/with:colon'],
  ['plugin_p', 'q::r'], ['中', '文:型'], ['openrouter', 'anthropic/claude-3.5:beta'],
]
const keys = ADVERSARIAL.map(([p, m]) => tl.modelKey(p, m))
ok('adversarial corpus has no duplicate key', new Set(keys).size === keys.length, `${new Set(keys).size}/${keys.length}`)
const roundTrip = ADVERSARIAL.filter(([p, m], i) => {
  const back = tl.parseModelKey(keys[i])
  return !back || back.providerId !== p || back.modelId !== m
})
ok('every generated key parses back to its exact pair', roundTrip.length === 0, JSON.stringify(roundTrip))
ok('key contains exactly one separator', keys.every((k) => k.split('::').length === 2))
ok('parseModelKey rejects a missing separator', tl.parseModelKey('anthropic') === null)
ok('parseModelKey rejects an empty model part', tl.parseModelKey('anthropic::') === null)
ok('parseModelKey rejects an empty provider part', tl.parseModelKey('::claude') === null)
ok('parseModelKey rejects a raw % escape', tl.parseModelKey('a%zz::b') === null)
ok('parseModelKey rejects non-strings', tl.parseModelKey(undefined) === null && tl.parseModelKey(42) === null)
ok('modelKey rejects empty ids', (() => { try { tl.modelKey('', 'm'); return false } catch { return true } })())
ok('modelKey rejects non-string ids', (() => { try { tl.modelKey('p', null); return false } catch { return true } })())

// ─── D. capability mapping on synthetic models ───────────────────────────────

const PI_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const TARGET = { low: 'low', medium: 'medium', high: 'high', ultra: 'max' }
const rank = (level) => (level === null || level === undefined ? -1 : PI_LADDER.indexOf(level))
/** `off` is not a level: it only ever appears as the whole supported set. */
const floorOf = (supported) => PI_LADDER.filter((l) => supported.includes(l))[0] ?? null
const ceilingOf = (supported) => PI_LADDER.filter((l) => supported.includes(l)).at(-1) ?? null

/**
 * Independent oracle, written from the product rule rather than from the
 * resolver: no positive level means null; otherwise `low` clamps to the floor,
 * `ultra` to the ceiling, and `medium`/`high` resolve downward, falling back to
 * the floor only when the model has nothing below the target.
 */
function oracle(supported, requested) {
  const positive = PI_LADDER.filter((l) => supported.includes(l))
  if (positive.length === 0) return null
  if (requested === 'low') return positive[0]
  if (requested === 'ultra') return positive.at(-1)
  for (let i = rank(TARGET[requested]); i >= 0; i--) if (positive.includes(PI_LADDER[i])) return PI_LADDER[i]
  return positive[0]
}

const fixtures = [
  { name: 'reasoning:false', model: { reasoning: false }, supported: ['off'] },
  { name: 'reasoning absent (unknown capability)', model: {}, supported: ['off'] },
  { name: 'null model', model: null, supported: ['off'] },
  { name: 'reasoning, no map', model: { reasoning: true }, supported: ['off', 'minimal', 'low', 'medium', 'high'] },
  { name: 'map declares max only', model: { reasoning: true, thinkingLevelMap: { max: 'max' } }, supported: ['off', 'minimal', 'low', 'medium', 'high', 'max'] },
  { name: 'map declares xhigh only', model: { reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } }, supported: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
  { name: 'map declares xhigh+max', model: { reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }, supported: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  { name: 'off unsupported', model: { reasoning: true, thinkingLevelMap: { off: null } }, supported: ['minimal', 'low', 'medium', 'high'] },
  { name: 'only high', model: { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null } }, supported: ['high'] },
  { name: 'only max', model: { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, max: 'max' } }, supported: ['max'] },
  { name: 'low+high (no medium)', model: { reasoning: true, thinkingLevelMap: { medium: null } }, supported: ['off', 'minimal', 'low', 'high'] },
  { name: 'minimal+high (no low/medium)', model: { reasoning: true, thinkingLevelMap: { low: null, medium: null } }, supported: ['off', 'minimal', 'high'] },
]

for (const f of fixtures) {
  const gotSupported = tl.supportedPiThinkingLevels(f.model)
  ok(`[${f.name}] supported set matches pi's rule`, gotSupported.join(',') === f.supported.join(','), gotSupported.join(','))
  const mismatches = []
  const floor = floorOf(f.supported)
  const ceiling = ceilingOf(f.supported)
  const prank = (level) => (level === null ? -1 : VALID.indexOf(level))
  for (const level of VALID) {
    const want = oracle(f.supported, level)
    const r = tl.resolveThinking(f.model, level)
    if (r.reasoning !== want) mismatches.push(`${level}: got ${r.reasoning} want ${want}`)
    if ((r.patch === null ? null : r.patch.reasoning) !== want) mismatches.push(`${level}: patch mismatch`)
    if (want !== null && !f.supported.includes(want)) mismatches.push(`${level}: unsupported ${want}`)
    if (level === 'low' && want !== floor) mismatches.push(`low: want floor ${floor}, got ${want}`)
    if (level === 'ultra' && want !== ceiling) mismatches.push(`ultra: want ceiling ${ceiling}, got ${want}`)
    if (want !== null && (level === 'medium' || level === 'high') &&
      rank(want) > rank(TARGET[level]) && want !== floor) {
      mismatches.push(`${level}: illegal upgrade to ${want}`)
    }
    if (r.effective !== null && (r.clamped === 'none') !== (r.effective === level)) {
      mismatches.push(`${level}: clamped=${r.clamped} but effective=${r.effective}`)
    }
    if ((r.clamped === 'down') !== (r.effective !== null && prank(r.effective) < prank(level))) {
      mismatches.push(`${level}: clamped=${r.clamped} direction is dishonest`)
    }
    if (r.downgraded !== (r.clamped === 'down')) mismatches.push(`${level}: downgraded=${r.downgraded}`)
  }
  ok(`[${f.name}] low→floor, ultra→ceiling, middle levels downward, all supported`, mismatches.length === 0, mismatches.join('; '))
}

// the exact chains the product spec spells out
{
  const noMax = { reasoning: true }
  const chained = (level) => tl.resolveThinking(noMax, level).reasoning
  ok('no xhigh/max support: ultra→high', chained('ultra') === 'high', String(chained('ultra')))
  ok('no xhigh/max support: high→high', chained('high') === 'high')
  ok('no xhigh/max support: medium→medium', chained('medium') === 'medium')
  ok('no xhigh/max support: low→minimal (the model floor)', chained('low') === 'minimal')
  ok('ultra on a plain model is flagged downgraded', tl.resolveThinking(noMax, 'ultra').downgraded === true)

  const xhighOnly = { reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } }
  ok('xhigh declared: ultra→xhigh (still product ultra)', tl.resolveThinking(xhighOnly, 'ultra').reasoning === 'xhigh')
  ok('xhigh declared: ultra is not flagged downgraded', tl.resolveThinking(xhighOnly, 'ultra').downgraded === false)
  const maxDeclared = { reasoning: true, thinkingLevelMap: { max: 'max' } }
  ok('max declared: ultra→max', tl.resolveThinking(maxDeclared, 'ultra').reasoning === 'max')
  ok('high never reaches max/xhigh', tl.resolveThinking(maxDeclared, 'high').reasoning === 'high')

  const onlyHigh = fixtures.find((f) => f.name === 'only high').model
  ok('only high: low→high (low means the model floor)', tl.resolveThinking(onlyHigh, 'low').reasoning === 'high')
  ok('only high: low is an up-clamp, not a downgrade', tl.resolveThinking(onlyHigh, 'low').clamped === 'up' && tl.resolveThinking(onlyHigh, 'low').downgraded === false)
  ok('only high: medium→high (floor clamp, nothing below)', tl.resolveThinking(onlyHigh, 'medium').reasoning === 'high')
  ok('only high: high→high', tl.resolveThinking(onlyHigh, 'high').reasoning === 'high')
  ok('only high: ultra→high (ceiling)', tl.resolveThinking(onlyHigh, 'ultra').reasoning === 'high')
  ok('only max: low→max (low means the model floor)', tl.resolveThinking(fixtures.find((f) => f.name === 'only max').model, 'low').reasoning === 'max')
  const offOnly = { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } }
  ok('a reasoning model that declares no positive level → null for every level',
    VALID.every((l) => tl.resolveThinking(offOnly, l).patch === null) && tl.supportedPiThinkingLevels(offOnly).length === 0)
  ok('reasoning:false → null for every level', VALID.every((l) => tl.resolveThinking({ reasoning: false }, l).patch === null))
  ok('reasoning:false → no UI levels', tl.supportedUiLevels({ reasoning: false }).length === 0)
  ok('reasoning:true → all four UI levels', tl.supportedUiLevels({ reasoning: true }).join(',') === VALID.join(','))
  ok('unsupported model: effective is null', tl.resolveThinking({ reasoning: false }, 'medium').effective === null)

  ok(
    'invalid level throws (external value rejected at the boundary)',
    (() => { try { tl.resolveThinking({ reasoning: true }, 'xhigh'); return false } catch (e) { return e instanceof TypeError } })(),
  )
  ok('determinism: same input → identical resolution', JSON.stringify(tl.resolveThinking(maxDeclared, 'ultra')) === JSON.stringify(tl.resolveThinking(maxDeclared, 'ultra')))
  ok('resolution does not mutate the model', (() => {
    const m = { reasoning: true, thinkingLevelMap: { max: 'max' } }
    const before = JSON.stringify(m)
    tl.resolveThinking(m, 'ultra')
    return JSON.stringify(m) === before
  })())
}

// ─── E. differential + invariants over the whole installed catalog ───────────

if (!pi || !builtin) {
  console.log(`FAIL  cannot import the pinned @earendil-works/pi-ai (${depError?.code ?? depError?.message})`)
  console.log('      run the repo install first: without it, capability parity is NOT verified')
  console.log(`thinkingLevel selfcheck: FAILED (` + failed + ' contract failures, missing dependency)')
  process.exit(1)
}

const providers = builtin.getBuiltinProviders()
const allModels = providers.flatMap((p) => builtin.getBuiltinModels(p))
const shapeCounts = new Map()
let reasoningModels = 0
let mappedModels = 0
let resolutions = 0
const sweep = { unsupported: [], illegalUp: [], floor: [], ceiling: [], idle: [], clampChanged: [], oracle: [], patched: [], capability: [] }
const patches = new Set()

for (const model of allModels) {
  const supported = pi.getSupportedThinkingLevels(model)
  // the local mirror of pi's capability rule must equal pi's own function, model by model
  const mirrored = tl.supportedPiThinkingLevels(model)
  if (mirrored.join(',') !== supported.join(',')) {
    sweep.capability.push(`${model.provider}/${model.id}: ours=[${mirrored.join(',')}] pi=[${supported.join(',')}]`)
  }
  shapeCounts.set(supported.join(','), (shapeCounts.get(supported.join(',')) ?? 0) + 1)
  if (model.reasoning) reasoningModels++
  if (model.thinkingLevelMap) mappedModels++
  for (const level of VALID) {
    resolutions++
    const r = tl.resolveThinking(model, level)
    const want = oracle(supported, level)
    if (r.reasoning !== want) sweep.oracle.push(`${model.provider}/${model.id} ${level}: got ${r.reasoning} want ${want}`)
    if (r.patch === null) {
      if (want !== null) sweep.unsupported.push(`${model.provider}/${model.id} ${level}`)
      if (want === null && supported.some((l) => l !== 'off')) sweep.idle.push(`${model.provider}/${model.id} ${level}`)
      continue
    }
    const emitted = r.patch.reasoning
    if (!supported.includes(emitted)) sweep.unsupported.push(`${model.provider}/${model.id} ${level} → ${emitted}`)
    const floor = floorOf(supported)
    const ceiling = ceilingOf(supported)
    if (level === 'low' && emitted !== floor) sweep.floor.push(`${model.provider}/${model.id} low → ${emitted} (floor ${floor})`)
    if (level === 'ultra' && emitted !== ceiling) sweep.ceiling.push(`${model.provider}/${model.id} ultra → ${emitted} (ceiling ${ceiling})`)
    if ((level === 'medium' || level === 'high') && rank(emitted) > rank(TARGET[level]) && emitted !== floor) {
      sweep.illegalUp.push(`${model.provider}/${model.id} ${level} → ${emitted}`)
    }
    // pi's own clamp must be a no-op on what we hand it
    if (pi.clampThinkingLevel(model, emitted) !== emitted) sweep.clampChanged.push(`${model.provider}/${model.id} ${emitted} → ${pi.clampThinkingLevel(model, emitted)}`)
    if (Object.keys(r.patch).join(',') !== 'reasoning') sweep.patched.push(`${model.provider}/${model.id} keys=${Object.keys(r.patch).join(',')}`)
    if (emitted === 'ultra' || emitted === 'off') sweep.patched.push(`${model.provider}/${model.id} product/off label leaked: ${emitted}`)
    patches.add(JSON.stringify(r.patch))
  }
}

console.log(
  `      catalog: ${providers.length} providers / ${allModels.length} models ` +
    `(${reasoningModels} reasoning, ${mappedModels} with thinkingLevelMap), ${resolutions} resolutions`,
)
console.log(`      distinct patches emitted: ${[...patches].sort().join(' ')}`)
console.log(
  `      capability shapes (top 6): ` +
    [...shapeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `[${k}]×${v}`).join(' '),
)
ok(`catalog models were enumerated`, allModels.length > 500, String(allModels.length))
ok(
  "the local capability mirror equals pi's getSupportedThinkingLevels() on every model",
  sweep.capability.length === 0,
  sweep.capability.slice(0, 3).join('; '),
)
ok('every resolution matches the independent oracle', sweep.oracle.length === 0, sweep.oracle.slice(0, 3).join('; '))
ok('no request ever carries a level the model does not support', sweep.unsupported.length === 0, sweep.unsupported.slice(0, 3).join('; '))
ok('low always resolves to the model floor', sweep.floor.length === 0, sweep.floor.slice(0, 3).join('; '))
ok('ultra always resolves to the model ceiling', sweep.ceiling.length === 0, sweep.ceiling.slice(0, 3).join('; '))
ok('medium/high never land above their target unless clamped to the floor', sweep.illegalUp.length === 0, sweep.illegalUp.slice(0, 3).join('; '))
ok('a reasoning model only resolves to null when it has no positive level', sweep.idle.length === 0, sweep.idle.slice(0, 3).join('; '))
ok("pi's own clampThinkingLevel() is an identity on every emitted level", sweep.clampChanged.length === 0, sweep.clampChanged.slice(0, 3).join('; '))
ok('the patch carries only {reasoning} and no product label', sweep.patched.length === 0, sweep.patched.slice(0, 3).join('; '))

// ─── F. real anchors: cases where pi's own clamp would UPGRADE ───────────────

const findModel = (pred) => allModels.find((m) => pred(pi.getSupportedThinkingLevels(m)))
const noThinking = findModel((s) => s.join(',') === 'off')
const onlyHigh = findModel((s) => s.join(',') === 'high')
const noMedium = findModel((s) => s.includes('low') && s.includes('high') && !s.includes('medium'))
const withMax = findModel((s) => s.includes('max') && !s.includes('xhigh') && s.includes('high'))
const plainReasoning = findModel((s) => s.join(',') === 'off,minimal,low,medium,high')

function anchor(label, model, requested, expectReasoning) {
  if (!model) return skip(label, 'no model with that capability shape in this catalog')
  const r = tl.resolveThinking(model, requested)
  ok(`${label} [${model.provider}/${model.id}]`, r.reasoning === expectReasoning, `got ${r.reasoning} want ${expectReasoning}`)
}

anchor('no thinking knob → null', noThinking, 'medium', null)
anchor('plain reasoning model: ultra downgrades to high', plainReasoning, 'ultra', 'high')
anchor('max-declaring model: ultra reaches max', withMax, 'ultra', 'max')
anchor('only-high model: low takes the floor', onlyHigh, 'low', 'high')

if (noMedium) {
  const clamped = pi.clampThinkingLevel(noMedium, 'medium')
  ok(
    `negative control: pi's clamp UPGRADES medium→${clamped} on ${noMedium.provider}/${noMedium.id}`,
    rank(clamped) > rank('medium'),
    `clamp(medium)=${clamped} supported=[${pi.getSupportedThinkingLevels(noMedium).join(',')}]`,
  )
  const ours = tl.resolveThinking(noMedium, 'medium')
  ok(
    `ours resolves middle levels DOWNWARD on ${noMedium.provider}/${noMedium.id} (medium→${ours.reasoning}, pi clamps to ${clamped})`,
    ours.reasoning === 'low',
    `ours=${JSON.stringify(ours.patch)} supported=[${pi.getSupportedThinkingLevels(noMedium).join(',')}]`,
  )
} else skip("pi's clamp upgrade negative control", 'no low+high model in this catalog')

if (onlyHigh) {
  const clamped = pi.clampThinkingLevel(onlyHigh, 'low')
  ok(
    `negative control: pi's clamp UPGRADES low→${clamped} on ${onlyHigh.provider}/${onlyHigh.id}`,
    rank(clamped) > rank('low'),
    `clamp(low)=${clamped}`,
  )
  ok(
    `ours likewise takes the floor for low on ${onlyHigh.provider}/${onlyHigh.id}`,
    tl.resolveThinking(onlyHigh, 'low').reasoning === 'high',
  )
}

// real models whose map makes a LOW pi level carry a HIGH-looking wire value
// (`low → "high"`). Ranking wire strings would invert the ladder; we never do.
const remapped = allModels.find(
  (m) => typeof m.thinkingLevelMap?.low === 'string' && m.thinkingLevelMap.low !== 'low',
)
if (remapped) {
  const r = tl.resolveThinking(remapped, 'low')
  const remappedFloor = floorOf(pi.getSupportedThinkingLevels(remapped))
  ok(
    `map values are passed through, never ranked [${remapped.provider}/${remapped.id}]: low→"${remapped.thinkingLevelMap.low}"`,
    r.reasoning === remappedFloor && r.patch?.reasoning === remappedFloor,
    `ours=${JSON.stringify(r.patch)} floor=${remappedFloor}`,
  )
  const diffEntries = allModels.reduce(
    (n, m) => n + Object.entries(m.thinkingLevelMap ?? {}).filter(([k, v]) => v && v !== k).length,
    0,
  )
  ok('catalog really contains non-identity map entries (reason to keep wire values opaque)', diffEntries > 0, String(diffEntries))
} else skip('non-identity thinkingLevelMap negative control', 'no such model in this catalog')

// ─── G. source pins: pi owns the provider-specific wire translation ──────────

const piDist = dirname(fileURLToPath(new URL(import.meta.resolve('@earendil-works/pi-ai'))))
const readPi = (rel) => readFileSync(join(piDist, rel), 'utf8')
const pins = [
  ['models.js', 'EXTENDED_THINKING_LEVELS', 'pi level vocabulary'],
  ['models.js', 'thinkingLevelMap?.[level]', 'per-level capability comes from the model declaration'],
  ['models.js', 'for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++)', "pi's clamp searches UPWARD first (why we never rely on it)"],
  ['api/openai-completions.js', 'params.reasoning_effort = model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort', 'openai-completions → reasoning_effort'],
  ['api/openai-completions.js', 'compat.thinkingFormat === "openrouter"', 'openrouter → reasoning:{effort}'],
  ['api/openai-completions.js', 'compat.thinkingFormat === "deepseek"', 'deepseek → thinking:{type}'],
  ['api/openai-completions.js', 'params.enable_thinking = !!options?.reasoningEffort', 'qwen → enable_thinking boolean'],
  ['api/openai-completions.js', 'compat.thinkingFormat === "string-thinking"', 'string-thinking → thinking: string'],
  ['api/openai-responses.js', 'params.reasoning = {', 'openai-responses → reasoning:{effort,summary}'],
  ['api/anthropic-messages.js', 'function mapThinkingLevelToEffort', 'anthropic adaptive → effort'],
  ['api/anthropic-messages.js', 'thinkingBudgetTokens: Math.min(adjusted.thinkingBudget', 'anthropic legacy → thinking.budget_tokens'],
  ['api/simple-options.js', 'minimal: 1024', 'pi token-budget table (token-based providers)'],
  ['api/google-generative-ai.js', 'budgetTokens: getGoogleBudget(googleModel, effort, options.thinkingBudgets)', 'google → thinkingConfig.thinkingBudget'],
  ['api/bedrock-converse-stream.js', 'thinkingBudgets: options.thinkingBudgets', 'bedrock → reasoning_config budget'],
  ['api/mistral-conversations.js', 'reasoningEffort:', 'mistral → reasoningEffort / prompt mode'],
  ['api/pi-messages.js', 'reasoning: options?.reasoning,', 'pi-messages passes reasoning through'],
]
for (const [file, needle, what] of pins) {
  let src = ''
  try { src = readPi(file) } catch (e) { ok(`source pin ${file}`, false, String(e?.message)) ; continue }
  ok(`source pin: ${what}`, src.includes(needle), `${file} missing ${JSON.stringify(needle)}`)
}
ok(
  'this module never names a provider wire field (translation stays in pi)',
  (() => {
    const src = readFileSync(join(here, 'thinkingLevel.ts'), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    return !/reasoning_effort|budget_tokens|thinkingConfig|enable_thinking|thinkingFormat/.test(code)
  })(),
)

// ─── H. mutation guards on the resolver source ───────────────────────────────

const resolverSrc = stripJsComments(readFileSync(join(here, 'thinkingLevel.ts'), 'utf8'))

function stripJsComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

/** Body of `function name(` — '' when absent. */
function bodyOf(src, name) {
  const match = new RegExp(`\\b(?:function|const)\\s+${name}\\b`).exec(src)
  if (!match) return ''
  const open = src.indexOf('{', match.index)
  if (open < 0) return ''
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1)
  }
  return ''
}

/**
 * Pure source guard for the clarified rule. Returns [] when every rule holds.
 * The body checks are what a broken copy must trip; the `ultra: 'max'` pin keeps
 * the ceiling target from being quietly lowered.
 */
function resolveRuleGuardFailures(src) {
  const failures = []
  const body = bodyOf(src, 'resolveThinking')
  if (!body) return ['resolveThinking body not found']
  if (!/const available = PI_LEVEL_LADDER\.filter\(/.test(body)) {
    failures.push('available no longer filters the pi ladder')
  }
  if (!/for \(let i = targetIndex; i >= 0; i--\)/.test(body)) {
    failures.push('middle levels no longer resolve downward')
  }
  if (!body.includes('candidate = available[0]!')) {
    failures.push('the floor clamp is gone (low cannot reach the model floor)')
  }
  if (body.includes('available[available.length - 1]!')) {
    failures.push('the floor clamp became a ceiling clamp')
  }
  if (!src.includes("ultra: 'max'")) failures.push('ultra no longer targets the ceiling')
  const ladder = /PI_LEVEL_LADDER[^=]*= Object\.freeze\(\[([\s\S]*?)\]/.exec(src)
  if (!ladder) failures.push('the frozen pi ladder is gone')
  else if (/'off'/.test(ladder[1])) failures.push('off entered the selectable ladder')
  return failures
}

/**
 * Swap ONE needle for its replacement and prove the text really changed, so a
 * guard can never be "proven" red on an unmutated copy.
 */
function mutate(source, needle, replacement) {
  assert.ok(typeof needle === 'string' && needle.length > 0, 'mutate: needle is empty')
  assert.ok(source.includes(needle), `mutate: needle not found: ${JSON.stringify(needle.slice(0, 60))}`)
  const broken = source.split(needle).join(replacement)
  assert.notStrictEqual(broken, source, `mutate: ${JSON.stringify(needle.slice(0, 60))} changed nothing`)
  return broken
}

function expectRed(label, source, needle, replacement, guard) {
  const broken = mutate(source, needle, replacement)
  const failures = guard(broken)
  ok(`red: ${label}`, failures.length > 0, 'the guard stayed green on a broken copy')
}

ok('source guard is green on the resolver as shipped', resolveRuleGuardFailures(resolverSrc).length === 0,
  resolveRuleGuardFailures(resolverSrc).join('; '))
expectRed(
  'the downward loop flipped to an upward scan',
  resolverSrc,
  'for (let i = targetIndex; i >= 0; i--)',
  'for (let i = targetIndex; i < PI_LEVEL_LADDER.length; i++)',
  resolveRuleGuardFailures,
)
expectRed(
  'the floor clamp swapped for the ceiling',
  resolverSrc,
  'candidate = available[0]!',
  'candidate = available[available.length - 1]!',
  resolveRuleGuardFailures,
)
expectRed(
  "ultra's target lowered from max to high",
  resolverSrc,
  "ultra: 'max'",
  "ultra: 'high'",
  resolveRuleGuardFailures,
)
expectRed(
  'off put back into the selectable ladder',
  resolverSrc,
  "PI_LEVEL_LADDER: readonly PiThinkingLevel[] = Object.freeze([\n  'minimal',",
  "PI_LEVEL_LADDER: readonly PiThinkingLevel[] = Object.freeze([\n  'off',\n  'minimal',",
  resolveRuleGuardFailures,
)

// ─── summary ────────────────────────────────────────────────────────────────

console.log(
  `thinkingLevel selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}` +
    `${skipped ? `, ${skipped} skipped` : ''}`,
)
process.exit(failed ? 1 : 0)
