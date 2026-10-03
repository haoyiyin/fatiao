#!/usr/bin/env node
// kbBootstrap.selfcheck — knowledge pack invariants after the pure-Node rewrite.
//
// The pack used to bootstrap a Python venv + spawn a FastAPI sidecar; it is now
// an in-process JS runtime (kb-node/) over a vendored onnxruntime-node +
// tokenizers. This gate pins the things a careless edit would break:
//   * no Python/venv/sidecar leftovers in the shipped entry points
//   * the frozen kb-node facade still exports the same factories
//   * the vendor payload contract (profiles + model files) when vendor/ is staged
//   * the Phase 0 segfault lock (gemma padSide right)
//   * the byte-compatible external surface (tools, plugin capabilities)
//
// Run from repo root: node apps/desktop/scripts/kbBootstrap.selfcheck.mjs

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = join(import.meta.dirname, '..', '..', '..')
const PACK = join(repoRoot, 'apps/desktop/resources/plugins/knowledge')

let passes = 0
let fails = 0
function assert(label, ok) {
  if (ok) { console.log(`  pass: ${label}`); passes++ }
  else { console.error(`  FAIL: ${label}`); fails++ }
}
function read(p) {
  try { return readFileSync(p, 'utf8') } catch { return '' }
}
// Strip // and /* */ comments so a doc comment mentioning the retired runtime
// does not trip the symbol scan (types.mjs is frozen and says "Python-era").
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
}
function walkMjs(dir, out) {
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walkMjs(p, out)
    else if (e.isFile() && /\.(mjs|cjs)$/.test(e.name)) out.push(p)
  }
}

