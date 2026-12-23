#!/usr/bin/env node
/**
 * chat/modelVendorIcon.selfcheck.mjs
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/modelVendorIcon.selfcheck.mjs
 *
 * Gate for the composer's per-vendor model glyphs:
 *   1. PURE RESOLVER — direct single-vendor providers, model-family inference behind
 *      multi-vendor gateways, OAuth login sentinels, label fallback, gateway brand
 *      fallback, and unknown/empty values.
 *   2. SOURCE CONTRACT — ModelVendorIcon renders BrainIcon for unknown vendors,
 *      covers every KNOWN_MODEL_VENDORS id with non-empty 24x24 path data, uses the
 *      shared 14px viewBox/currentColor/evenodd contract and has no hardcoded colours
 *      or external icon packages.
 *   3. NEGATIVE CONTROLS — mutated sources are rejected by the same guards.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KNOWN_MODEL_VENDORS,
  resolveModelVendor,
} from './modelVendorIconModel.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, name), 'utf8')

const iconSrc = read('ModelVendorIcon.tsx')
const brainSrc = read('BrainIcon.tsx')

let passed = 0
let failed = 0
function check(name, condition) {
  if (condition) {
    passed++
    console.log(`ok   ${name}`)
  } else {
    failed++
    console.log(`FAIL ${name}`)
  }
}

function checkThrows(name, fn) {
  let threw = false
  try {
    fn()
  } catch {
    threw = true
  }
  check(name, threw)
}

function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    const next = src[i + 1]
    if (quote) {
      out += c
      if (c === '\\') {
        out += next === undefined ? '' : next
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      out += c
      i++
      continue
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

function mutate(source, needle, replacement) {
  assert.ok(source.includes(needle), `mutate: needle not found: ${JSON.stringify(needle.slice(0, 60))}`)
  return source.split(needle).join(replacement)
}

/* ── 1. pure resolver ──────────────────────────────────────────────────────── */

const EXPECTED_VENDORS = [
  'openai', 'anthropic', 'google', 'deepseek', 'moonshot', 'minimax', 'xai',
  'upstage', 'qwen', 'zai', 'meta', 'mistral', 'xiaomi', 'bytedance', 'amazon',
  'github', 'nous', 'nvidia', 'microsoft', 'ant', 'fatiaoai', 'openrouter',
  'groq', 'fireworks', 'together', 'cerebras', 'cloudflare', 'vercel',
  'huggingface', 'omp',
]
check('KNOWN_MODEL_VENDORS is the exact frozen vendor tuple',
  JSON.stringify(KNOWN_MODEL_VENDORS) === JSON.stringify(EXPECTED_VENDORS) &&
    Object.isFrozen(KNOWN_MODEL_VENDORS))

const DIRECT = {
  openai: ['openai', 'openai-codex', 'chatgpt-api'],
  anthropic: ['anthropic'],
  google: ['google', 'google-antigravity-acp'],
  deepseek: ['deepseek', 'deepseek-oauth'],
  moonshot: ['kimi-oauth', 'kimi-coding', 'moonshotai', 'moonshotai-cn'],
  minimax: ['minimax', 'minimax-cn', 'minimax-oauth'],
  xai: ['xai', 'grok-oauth'],
  upstage: ['upstage'],
  qwen: [
    'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual',
    'alibaba', 'dashscope', 'qwen-custom',
  ],
  zai: ['zai', 'zai-coding-cn', 'zhipu', 'bigmodel'],
  meta: ['meta'],
  mistral: ['mistral'],
  xiaomi: [
    'xiaomi', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-cn',
    'xiaomi-token-plan-sgp', 'xiaomi-custom',
  ],
  ant: ['ant-ling'],
  bytedance: ['doubao-web', 'doubao', 'bytedance', 'volcengine'],
}
for (const [vendor, providers] of Object.entries(DIRECT)) {
  for (const providerId of providers) {
    check(`direct provider ${providerId} -> ${vendor}`,
      resolveModelVendor({ providerId }) === vendor &&
        resolveModelVendor({ value: `${providerId}::anything` }) === vendor)
  }
}
check('a direct provider wins over a conflicting model family name',
  resolveModelVendor({ providerId: 'openai', value: 'openai::claude-sonnet-5-5' }) === 'openai')

