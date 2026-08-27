/**
 * Fixture-driven selfcheck for resolveSubagentPolicy.
 * Sets up throwaway dataRoots with declarer plugins, loads the real TS via
 * jiti (same loader the .ts selfchecks use), asserts aggregation/clamp rules.
 * Run: node apps/desktop/src/main/agent/subagent/subagentPolicy.selfcheck.mjs
 */
import { rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Resolve the repo root at runtime (walk up from this file until the monorepo
// pnpm-workspace.yaml marker is found) instead of hardcoded local paths
// (C:\Users\example\fatiao) that break on CI runners with a different checkout dir.
function findRepoRoot(fromDir) {
  let dir = fromDir
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) {
      throw new Error(`could not find pnpm-workspace.yaml walking up from ${fromDir}`)
    }
    dir = parent
  }
}

const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)))
const JITI_URL = pathToFileURL(
  join(REPO_ROOT, 'node_modules', 'jiti', 'lib', 'jiti.mjs'),
).href
const POLICY_TS = join(
  REPO_ROOT,
  'apps',
  'desktop',
  'src',
  'main',
  'agent',
  'subagent',
  'subagentPolicy.ts',
)

function assert(cond, label) {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

function writePlugin(root, slug, { maxConcurrent, presets }) {
  const dir = join(root, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({
      id: slug,
      name: slug,
      version: '0.0.1',
      api: 2,
      bricks: ['ui'],
      capabilities: { subagent: true },
    }),
  )
  // client.js just needs to exist for the brick to load (not validated here)
  writeFileSync(join(dir, 'ui', 'client.js'), 'console.log(1)\n')
  const cfg = {}
  if (maxConcurrent !== undefined) cfg['max-concurrent'] = maxConcurrent
  if (presets !== undefined) cfg.presets = presets
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
}

async function main() {
  const { createJiti } = await import(JITI_URL)
  const j = createJiti(import.meta.url, { interopDefault: true })
  const { resolveSubagentPolicy, parsePluginSubagentPresets, formatPluginSubagentPresetsForPrompt } = await j.import(POLICY_TS)

  const base = join(tmpdir(), `ft-policy-${process.pid}`)

  // (a) two declarers: 12 (out of range → ignored) and 5 → min = 5
  const a = join(base, 'a')
  writePlugin(a, 'decl-a', { maxConcurrent: 12 })
  writePlugin(a, 'decl-b', { maxConcurrent: 5 })
  assert(resolveSubagentPolicy(a).maxConcurrent === 5, '(a) two declarers 12&5 → 5')

  // (b) no declarer → default 10
  const b = join(base, 'b')
  mkdirSync(join(b, 'agent', 'plugins'), { recursive: true })
  assert(resolveSubagentPolicy(b).maxConcurrent === 10, '(b) no declarer → 10')

  // (c) declarer with invalid value ("abc") → ignored → 10
  const c = join(base, 'c')
  writePlugin(c, 'decl-c', { maxConcurrent: 'abc' })
  assert(resolveSubagentPolicy(c).maxConcurrent === 10, '(c) invalid value → 10')

  // (d) declarer 0 or 99 (out of range) → ignored → 10
  const d = join(base, 'd')
  writePlugin(d, 'decl-d0', { maxConcurrent: 0 })
  writePlugin(d, 'decl-d99', { maxConcurrent: 99 })
  assert(resolveSubagentPolicy(d).maxConcurrent === 10, '(d) 0/99 clamped/ignored → 10')

  // (e) single valid in-range → honored
  const e = join(base, 'e')
  writePlugin(e, 'decl-e', { maxConcurrent: 3 })
  assert(resolveSubagentPolicy(e).maxConcurrent === 3, '(e) single valid 3 → 3')

  // (f) undefined dataRoot → default 10
  assert(resolveSubagentPolicy(undefined).maxConcurrent === 10, '(f) undefined dataRoot → 10')

  // (g) presets valid string → 1 entry; format contains name + heading
  const g = join(base, 'g')
  writePlugin(g, 'decl-g', { presets: JSON.stringify([{ name: 'reviewer', prompt: 'Review code.' }]) })
  const gp = parsePluginSubagentPresets(g)
  assert(gp.length === 1 && gp[0].name === 'reviewer', '(g) valid presets → 1 entry')
  const gf = formatPluginSubagentPresetsForPrompt(g)
  assert(gf.includes('reviewer') && gf.includes('用户预设小助理'), '(g) format has name + preset heading')

  // (h) bad JSON presets → []
  const h = join(base, 'h')
  writePlugin(h, 'decl-h', { presets: '{not json' })
  assert(parsePluginSubagentPresets(h).length === 0, '(h) bad JSON → []')

  // (i) oversized name/prompt skipped (cap 80/4000)
  const i = join(base, 'i')
  writePlugin(i, 'decl-i', {
    presets: JSON.stringify([
      { name: 'x'.repeat(81), prompt: 'ok' },
      { name: 'y', prompt: 'x'.repeat(4001) },
      { name: 'kept', prompt: 'ok' },
    ]),
  })
  const ip = parsePluginSubagentPresets(i)
  assert(ip.length === 1 && ip[0].name === 'kept', '(i) oversized name/prompt skipped')

  // (j) non-string presets skipped (null / number / object)
  const jr = join(base, 'j')
  writePlugin(jr, 'decl-j', {
    presets: JSON.stringify([
      null,
      5,
      { prompt: 'no name' },
      { name: 7, prompt: 'bad' },
      { name: '', prompt: 'empty name' },
      { name: 'good', prompt: 'ok' },
    ]),
  })
  const jp = parsePluginSubagentPresets(jr)
  assert(jp.length === 1 && jp[0].name === 'good', '(j) non-string/empty entries skipped')

  // (k) no presets → format returns ''
  const k = join(base, 'k')
  writePlugin(k, 'decl-k', { maxConcurrent: 3 })
  assert(formatPluginSubagentPresetsForPrompt(k) === '', '(k) empty → format returns \'\'')

  // (l) valid maxTurns/timeoutMs parsed + format has hint
  const l = join(base, 'l')
  writePlugin(l, 'decl-l', {
    presets: JSON.stringify([{ name: 'p', prompt: 'do', maxTurns: 5, timeoutMs: 60000 }]),
  })
  const lp = parsePluginSubagentPresets(l)
  assert(lp.length === 1 && lp[0].maxTurns === 5 && lp[0].timeoutMs === 60000, '(l) valid maxTurns/timeoutMs parsed')
  const lf = formatPluginSubagentPresetsForPrompt(l)
  assert(lf.includes('（max_turns 5，timeout 60s）'), '(l) format has hint for present fields')

  // (m) invalid maxTurns (0/101/"abc") skipped
  const m = join(base, 'm')
  writePlugin(m, 'decl-m', {
    presets: JSON.stringify([
      { name: 'a', prompt: 'ok', maxTurns: 0 },
      { name: 'b', prompt: 'ok', maxTurns: 101 },
      { name: 'c', prompt: 'ok', maxTurns: 'abc' },
      { name: 'kept', prompt: 'ok' },
    ]),
  })
  const mp = parsePluginSubagentPresets(m)
  assert(mp.length === 1 && mp[0].name === 'kept', '(m) invalid maxTurns entries skipped')

  // (n) invalid timeoutMs (out of range) skipped
  const n = join(base, 'n')
  writePlugin(n, 'decl-n', {
    presets: JSON.stringify([
      { name: 'a', prompt: 'ok', timeoutMs: 999 },
      { name: 'b', prompt: 'ok', timeoutMs: 3600001 },
      { name: 'kept', prompt: 'ok' },
    ]),
  })
  const np = parsePluginSubagentPresets(n)
  assert(np.length === 1 && np[0].name === 'kept', '(n) out-of-range timeoutMs skipped')

  // (o) hint absent when fields missing
  const o = join(base, 'o')
  writePlugin(o, 'decl-o', { presets: JSON.stringify([{ name: 'plain', prompt: 'ok' }]) })
  const of = formatPluginSubagentPresetsForPrompt(o)
  assert(!of.includes('max_turns') && !of.includes('timeout') && !of.includes('→'), '(o) maxTurns/timeout/description hints absent when fields missing')

  // (p) entry with description+model parses + format contains both
  const p = join(base, 'p')
  writePlugin(p, 'decl-p', {
    presets: JSON.stringify([{ name: 'sum', prompt: 'Summary.', description: '何时用摘要', model: 'gpt-4' }]),
  })
  const pp = parsePluginSubagentPresets(p)
  assert(pp.length === 1 && pp[0].description === '何时用摘要' && pp[0].model === 'gpt-4', '(p) description+model parsed')
  const pf = formatPluginSubagentPresetsForPrompt(p)
  assert(pf.includes('model: gpt-4') && pf.includes('何时用摘要') && pf.includes('Summary.'), '(p) format has model + description + prompt')

  // (q) description 2001 chars skipped
  const q = join(base, 'q')
  writePlugin(q, 'decl-q', {
    presets: JSON.stringify([
      { name: 'a', prompt: 'ok', description: 'x'.repeat(2001) },
      { name: 'kept', prompt: 'ok', description: 'fine' },
    ]),
  })
  const qp = parsePluginSubagentPresets(q)
  assert(qp.length === 1 && qp[0].name === 'kept', '(q) oversized description skipped')

  // (r) model '' parses (kept empty = default, format shows 默认)
  const r = join(base, 'r')
  writePlugin(r, 'decl-r', {
    presets: JSON.stringify([{ name: 'dm', prompt: 'ok', model: '' }]),
  })
  const rp = parsePluginSubagentPresets(r)
  assert(rp.length === 1 && rp[0].model === '', '(r) model empty-str kept empty')
  const rf = formatPluginSubagentPresetsForPrompt(r)
  assert(rf.includes('model: inherit（继承主模型）'), '(r) format shows 默认 for empty model')

  // (s) absent description/model → no model tag, no hints
  const s = join(base, 's')
  writePlugin(s, 'decl-s', { presets: JSON.stringify([{ name: 'bare', prompt: 'ok' }]) })
  const sf = formatPluginSubagentPresetsForPrompt(s)
  assert(sf.includes('model: inherit（继承主模型）') && !sf.includes('max_turns') && !sf.includes('timeout') && !sf.includes('→'), '(s) absent desc/maxTurns/timeout → 默认 tag, no hints')

  rmSync(base, { recursive: true, force: true })
  console.log('\nAll subagent policy checks PASS')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