// ── 1. no Python / venv / sidecar leftovers in shipped code ─────────────────
const backendPath = join(PACK, 'backend.js')
const backend = read(backendPath)
assert('backend.js readable', backend.length > 0)
{
  const code = stripComments(backend)
  for (const [label, re] of [
    ['python', /\bpython\b/i],
    ['uvicorn', /uvicorn/i],
    ['venv', /\bvenv\b/i],
    ['pip', /\bpip\b/i],
    ['python-build-standalone', /python-build-standalone/i],
    ['kb-service reference', /kb-service/i],
    ['child_process spawn', /spawn(Sync)?\s*\(/],
  ]) assert(`backend.js has no ${label}`, !re.test(code))
  for (const ch of ['list', 'create', 'rename', 'remove', 'removeFile', 'pickFiles', 'commitFiles', 'dropPicks', 'status']) {
    assert(`backend.js registers knowledge:${ch}`, backend.includes(`\`\${P}:${ch}\``) || backend.includes(`'${ch}'`) || backend.includes(`"${ch}"`))
  }
}
{
  const files = []
  walkMjs(join(PACK, 'kb-node'), files)
  assert('kb-node has modules', files.length > 0)
  // The invariant covers SHIPPED RUNTIME modules: they must never reach for the
  // retired Python runtime. `*.selfcheck.mjs` is harness-only (backend.js never
  // imports it) and may shell out to build fixtures — the audio-container test uses
  // ffmpeg and skips itself when ffmpeg is missing.
  //
  // The child_process ban was NARROWED on 2026-10-04, not lifted: the KB runtime
  // deliberately moved OFF the host main thread into an off-thread child
  // (kb-node/worker/main.mjs), because ONNX Run / parseFile / splitText froze the UI.
  // Exactly one module is allowed to launch that child — kb-node/worker/client.mjs —
  // and the positive assertions below pin how the spawn must look. Every other
  // kb-node module (and backend.js) still may not spawn anything, so the retired
  // Python sidecar cannot creep back.
  const SANCTIONED_SPAWN = 'kb-node/worker/client.mjs'
  let bad = []
  for (const f of files) {
    if (/\.selfcheck\.mjs$/.test(f)) continue
    const rel = f.slice(PACK.length + 1).replace(/\\/g, '/')
    const code = stripComments(read(f))
    if (/python-build-standalone/i.test(code)) bad.push(`${f}: python-build-standalone`)
    if (/['"`]kb-service/.test(code)) bad.push(`${f}: kb-service path`)
    if (rel !== SANCTIONED_SPAWN && /child_process/.test(code)) bad.push(`${f}: child_process`)
  }
  assert('kb-node runtime modules use no child_process outside worker/client.mjs / no kb-service / PBS', bad.length === 0)
  if (bad.length) for (const b of bad) console.error('    ' + b)

  // The one sanctioned spawn site: process.execPath + ELECTRON_RUN_AS_NODE, no shell,
  // and still nothing to do with the retired Python runtime.
  const client = stripComments(read(join(PACK, SANCTIONED_SPAWN)))
  assert('worker client readable', client.length > 0)
  assert('worker client spawns via process.execPath', /spawn\(\s*process\.execPath\b/.test(client))
  assert('worker client sets ELECTRON_RUN_AS_NODE', client.includes('ELECTRON_RUN_AS_NODE'))
  assert('worker client never uses shell: true', !/shell\s*:\s*true/.test(client))
  assert('worker client never spawns python/pip/PBS', !/python-build-standalone|\bpython\b|\bpip\b/i.test(client))
}

// ── 2. removed payload dirs stay removed ────────────────────────────────────
for (const dir of ['kb-service', 'runtime', 'wheels', 'models']) {
  assert(`pack has no ${dir}/`, !existsSync(join(PACK, dir)))
}

// ── 3. frozen facade exports ────────────────────────────────────────────────
{
  const idx = read(join(PACK, 'kb-node/index.mjs'))
  for (const name of ['createEmbedder', 'createCloudEmbedder', 'parseFile', 'openStore', 'createIngestService', 'createKnowledge']) {
    assert(`kb-node/index.mjs exports ${name}`, new RegExp(`export (async )?function ${name}\\b`).test(idx) || idx.includes(`${name},`))
  }
  const types = read(join(PACK, 'kb-node/types.mjs'))
  const m = types.match(/SUPPORTED_EXTENSIONS\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/)
  const count = m ? (m[1].match(/'[^']+'/g) || []).length : 0
  assert('types.mjs SUPPORTED_EXTENSIONS has 28 entries', count === 28)
}

// ── 4. pack layout + profile contract (vendor optional on a clean tree) ─────
for (const rel of ['kb-node/embed/index.mjs', 'kb-node/parse/index.mjs', 'kb-node/store/index.mjs', 'kb-node/service/index.mjs']) {
  assert(`lane module ${rel} exists`, existsSync(join(PACK, rel)))
}
{
  const profDir = join(PACK, 'kb-node/embed/profiles')
  const gemma = JSON.parse(read(join(profDir, 'embeddinggemma-300m.json')) || '{}')
  assert('gemma profile id', gemma.id === 'embeddinggemma-300m')
  assert('gemma profile dim 768', gemma.dim === 768)
  assert('gemma profile padSide=right (Phase 0 segfault lock)', gemma.padSide === 'right')
  // The Qwen3 profile was dropped (never validated on a real machine, and it doubled the payload).
  assert('no qwen3 profile ships', !existsSync(join(profDir, 'qwen3-embedding-0.6b.json')))
}
{
  // Only when the payload is staged: profile files must point at real files.
  const vendor = join(PACK, 'vendor')
  if (existsSync(vendor)) {
    for (const [dir, prof] of [['embeddinggemma-300m', 'embeddinggemma-300m']]) {
      const p = JSON.parse(read(join(PACK, 'kb-node/embed/profiles', `${prof}.json`)) || '{}')
      if (p.files && p.files.model) {
        assert(`vendor/${dir}/${p.files.model} present`, existsSync(join(vendor, dir, p.files.model)))
      }
    }
    for (const rel of ['onnxruntime-node', 'tokenizers', 'onnxruntime-common', 'ocr', 'whisper']) {
      assert(`vendor/${rel} staged`, existsSync(join(vendor, rel)))
    }
  } else {
    console.log('  note: vendor/ not staged — payload checks skipped')
  }
}

// ── 5. byte-compatible external surface ─────────────────────────────────────
{
  const tools = JSON.parse(read(join(PACK, 'tools.json')) || '{}')
  const names = (tools.tools || []).map((t) => t.name)
  assert('tools.json keeps the ask retrieval tool', names.includes('ask'))
  assert('tools.json keeps the kb native tool', names.includes('kb'))
  const plugin = JSON.parse(read(join(PACK, 'plugin.json')) || '{}')
  assert('plugin.json id is knowledge', plugin.id === 'knowledge')
  assert('plugin.json still bumps version', /^1\.[5-9]\.|^[2-9]\./.test(String(plugin.version)))
  assert('plugin.json keeps capabilities.knowledge', !!plugin.capabilities?.knowledge)
  assert('plugin.json keeps capabilities.retrieval', !!plugin.capabilities?.retrieval)
  assert('plugin.json keeps purge knowledge', Array.isArray(plugin.purge) && plugin.purge.includes('knowledge'))
  const locales = JSON.parse(read(join(PACK, 'locales.json')) || '{}')
  const zhKeys = Object.keys(locales.zh || {})
  assert('locales.json surfaces needsReimport', zhKeys.includes('kb.needsReimport') && zhKeys.includes('kb.err.E_KB_NEEDS_REIMPORT'))
  assert('locales.json keeps frozen KB error keys', zhKeys.includes('kb.err.E_KB_INGEST_FAILED') && zhKeys.includes('kb.err.E_KB_AUDIO_UNAVAILABLE'))
}

console.log(`kbBootstrap.selfcheck: ${passes} pass / ${fails} fail`)
process.exit(fails ? 1 : 0)