const GATEWAY_MODELS = [
  ['claude-sonnet-5-5', 'anthropic'],
  ['gpt-6.2-sol', 'openai'],
  ['chatgpt-4o-latest', 'openai'],
  ['codex-mini', 'openai'],
  ['o1', 'openai'],
  ['o1-mini', 'openai'],
  ['o3-pro', 'openai'],
  ['o4-mini', 'openai'],
  ['gemini-4-neon', 'google'],
  ['gemma-3', 'google'],
  ['palm-2', 'google'],
  ['learnlm-1', 'google'],
  ['deepseek-v4.1-flash', 'deepseek'],
  ['kimi-k3.1-pro', 'moonshot'],
  ['moonshot-v1', 'moonshot'],
  ['minimax-m4', 'minimax'],
  ['abab-6', 'minimax'],
  ['grok-4.7', 'xai'],
  ['solar-mini-4-5', 'upstage'],
  ['qwen-max', 'qwen'],
  ['qwq-32b', 'qwen'],
  ['glm-5', 'zai'],
  ['chatglm-4', 'zai'],
  ['llama-4', 'meta'],
  ['meta-llama-3', 'meta'],
  ['mistral-large', 'mistral'],
  ['mixtral-8x7b', 'mistral'],
  ['codestral', 'mistral'],
  ['devstral', 'mistral'],
  ['pixtral', 'mistral'],
  ['ministral', 'mistral'],
  ['magistral', 'mistral'],
  ['mimo-v2', 'xiaomi'],
  ['doubao-pro', 'bytedance'],
  ['seed-1-6', 'bytedance'],
  ['amazon.nova-pro-v1:0', 'amazon'],
  ['nova-lite', 'amazon'],
  ['nova premier', 'amazon'],
  ['titan-text', 'amazon'],
  ['hermes-4', 'nous'],
  ['nemotron-4', 'nvidia'],
  ['phi-4', 'microsoft'],
  ['phi 4', 'microsoft'],
  ['mai-1', 'microsoft'],
  ['ling-2', 'ant'],
  ['ring-2', 'ant'],
  ['ant-ling-v2', 'ant'],
]
for (const providerId of ['openrouter', 'github-copilot', 'amazon-bedrock', 'google-vertex', 'azure']) {
  for (const [modelId, vendor] of GATEWAY_MODELS) {
    check(`${providerId} model ${modelId} -> ${vendor}`,
      resolveModelVendor({ providerId, value: `${providerId}::${modelId}` }) === vendor)
  }
}

check('OAuth login sentinel values strip the marker before resolving',
  resolveModelVendor({
    value: '__fatiao_oauth_login__::openrouter::claude-sonnet-5-5',
  }) === 'anthropic' &&
    resolveModelVendor({
      value: '__fatiao_oauth_login__:openrouter::grok-4.7',
    }) === 'xai' &&
    resolveModelVendor({
      value: '__fatiao_oauth_login__::fatiaoai-oauth::deepseek-v4.1-flash',
    }) === 'deepseek')
check('OAuth login sentinel with an empty model falls back to its gateway brand',
  resolveModelVendor({ value: '__fatiao_oauth_login__::fatiaoai-oauth::' }) === 'fatiaoai' &&
    resolveModelVendor({ value: '__fatiao_oauth_login__::github-copilot::' }) === 'github')

check('explicit providerId overrides the value provider prefix',
  resolveModelVendor({ providerId: 'anthropic', value: 'openrouter::gpt-6.2-sol' }) === 'anthropic')

check('trailing label model segment is the secondary inference hint',
  resolveModelVendor({
    providerId: 'openrouter',
    value: 'openrouter::mystery-model',
    label: 'OpenRouter / claude-sonnet-5-5',
  }) === 'anthropic' &&
    resolveModelVendor({
      providerId: 'openrouter',
      value: 'openrouter::mystery-model',
      label: 'OpenRouter · grok-4.7',
    }) === 'xai' &&
    resolveModelVendor({
      providerId: 'openrouter',
      value: 'openrouter::mystery-model',
      label: 'kimi-k3.1-pro',
    }) === 'moonshot')
check('modelId inference wins over a conflicting trailing label',
  resolveModelVendor({
    providerId: 'openrouter',
    value: 'openrouter::gemini-4-neon',
    label: 'OpenRouter / claude-sonnet-5-5',
  }) === 'google')

