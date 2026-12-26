/**
 * Selfcheck for canonical sharing model matching + runtime model aliases.
 *
 * Why this gate exists: matching decides which local OAuth model can serve a
 * sharable catalog model. A regression can cross-map tiers/versions or drop
 * runtime-policy aliases. Pure functions only.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/modelMatcher.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  canonicalModelKey,
  isEligibleProviderId,
  matchAllSharableModels,
  matchSharableModels,
  modelsCanonicallyEqual,
} from './modelMatcher.ts'
import {
  DEFAULT_DESKTOP_RUNTIME_POLICY,
  resetActiveDesktopRuntimePolicy,
  setActiveDesktopRuntimePolicy,
} from '../runtimePolicy.ts'

let n = 0
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++ }
const ok = (v, m) => { assert.ok(v, m); n++ }
const deep = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++ }

eq(canonicalModelKey('anthropic/claude-sonnet-4.6'), 'claude-sonnet-4-6')
ok(modelsCanonicallyEqual('claude-sonnet-4.6', 'claude-sonnet-4-6'), 'dot/hyphen separators are equivalent')
ok(!modelsCanonicallyEqual('claude-sonnet-4.6', 'claude-opus-4.6'), 'tiers never cross-map')
ok(isEligibleProviderId('deepseek-oauth'))
ok(!isEligibleProviderId('fatiaoai-oauth'), 'fatiaoai-oauth is never eligible (anti-loopback)')

const catalog = [
  { id: 'deepseek-v4', priceUsd: 1 },
  { id: 'claude-sonnet-4.6', priceUsd: 1 },
  { id: 'gemini-4-neon', priceUsd: 1 },
  { id: 'free-model', priceUsd: 0 },
]

// Direct matching + free exclusion.
const direct = matchSharableModels(
  'deepseek-oauth',
  [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }],
  catalog,
)
eq(direct.length, 1)
eq(direct[0].catalogModelId, 'claude-sonnet-4.6')
eq(direct[0].upstreamModelId, 'claude-sonnet-4-6')
deep(
  matchSharableModels('deepseek-oauth', [{ id: 'free-model', api: 'openai-completions' }], catalog),
  [],
  'zero-priced catalog models are not sharable',
)

// Kimi prefix fallback remains intact.
const kimi = matchSharableModels(
  'kimi-oauth',
  [{ id: 'k2.5', api: 'openai-completions' }],
  [{ id: 'kimi-k2.5', priceUsd: 1 }],
)
eq(kimi[0]?.catalogModelId, 'kimi-k2.5')

// Runtime alias matching (explicit map and per-provider map).
const aliased = matchSharableModels(
  'deepseek-oauth',
  [{ id: 'upstream-alias', api: 'openai-completions' }],
  catalog,
  'openai-completions',
  { 'upstream-alias': 'deepseek-v4' },
)
eq(aliased.length, 1)
eq(aliased[0].catalogModelId, 'deepseek-v4')

const all = matchAllSharableModels(
  [
    { id: 'deepseek-oauth', defaultApi: 'openai-completions', models: [{ id: 'upstream-alias', api: 'openai-completions' }] },
    { id: 'google-antigravity-acp', defaultApi: 'openai-completions', models: [{ id: 'gemini-4-neon-medium', api: 'openai-completions' }] },
  ],
  catalog,
  { 'deepseek-oauth': { 'upstream-alias': 'deepseek-v4' } },
)
eq(all.length, 2)
ok(all.some((m) => m.adapterId === 'deepseek-oauth' && m.catalogModelId === 'deepseek-v4'))
ok(all.some((m) => m.adapterId === 'google-antigravity-acp' && m.catalogModelId === 'gemini-4-neon'))

// Active runtime-policy alias fallback when no explicit aliases are passed.
try {
  const base = JSON.parse(JSON.stringify(DEFAULT_DESKTOP_RUNTIME_POLICY))
  base.modelRules.modelAliases = { 'deepseek-oauth': { 'policy-alias': 'deepseek-v4' } }
  setActiveDesktopRuntimePolicy(base)
  const implicit = matchAllSharableModels(
    [{ id: 'deepseek-oauth', defaultApi: 'openai-completions', models: [{ id: 'policy-alias', api: 'openai-completions' }] }],
    catalog,
  )
  eq(implicit.length, 1)
  eq(implicit[0].catalogModelId, 'deepseek-v4')
} finally {
  resetActiveDesktopRuntimePolicy()
}

console.log(`modelMatcher.selfcheck: ${n} assertions passed`)
