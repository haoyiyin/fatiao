#!/usr/bin/env node
/**
 * thinkingLevel selfcheck — issue #84 global 7-level thinking selector gate.
 *
 *   node --import tsx apps/desktop/src/main/agent/thinkingLevel.selfcheck.mjs
 *
 * Pins:
 *  A. FROZEN 7-level product contract — exact order/labels, default medium.
 *  B. External value handling — `off` and every unknown value rejected.
 *  C. `modelKey` collision safety (retained export contract).
 *  D. Capability mapping on synthetic models (partial capability ranges,
 *     reasoning:false → null for every level, off never emitted).
 *  E. Differential + invariant sweep over the ENTIRE installed pi-ai catalog.
 *  F. Real pi-ai anchors.
 *  G. Source pins: pi owns provider wire translation.
 *  H. Mutation guards on the resolver source.
 *  I. End-to-end fatiaoai-oauth + pi-ai: all 7 levels emit exact
 *     `reasoning_effort` (ultra → max), no clamping to high.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

const tl = await import('./thinkingLevel.ts')
const fatiaoai = await import('./oauth/providers/fatiaoai.ts')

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

const VALID = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
ok('levels are exactly the frozen seven', JSON.stringify(tl.THINKING_LEVELS) === JSON.stringify(VALID), JSON.stringify(tl.THINKING_LEVELS))
ok('levels array is frozen', Object.isFrozen(tl.THINKING_LEVELS))
ok('default level is medium', tl.DEFAULT_THINKING_LEVEL === 'medium', String(tl.DEFAULT_THINKING_LEVEL))
ok('default level is a member', tl.THINKING_LEVELS.includes(tl.DEFAULT_THINKING_LEVEL))
ok(
  'labels are exactly 极低/低/中/高/极高/最大/极致',
  JSON.stringify(tl.THINKING_LEVEL_LABELS) === JSON.stringify({
    minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '极致',
  }),
  JSON.stringify(tl.THINKING_LEVEL_LABELS),
)
ok('labels cover exactly the seven levels', Object.keys(tl.THINKING_LEVEL_LABELS).join(',') === tl.THINKING_LEVELS.join(','))
ok(
  'ranks are 0..6 in product order',
  tl.THINKING_LEVELS.map((l) => tl.thinkingLevelRank(l)).join(',') === '0,1,2,3,4,5,6',
  tl.THINKING_LEVELS.map((l) => tl.thinkingLevelRank(l)).join(','),
)
ok('nextLower: ultra→max', tl.nextLowerThinkingLevel('ultra') === 'max')
ok('nextLower: max→xhigh', tl.nextLowerThinkingLevel('max') === 'xhigh')
ok('nextLower: xhigh→high', tl.nextLowerThinkingLevel('xhigh') === 'high')
ok('nextLower: high→medium', tl.nextLowerThinkingLevel('high') === 'medium')
ok('nextLower: medium→low', tl.nextLowerThinkingLevel('medium') === 'low')
ok('nextLower: low→minimal', tl.nextLowerThinkingLevel('low') === 'minimal')
ok('nextLower: minimal→null', tl.nextLowerThinkingLevel('minimal') === null)

// ─── B. external value rejection ─────────────────────────────────────────────

ok('isThinkingLevel accepts exactly the seven', VALID.every((v) => tl.isThinkingLevel(v)))
const INVALID = [
  'off', 'none', 'MINIMAL', 'Low', ' medium', 'medium ', '', ' ', 'ultra\n', 'maximum',
  null, undefined, 0, 1, true, false, {}, [], ['medium'], { level: 'medium' }, Symbol.iterator,
]
const acceptedInvalid = INVALID.filter((v) => tl.isThinkingLevel(v) || tl.parseThinkingLevel(v) !== null)
ok('every non-member is rejected', acceptedInvalid.length === 0, acceptedInvalid.map((v) => String(v)).join('|'))
ok('parseThinkingLevel("off") is null', tl.parseThinkingLevel('off') === null)
ok('thinkingLevelOrDefault(missing) is medium', tl.thinkingLevelOrDefault(undefined) === 'medium')
ok('thinkingLevelOrDefault(null) is medium', tl.thinkingLevelOrDefault(null) === 'medium')
ok('thinkingLevelOrDefault("") is medium', tl.thinkingLevelOrDefault('') === 'medium')
ok('thinkingLevelOrDefault valid value is itself', tl.thinkingLevelOrDefault('ultra') === 'ultra')
ok('thinkingLevelOrDefault invalid value is REJECTED (not coerced)', tl.thinkingLevelOrDefault('off') === null && tl.thinkingLevelOrDefault('OPTIONAL') === null)

// ─── C. modelKey collision safety ────────────────────────────────────────────

ok('modelKey uses the frozen separator', tl.MODEL_KEY_SEPARATOR === '::')
ok('modelKey emits the plain form for plain ids', tl.modelKey('anthropic', 'claude-opus-4-5') === 'anthropic::claude-opus-4-5')
ok('modelKey escapes ":" inside a part', tl.modelKey('amazon-bedrock', 'amazon.nova-2-lite-v1:0') === 'amazon-bedrock::amazon.nova-2-lite-v1%3A0')
const NAIVE = (p, m) => `${p}::${m}`
ok('negative control: the naive join collides', NAIVE('a::b', 'c') === NAIVE('a', 'b::c'))
ok('ours does not collide on that pair', tl.modelKey('a::b', 'c') !== tl.modelKey('a', 'b::c'))
const ADVERSARIAL = [
  ['a', 'b'], ['a::b', 'c'], ['a', 'b::c'], ['a:', ':b'], ['a::', '::b'], ['a%3Ab', 'c'], ['a', 'b%3Ac'],
  ['a%', '%b'], ['%25', '%3A'], ['%%', '%%'], ['x:y:z', 'w'], ['x', 'y:z:w'], ['::', '::'], [':', ':'],
  ['anthropic', 'claude-opus-4-5'], ['amazon-bedrock', 'amazon.nova-2-lite-v1:0'], ['custom_x', 'm/with:colon'],
  ['plugin_p', 'q::r'], ['中', '文:型'], ['openrouter', 'anthropic/claude-3.5:beta'],
]
const keys = ADVERSARIAL.map(([p, m]) => tl.modelKey(p, m))
ok('adversarial corpus has no duplicate key', new Set(keys).size === keys.length)
const roundTrip = ADVERSARIAL.filter(([p, m], i) => {
  const back = tl.parseModelKey(keys[i])
  return !back || back.providerId !== p || back.modelId !== m
})
ok('every generated key parses back to its exact pair', roundTrip.length === 0, JSON.stringify(roundTrip))
ok('key contains exactly one separator', keys.every((k) => k.split('::').length === 2))
ok('parseModelKey rejects malformed keys', tl.parseModelKey('anthropic') === null && tl.parseModelKey('anthropic::') === null && tl.parseModelKey('::claude') === null && tl.parseModelKey('a%zz::b') === null)
ok('modelKey rejects empty/non-string ids', (() => { try { tl.modelKey('', 'm'); return false } catch { return true } })() && (() => { try { tl.modelKey('p', null); return false } catch { return true } })())

// ─── D. capability mapping on synthetic models ───────────────────────────────

const PI_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const VALID_RANK = (level) => (level === null || level === undefined ? -1 : VALID.indexOf(level))
const piRank = (level) => (level === null || level === undefined ? -1 : PI_LADDER.indexOf(level))
const floorOf = (supported) => PI_LADDER.filter((l) => supported.includes(l))[0] ?? null
const ceilingOf = (supported) => PI_LADDER.filter((l) => supported.includes(l)).at(-1) ?? null

function oracle(supported, requested) {
  const positive = PI_LADDER.filter((l) => supported.includes(l))
  if (positive.length === 0) return null
  if (requested === 'ultra') return positive.at(-1)
  const targetIndex = PI_LADDER.indexOf(requested)
  for (let i = targetIndex; i >= 0; i--) if (positive.includes(PI_LADDER[i])) return PI_LADDER[i]
  return positive[0]
}

const highToMaxMap = { off: null, minimal: null, low: null, medium: null, xhigh: 'xhigh', max: 'max' }
const fixtures = [
  { name: 'reasoning:false', model: { reasoning: false }, supported: ['off'] },
  { name: 'reasoning absent (unknown capability)', model: {}, supported: ['off'] },
  { name: 'null model', model: null, supported: ['off'] },
  { name: 'reasoning, no map', model: { reasoning: true }, supported: ['off', 'minimal', 'low', 'medium', 'high'] },
  { name: 'minimal..high only', model: { reasoning: true, thinkingLevelMap: { xhigh: null, max: null } }, supported: ['off', 'minimal', 'low', 'medium', 'high'] },
  { name: 'high..max only', model: { reasoning: true, thinkingLevelMap: { ...highToMaxMap } }, supported: ['high', 'xhigh', 'max'] },
  { name: 'high+max without xhigh', model: { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: 'high', max: 'max' } }, supported: ['high', 'max'] },
  { name: 'map declares max only', model: { reasoning: true, thinkingLevelMap: { max: 'max' } }, supported: ['off', 'minimal', 'low', 'medium', 'high', 'max'] },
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
  for (const level of VALID) {
    const want = oracle(f.supported, level)
    const r = tl.resolveThinking(f.model, level)
    if (r.reasoning !== want) mismatches.push(`${level}: got ${r.reasoning} want ${want}`)
    if ((r.patch === null ? null : r.patch.reasoning) !== want) mismatches.push(`${level}: patch mismatch`)
    if (want !== null && !f.supported.includes(want)) mismatches.push(`${level}: unsupported ${want}`)
    const wantEffective = want === null ? null : (level === 'ultra' && want === 'max' ? 'ultra' : want)
    if (r.effective !== wantEffective) mismatches.push(`${level}: effective ${r.effective} want ${wantEffective}`)
    if (want !== null && level === 'ultra' && want !== ceiling) mismatches.push(`ultra: want ceiling ${ceiling}, got ${want}`)
    if (want !== null && wantEffective !== null) {
      const dir = VALID_RANK(wantEffective) - VALID_RANK(level)
      const wantClamped = dir === 0 ? 'none' : dir > 0 ? 'up' : 'down'
      if (r.clamped !== wantClamped) mismatches.push(`${level}: clamped=${r.clamped} want ${wantClamped}`)
      if (r.downgraded !== (dir < 0)) mismatches.push(`${level}: downgraded=${r.downgraded} dir=${dir}`)
    }
    if (want !== null && level !== 'ultra' && piRank(want) > piRank(level) && want !== floor) {
      mismatches.push(`${level}: illegal upgrade to ${want}`)
    }
  }
  ok(`[${f.name}] exact/down/floor/ceiling rules all hold`, mismatches.length === 0, mismatches.join('; '))
}

{
  const minimalToHigh = { reasoning: true, thinkingLevelMap: { xhigh: null, max: null } }
  ok('minimal..high only: xhigh→high', tl.resolveThinking(minimalToHigh, 'xhigh').reasoning === 'high')
  ok('minimal..high only: max→high', tl.resolveThinking(minimalToHigh, 'max').reasoning === 'high')
  ok('minimal..high only: ultra→high', tl.resolveThinking(minimalToHigh, 'ultra').reasoning === 'high')
  ok('minimal..high only: ultra is downgraded/down', tl.resolveThinking(minimalToHigh, 'ultra').downgraded === true && tl.resolveThinking(minimalToHigh, 'ultra').clamped === 'down')

  const highToMax = { reasoning: true, thinkingLevelMap: { ...highToMaxMap } }
  ok('high..max only: minimal→high (clamped up to floor)', tl.resolveThinking(highToMax, 'minimal').reasoning === 'high' && tl.resolveThinking(highToMax, 'minimal').clamped === 'up')
  ok('high..max only: low→high (clamped up)', tl.resolveThinking(highToMax, 'low').reasoning === 'high')
  ok('high..max only: medium→high (clamped up)', tl.resolveThinking(highToMax, 'medium').reasoning === 'high')
  ok('high..max only: high→high', tl.resolveThinking(highToMax, 'high').reasoning === 'high')
  ok('high..max only: xhigh→xhigh (exact)', tl.resolveThinking(highToMax, 'xhigh').reasoning === 'xhigh')
  ok('high..max only: max→max', tl.resolveThinking(highToMax, 'max').reasoning === 'max')
  const ultraHighToMax = tl.resolveThinking(highToMax, 'ultra')
  ok('high..max only: ultra→max (effective ultra, not downgraded)', ultraHighToMax.reasoning === 'max' && ultraHighToMax.effective === 'ultra' && ultraHighToMax.downgraded === false && ultraHighToMax.clamped === 'none')

  const highPlusMax = { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: 'high', max: 'max' } }
  ok('high+max without xhigh: xhigh walks down to high', tl.resolveThinking(highPlusMax, 'xhigh').reasoning === 'high')

  ok('reasoning:false → null for all seven levels', VALID.every((l) => tl.resolveThinking({ reasoning: false }, l).patch === null && tl.resolveThinking({ reasoning: false }, l).effective === null))
  const offOnly = { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } }
  ok('a reasoning model declaring no positive level → null for all seven', VALID.every((l) => tl.resolveThinking(offOnly, l).patch === null))
  ok('reasoning:false → no UI levels', tl.supportedUiLevels({ reasoning: false }).length === 0)
  ok('reasoning:true → all seven UI levels', tl.supportedUiLevels({ reasoning: true }).join(',') === VALID.join(','))
  ok('describeThinkingOptions returns seven rows', tl.describeThinkingOptions({ reasoning: true }).length === 7)
  ok(
    'invalid level (including off) throws',
    (() => { try { tl.resolveThinking({ reasoning: true }, 'off'); return false } catch (e) { return e instanceof TypeError } })() &&
      (() => { try { tl.resolveThinking({ reasoning: true }, 'HIGH'); return false } catch (e) { return e instanceof TypeError } })(),
  )
  ok('determinism: same input → identical resolution', JSON.stringify(tl.resolveThinking(highToMax, 'ultra')) === JSON.stringify(tl.resolveThinking(highToMax, 'ultra')))
}

// ─── E. differential + invariants over the whole installed catalog ───────────

if (!pi || !builtin) {
  console.log(`FAIL  cannot import the pinned @earendil-works/pi-ai (${depError?.code ?? depError?.message})`)
  console.log(`thinkingLevel selfcheck: FAILED (` + failed + ' contract failures, missing dependency)')
  process.exit(1)
}

const providers = builtin.getBuiltinProviders()
const allModels = providers.flatMap((p) => builtin.getBuiltinModels(p))
const shapeCounts = new Map()
let reasoningModels = 0
let mappedModels = 0
let resolutions = 0
const sweep = { unsupported: [], illegalUp: [], ceiling: [], idle: [], clampChanged: [], oracle: [], patched: [], capability: [], effective: [] }
const patches = new Set()

for (const model of allModels) {
  const supported = pi.getSupportedThinkingLevels(model)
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
    const wantEffective = want === null ? null : (level === 'ultra' && want === 'max' ? 'ultra' : want)
    if (r.effective !== wantEffective) sweep.effective.push(`${model.provider}/${model.id} ${level}: effective=${r.effective} want=${wantEffective}`)
    if (r.patch === null) {
      if (want !== null) sweep.unsupported.push(`${model.provider}/${model.id} ${level}`)
      if (want === null && supported.some((l) => l !== 'off')) sweep.idle.push(`${model.provider}/${model.id} ${level}`)
      continue
    }
    const emitted = r.patch.reasoning
    if (!supported.includes(emitted)) sweep.unsupported.push(`${model.provider}/${model.id} ${level} → ${emitted}`)
    const floor = floorOf(supported)
    const ceiling = ceilingOf(supported)
    if (level === 'ultra' && emitted !== ceiling) sweep.ceiling.push(`${model.provider}/${model.id} ultra → ${emitted} (ceiling ${ceiling})`)
    if (level !== 'ultra' && piRank(emitted) > piRank(level) && emitted !== floor) {
      sweep.illegalUp.push(`${model.provider}/${model.id} ${level} → ${emitted}`)
    }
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
ok('catalog models were enumerated', allModels.length > 500, String(allModels.length))
ok("the local capability mirror equals pi's getSupportedThinkingLevels() on every model", sweep.capability.length === 0, sweep.capability.slice(0, 3).join('; '))
ok('every resolution matches the independent oracle', sweep.oracle.length === 0, sweep.oracle.slice(0, 3).join('; '))
ok('every effective product level matches the oracle', sweep.effective.length === 0, sweep.effective.slice(0, 3).join('; '))
ok('no request ever carries a level the model does not support', sweep.unsupported.length === 0, sweep.unsupported.slice(0, 3).join('; '))
ok('ultra always resolves to the model ceiling', sweep.ceiling.length === 0, sweep.ceiling.slice(0, 3).join('; '))
ok('non-ultra levels never land above their target unless clamped to the floor', sweep.illegalUp.length === 0, sweep.illegalUp.slice(0, 3).join('; '))
ok('a reasoning model only resolves to null when it has no positive level', sweep.idle.length === 0, sweep.idle.slice(0, 3).join('; '))
ok("pi's own clampThinkingLevel() is an identity on every emitted level", sweep.clampChanged.length === 0, sweep.clampChanged.slice(0, 3).join('; '))
ok('the patch carries only {reasoning} and no product label', sweep.patched.length === 0, sweep.patched.slice(0, 3).join('; '))

// ─── F. real pi-ai anchors ───────────────────────────────────────────────────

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
  ok(`negative control: pi's clamp UPGRADES medium→${clamped} on ${noMedium.provider}/${noMedium.id}`, piRank(clamped) > piRank('medium'))
  const ours = tl.resolveThinking(noMedium, 'medium')
  ok(`ours resolves middle levels DOWNWARD on ${noMedium.provider}/${noMedium.id} (medium→${ours.reasoning})`, ours.reasoning === 'low')
} else skip("pi's clamp upgrade negative control", 'no low+high model in this catalog')

const remapped = allModels.find((m) => typeof m.thinkingLevelMap?.low === 'string' && m.thinkingLevelMap.low !== 'low')
if (remapped) {
  const r = tl.resolveThinking(remapped, 'low')
  const remappedFloor = floorOf(pi.getSupportedThinkingLevels(remapped))
  ok(`map wire values are opaque [${remapped.provider}/${remapped.id}]: low→"${remapped.thinkingLevelMap.low}"`, r.reasoning === remappedFloor && r.patch?.reasoning === remappedFloor)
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
  try { src = readPi(file) } catch (e) { ok(`source pin ${file}`, false, String(e?.message)); continue }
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

function stripJsComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}
const resolverSrc = stripJsComments(readFileSync(join(here, 'thinkingLevel.ts'), 'utf8'))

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

function resolveRuleGuardFailures(src) {
  const failures = []
  const body = bodyOf(src, 'resolveThinking')
  if (!body) return ['resolveThinking body not found']
  if (!/const available = PI_LEVEL_LADDER\.filter\(/.test(body)) failures.push('available no longer filters the pi ladder')
  if (!/for \(let i = targetIndex; i >= 0; i--\)/.test(body)) failures.push('minimal..max no longer resolve downward')
  if (!/if \(candidate === null\) candidate = available\[0\]!/.test(body)) failures.push('the floor clamp is gone')
  if (!/if \(requested === 'ultra'\) \{[\s\S]*?candidate = available\[available\.length - 1\]!/.test(body)) failures.push('ultra no longer takes the ceiling')
  if (!src.includes("ultra: 'max'")) failures.push('ultra target pin missing')
  const ladder = /PI_LEVEL_LADDER[^=]*= Object\.freeze\(\[([\s\S]*?)\]/.exec(src)
  if (!ladder) failures.push('the frozen pi ladder is gone')
  else if (/'off'/.test(ladder[1])) failures.push('off entered the selectable ladder')
  const product = /THINKING_LEVELS[^=]*= Object\.freeze\(\[([\s\S]*?)\]/.exec(src)
  if (!product) failures.push('the frozen product ladder is gone')
  else if (/'off'/.test(product[1])) failures.push('off entered the product ladder')
  return failures
}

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

ok('source guard is green on the resolver as shipped', resolveRuleGuardFailures(resolverSrc).length === 0, resolveRuleGuardFailures(resolverSrc).join('; '))
expectRed('the downward loop flipped to an upward scan', resolverSrc, 'for (let i = targetIndex; i >= 0; i--)', 'for (let i = targetIndex; i < PI_LEVEL_LADDER.length; i++)', resolveRuleGuardFailures)
expectRed('the floor clamp swapped for the ceiling', resolverSrc, 'if (candidate === null) candidate = available[0]!', 'if (candidate === null) candidate = available[available.length - 1]!', resolveRuleGuardFailures)
expectRed('ultra ceiling swapped for floor', resolverSrc, 'candidate = available[available.length - 1]!', 'candidate = available[0]!', resolveRuleGuardFailures)
expectRed("ultra's target lowered from max to high", resolverSrc, "ultra: 'max'", "ultra: 'high'", resolveRuleGuardFailures)
expectRed('off put back into the pi ladder', resolverSrc, "PI_LEVEL_LADDER: readonly PiThinkingLevel[] = Object.freeze([\n  'minimal',", "PI_LEVEL_LADDER: readonly PiThinkingLevel[] = Object.freeze([\n  'off',\n  'minimal',", resolveRuleGuardFailures)
expectRed('off put back into the product ladder', resolverSrc, "export const THINKING_LEVELS: readonly ThinkingLevel[] = Object.freeze([\n  'minimal',", "export const THINKING_LEVELS: readonly ThinkingLevel[] = Object.freeze([\n  'off',\n  'minimal',", resolveRuleGuardFailures)

// ─── I. end-to-end fatiaoai-oauth + pi-ai wire assertion ─────────────────────

{
  const { streamSimple } = await import('@earendil-works/pi-ai/compat')
  const def = fatiaoai.FATIAOAI_FALLBACK_MODELS.find((m) => m.reasoning === true)
  ok('fatiaoai fallback has a reasoning model with full thinkingLevelMap', !!def && JSON.stringify(def.thinkingLevelMap) === JSON.stringify(fatiaoai.FATIAOAI_THINKING_LEVEL_MAP))
  const model = {
    id: def.id,
    name: def.name,
    provider: 'fatiaoai-oauth',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:9/fatiaoai-oauth',
    reasoning: true,
    thinkingLevelMap: def.thinkingLevelMap,
    input: ['text'],
    contextWindow: 128000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  ok(
    'pi-ai sees all six positive levels supported on the fatiaoai-oauth model',
    pi.getSupportedThinkingLevels(model).join(',') === 'off,minimal,low,medium,high,xhigh,max',
    pi.getSupportedThinkingLevels(model).join(','),
  )
  const expectedEffort = { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', ultra: 'max' }
  for (const level of VALID) {
    const r = tl.resolveThinking(model, level)
    ok(
      `[fatiaoai-oauth] ${level} resolves to ${expectedEffort[level]}`,
      r.reasoning === expectedEffort[level] && r.patch?.reasoning === expectedEffort[level],
      `got ${r.reasoning}`,
    )
    let captured = null
    const stream = streamSimple(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      {
        apiKey: 'sk-fatiao-test',
        reasoning: r.patch?.reasoning,
        onPayload: async (payload) => {
          captured = payload
          throw new Error('__capture_only__')
        },
      },
    )
    for await (const ev of stream) {
      if (ev.type === 'error' || ev.type === 'done') break
    }
    ok(
      `[fatiaoai-oauth] ${level} emits reasoning_effort=${expectedEffort[level]} (never clamped to high)`,
      captured?.reasoning_effort === expectedEffort[level],
      `got ${JSON.stringify(captured?.reasoning_effort)}`,
    )
  }
}

// ─── summary ────────────────────────────────────────────────────────────────

console.log(
  `thinkingLevel selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}` +
    `${skipped ? `, ${skipped} skipped` : ''}`,
)
process.exit(failed ? 1 : 0)