const GATEWAY_FALLBACKS = [
  ['fatiaoai-oauth', 'fatiaoai'],
  ['plugin_fatiao-ai', 'fatiaoai'],
  ['github-copilot', 'github'],
  ['amazon-bedrock', 'amazon'],
  ['google-vertex', 'google'],
  ['azure', 'microsoft'],
  ['openrouter', 'openrouter'],
  ['nous-portal', 'nous'],
  ['omp-pass', 'omp'],
  ['groq', 'groq'],
  ['fireworks', 'fireworks'],
  ['together', 'together'],
  ['cerebras', 'cerebras'],
  ['cloudflare-ai-gateway', 'cloudflare'],
  ['cloudflare-workers-ai', 'cloudflare'],
  ['vercel-ai-gateway', 'vercel'],
  ['huggingface', 'huggingface'],
  ['nvidia', 'nvidia'],
]
for (const [providerId, vendor] of GATEWAY_FALLBACKS) {
  check(`gateway brand fallback ${providerId} -> ${vendor}`,
    resolveModelVendor({ providerId, value: `${providerId}::mystery-model` }) === vendor)
}
check('custom/plugin providers infer from the model family but do not guess a brand',
  resolveModelVendor({ providerId: 'plugin_other', value: 'plugin_other::claude-sonnet-5-5' }) === 'anthropic' &&
    resolveModelVendor({ providerId: 'plugin_other', value: 'plugin_other::mystery-model' }) === 'unknown' &&
    resolveModelVendor({ providerId: 'custom_other', value: 'custom_other::gpt-6.2-sol' }) === 'openai' &&
    resolveModelVendor({ providerId: 'custom_other', value: 'custom_other::mystery-model' }) === 'unknown')

check('unmatched gateway model families stay unknown',
  resolveModelVendor({ providerId: 'opencode', value: 'opencode::mystery-model' }) === 'unknown' &&
    resolveModelVendor({ providerId: 'baseten', value: 'baseten::mystery-model' }) === 'unknown' &&
    resolveModelVendor({ providerId: 'groq', value: 'groq::o2-mini' }) === 'groq')

check('word-bounded o1/o3/o4 does not over-match other ids',
  resolveModelVendor({ providerId: 'openrouter', value: 'openrouter::foo1bar' }) === 'openrouter' &&
    resolveModelVendor({ providerId: 'openrouter', value: 'openrouter::o10' }) === 'openrouter' &&
    resolveModelVendor({ providerId: 'openrouter', value: 'openrouter::zoo3' }) === 'openrouter')

check('empty, missing and unrecognized inputs return unknown',
  resolveModelVendor() === 'unknown' &&
    resolveModelVendor(null) === 'unknown' &&
    resolveModelVendor({}) === 'unknown' &&
    resolveModelVendor({ value: '' }) === 'unknown' &&
    resolveModelVendor({ providerId: 'custom_third_party', value: 'custom_third_party::mystery-model' }) === 'unknown' &&
    resolveModelVendor({ providerId: 'plugin_unknown', value: 'plugin_unknown::mystery-model' }) === 'unknown' &&
    resolveModelVendor({ value: 'totally-unknown' }) === 'unknown' &&
    resolveModelVendor({ value: '__fatiao_oauth_login__::' }) === 'unknown')

/* ── 2. source contract ────────────────────────────────────────────────────── */

function vendorIconGuardFailures(rawSrc) {
  const src = stripComments(rawSrc)
  const failures = []
  if (!/import \{ BrainIcon \} from '\.\/BrainIcon'/.test(src)) {
    failures.push('ModelVendorIcon no longer imports BrainIcon from ./BrainIcon')
  }
  if (!/import \{ resolveModelVendor/.test(src)) {
    failures.push('ModelVendorIcon no longer imports resolveModelVendor')
  }
  if (!/export function ModelVendorIcon\(\{ providerId, value, label \}: ModelVendorIconProps\): JSX\.Element/.test(src)) {
    failures.push('ModelVendorIcon signature changed')
  }
  if (!/vendor === 'unknown'[\s\S]{0,120}<BrainIcon\s*\/>/.test(src)) {
    failures.push('unknown vendors must render <BrainIcon />')
  }
  if (!src.includes('viewBox="0 0 24 24"')) failures.push('missing 24px viewBox')
  if (!src.includes('width={14}')) failures.push('missing width={14}')
  if (!src.includes('height={14}')) failures.push('missing height={14}')
  if (!src.includes('fill="currentColor"')) failures.push('missing currentColor fill')
  if (!src.includes('fillRule="evenodd"')) failures.push('missing fillRule=evenodd')
  if (!src.includes('aria-hidden="true"')) failures.push('missing aria-hidden')
  if (!src.includes('focusable="false"')) failures.push('missing focusable=false')
  if (!src.includes('data-ft-vendor-icon={vendor}')) failures.push('missing data-ft-vendor-icon={vendor}')
  if (!src.includes("style={{ display: 'block' }}")) failures.push('missing display block style')
  if (src.includes('verticalAlign')) failures.push('glyphs must not use verticalAlign')
  if (!src.includes('currentColor')) failures.push('glyphs must draw with currentColor')
  if (/#[0-9a-fA-F]{3,8}\b/.test(src)) failures.push('hardcoded hex colour found')
  if (/\brgba?\s*\(/i.test(src)) failures.push('hardcoded rgb/rgba colour found')
  if (/https?:\/\//i.test(src) || /\burl\s*\(/i.test(src)) failures.push('external URL found')
  if (/@ant-design\/icons/.test(src)) failures.push('external icon package imported')

  const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
  for (const spec of imports) {
    if (spec !== './BrainIcon' && spec !== './modelVendorIconModel') {
      failures.push(`unexpected import ${spec}`)
    }
  }

  const mapMatch = /const VENDOR_PATHS: Record<ModelVendorId, readonly VendorPath\[\]> = \{([\s\S]*?)\n\}\n/.exec(src)
  if (!mapMatch) {
    failures.push('VENDOR_PATHS map not found')
  } else {
    const body = mapMatch[1]
    const entries = [...body.matchAll(/^  ([a-z]+): \[\n([\s\S]*?)\n  \],$/gm)]
    const keys = entries.map((m) => m[1])
    for (const id of KNOWN_MODEL_VENDORS) {
      if (!keys.includes(id)) failures.push(`missing glyph for ${id}`)
    }
    for (const key of keys) {
      if (!KNOWN_MODEL_VENDORS.includes(key)) failures.push(`unknown glyph key ${key}`)
    }
    if (keys.length !== KNOWN_MODEL_VENDORS.length) {
      failures.push(`glyph key count ${keys.length} != ${KNOWN_MODEL_VENDORS.length}`)
    }
    for (const [, id, entryBody] of entries) {
      const ds = [...entryBody.matchAll(/\bd:\s*"([^"]*)"/g)].map((m) => m[1])
      if (ds.length === 0) failures.push(`glyph ${id} has no path data`)
      for (const d of ds) {
        if (d.trim().length === 0) failures.push(`glyph ${id} has empty path data`)
      }
    }
  }
  return failures
}

function brainIconGuardFailures(rawSrc) {
  const src = stripComments(rawSrc)
  const failures = []
  if (!src.includes("style={{ display: 'block' }}")) failures.push('BrainIcon must use display block')
  if (src.includes('verticalAlign')) failures.push('BrainIcon still uses verticalAlign')
  if (!src.includes('viewBox="0 0 16 16"')) failures.push('BrainIcon lost its viewBox')
  if (!src.includes('aria-hidden="true"')) failures.push('BrainIcon lost aria-hidden')
  if (!src.includes('focusable="false"')) failures.push('BrainIcon lost focusable=false')
  return failures
}

check('ModelVendorIcon.tsx satisfies the vendor glyph source contract',
  vendorIconGuardFailures(iconSrc).length === 0)
for (const why of vendorIconGuardFailures(iconSrc)) console.log(`     ${why}`)
check('BrainIcon.tsx uses display block for exact flex centring',
  brainIconGuardFailures(brainSrc).length === 0)

/* ── 3. negative controls ──────────────────────────────────────────────────── */

checkThrows('NEG unknown branch loses BrainIcon fallback',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, 'return <BrainIcon />', 'return null')), []))
checkThrows('NEG a vendor glyph is removed',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, '  omp: [', '  ompx: [')), []))
checkThrows('NEG viewBox drifts off 24',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, 'viewBox="0 0 24 24"', 'viewBox="0 0 16 16"')), []))
checkThrows('NEG icon size drifts off 14px',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, 'width={14}', 'width={16}')), []))
checkThrows('NEG fillRule dropped',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, 'fillRule="evenodd"', 'fillRule="nonzero"')), []))
checkThrows('NEG aria-hidden dropped',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, 'aria-hidden="true"', 'aria-hidden="false"')), []))
checkThrows('NEG currentColor replaced by a hex colour',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, 'currentColor', '#123456')), []))
checkThrows('NEG an rgb colour is injected',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, 'fill="currentColor"', 'fill="rgb(1, 2, 3)"')), []))
checkThrows('NEG an external icon package import is added',
  () => assert.deepStrictEqual(vendorIconGuardFailures(mutate(iconSrc, "import { BrainIcon } from './BrainIcon'", "import { BrainIcon } from './BrainIcon'\nimport { StarOutlined } from '@ant-design/icons'")), []))
checkThrows('NEG BrainIcon reverts to verticalAlign',
  () => assert.deepStrictEqual(brainIconGuardFailures(mutate(brainSrc, "style={{ display: 'block' }}", "style={{ verticalAlign: '-0.125em' }}")), []))

console.log(`\nmodelVendorIcon selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
