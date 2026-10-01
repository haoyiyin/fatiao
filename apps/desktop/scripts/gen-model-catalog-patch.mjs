#!/usr/bin/env node
/**
 * gen-model-catalog-patch.mjs — regenerate the two model-catalog overlay data files
 * consumed by `src/main/agent/modelCatalog/index.ts`.
 *
 * WHY THIS EXISTS
 *   The desktop app is pinned to `@earendil-works/pi-ai@0.80.10` (see
 *   scripts/piDependencyPin.selfcheck.mjs — upgrading pi is explicitly vetoed).
 *   Its built-in model catalog therefore lags the upstream one: models that were
 *   retired upstream are still offered in 设置 → 模型, and every model released
 *   after 0.80.10 cannot be picked at all.
 *
 *   `applyModelsJson()` in pi's `core/provider-composer.js` merges
 *   `agent/models.json` `providers.<id>.models[]` into the built-in provider by
 *   id — same id overwrites, new id appends. So the 0.80.10 catalog can be
 *   extended and corrected WITHOUT upgrading pi, purely from models.json.
 *   models.json has no delete/hide field, so retired ids are hidden by the app's
 *   own list exits (host + renderer) instead.
 *
 *   This script reads a newer pi-ai catalog dump and emits:
 *
 *     model-catalog-patch.mjs    export default { source, generatedAt, baseline,
 *                                   command, providers: { <providerId>: { models: [def…] } } }
 *       only for the providers the PINNED pi already knows, and only entries that
 *       are new ids or whose effective params changed vs the pinned catalog.
 *
 *     model-catalog-retired.mjs  export default { source, generatedAt, baseline,
 *                                   command, retired: { <providerId>: [<old id>…] } }
 *       ids present in the pinned catalog and gone from the newer one.
 *
 *   ESM modules, not .json: these are reached transitively by selfchecks run as
 *   plain `node <file>` (agentIpc → modelAuth), where a bare `import './x.json'`
 *   throws ERR_IMPORT_ATTRIBUTE_MISSING. A .mjs module is loadable by node, tsx
 *   and vite alike, and `--check` compares it textually like any other artifact.
 *
 * USAGE
 *   node apps/desktop/scripts/gen-model-catalog-patch.mjs
 *   node apps/desktop/scripts/gen-model-catalog-patch.mjs --new-dir <dir> \
 *        --source "@earendil-works/pi-ai@X.Y.Z" --out-dir <dir> [--check] [--quiet]
 *
 *   --new-dir   directory of `<providerId>.json` catalog dumps from the newer
 *               pi-ai. Default: $FATIAO_PI_AI_CATALOG_DIR, else the path the
 *               maintainer downloaded (see DEFAULT_NEW_DIR). NEVER network.
 *   --source    provenance label stamped into both files. Default: derived from
 *               the `--new-dir` path when it embeds a version, else the explicit
 *               DEFAULT_SOURCE.
 *   --out-dir   destination directory. Default: ../src/main/agent/modelCatalog.
 *   --check     do not write; exit 1 when the files on disk differ (CI / drift
 *               guard). Prints the byte delta.
 *   --quiet     suppress the per-provider table.
 *
 *   The pinned baseline is NOT a parameter: it is always the catalog of the
 *   `@earendil-works/pi-ai` that the repo currently resolves — reading it from
 *   node_modules is the only way the patch can stay honest about what it
 *   overwrites. Bumping pi would require re-running this script.
 *
 * DETERMINISM
 *   Output depends only on (new catalog dir contents, pinned pi catalog). Keys
 *   are emitted in the source files' own order; `generatedAt` is the run date, so
 *   a same-day re-run is byte-identical (the selfcheck relies on that).
 */

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const repoRoot = resolve(here, '../../..')

/**
 * Maintainer-downloaded pi-ai dump. **No hardcoded path**: 以前这里默认指向维护者构建机上的
 * `/home/user/.hermes/cache/scratch/...`，那是把本机目录结构写进了仓库（P0-B6 隐私扫描的反例：
 * 换个人/换台机器就必然失败，而且一旦这个字符串随产物出去就是内部信息）。现在必须显式给：
 * `--new-dir <dir>` 或 `FATIAO_PI_AI_CATALOG_DIR=<dir>`，两者都没有就报错退出。
 */
const DEFAULT_NEW_DIR = process.env.FATIAO_PI_AI_CATALOG_DIR || ''
const DEFAULT_SOURCE = '@earendil-works/pi-ai@0.99.1'
const DEFAULT_OUT_DIR = resolve(here, '../src/main/agent/modelCatalog')

/** Model fields `modelFromJson()` actually reads — the only ones that can change behavior. */
const COMPARED_FIELDS = [
  'name',
  'api',
  'baseUrl',
  'reasoning',
  'thinkingLevelMap',
  'input',
  'cost',
  'contextWindow',
  'maxTokens',
  'compat',
]

// ── args ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { newDir: DEFAULT_NEW_DIR, source: '', outDir: DEFAULT_OUT_DIR, check: false, quiet: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--new-dir') out.newDir = argv[++i]
    else if (a === '--source') out.source = argv[++i]
    else if (a === '--out-dir') out.outDir = argv[++i]
    else if (a === '--check') out.check = true
    else if (a === '--quiet') out.quiet = true
    else if (a === '--help' || a === '-h') {
      console.log('usage: node apps/desktop/scripts/gen-model-catalog-patch.mjs [--new-dir <dir>] [--source <label>] [--out-dir <dir>] [--check] [--quiet]')
      process.exit(0)
    } else {
      console.error(`gen-model-catalog-patch: unknown argument ${a}`)
      process.exit(2)
    }
  }
  if (!out.source) {
    const m = /pi-ai-(\d+\.\d+\.\d+)/.exec(out.newDir)
    out.source = m ? `@earendil-works/pi-ai@${m[1]}` : DEFAULT_SOURCE
  }
  return out
}

// ── pinned baseline catalog ──────────────────────────────────────────────────

async function loadPinnedCatalog() {
  // `./providers/*` is an exported subpath of the pinned package; importing the
  // package by name resolves through pnpm's node_modules, i.e. the exact build
  // the app ships.
  const all = await import('@earendil-works/pi-ai/providers/all')
  const compat = await import('@earendil-works/pi-ai/compat')
  compat.registerBuiltInApiProviders()

  // pi-ai is ESM-only ("import" condition, no "require"), so require.resolve()
  // cannot see it — import.meta.resolve() follows the import condition.
  const pkgEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-ai')) // …/pi-ai/dist/index.js
  const pkg = JSON.parse(readFileSync(join(dirname(pkgEntry), '..', 'package.json'), 'utf8'))

  const providers = {}
  let total = 0
  for (const id of all.getBuiltinProviders().sort()) {
    providers[id] = {}
    for (const model of all.getBuiltinModels(id)) providers[id][model.id] = model
    total += Object.keys(providers[id]).length
  }
  return {
    version: pkg.version,
    label: `@earendil-works/pi-ai@${pkg.version}`,
    apis: new Set(compat.getApiProviders().map((p) => p.api)),
    providers,
    total,
  }
}

// ── new catalog dump ─────────────────────────────────────────────────────────

/**
 * Read `<providerId>.json` files. Each file is `{ "<api>": { "chat:<id>": def } }`
 * where `def.type` is `chat` | `image` | `classifier` | … . Only `chat` entries
 * are unambiguously streamable through pi's chat APIs.
 */
function loadNewCatalog(dir) {
  if (!existsSync(dir)) {
    console.error(`gen-model-catalog-patch: --new-dir not found: ${dir}`)
    process.exit(2)
  }
  const providers = {}
  // `.manifest.json` (file hashes + upstream generatedAt) is not a provider.
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    .sort()
  if (files.length === 0) {
    console.error(`gen-model-catalog-patch: no *.json in ${dir}`)
    process.exit(2)
  }
  for (const file of files) {
    const providerId = file.slice(0, -'.json'.length)
    let parsed
    try {
      parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    } catch (err) {
      console.error(`gen-model-catalog-patch: ${file} is not valid JSON: ${err.message}`)
      process.exit(2)
    }
    // keep the dump's own api-key + model order (deterministic per file)
    providers[providerId] = Object.entries(parsed).map(([api, models]) => ({
      api,
      models: Object.values(models),
    }))
  }
  return { providers, manifest: readManifest(dir, files) }
}

/**
 * Verify the dump against its own `.manifest.json` (sha256 per file + the
 * upstream `generatedAt`). A tampered/half-copied dump must not silently produce
 * a patch, and the upstream date is the honest answer to "as of when?".
 */
function readManifest(dir, files) {
  const manifestPath = join(dir, '.manifest.json')
  if (!existsSync(manifestPath)) return null
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
  const mismatched = []
  for (const file of files) {
    const expected = manifest.files?.[file]
    if (!expected) continue
    const actual = createHash('sha256').update(readFileSync(join(dir, file))).digest('hex')
    if (actual !== expected) mismatched.push(file)
  }
  if (mismatched.length) {
    console.error(`gen-model-catalog-patch: dump does not match .manifest.json — ${mismatched.join(', ')}`)
    process.exit(2)
  }
  return { generatedAt: manifest.generatedAt, verified: Object.keys(manifest.files ?? {}).length }
}

// ── diffing ──────────────────────────────────────────────────────────────────

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value).sort()) out[k] = stable(value[k])
    return out
  }
  return value
}

function effective(def) {
  const out = {}
  for (const k of COMPARED_FIELDS) {
    const v = def[k]
    if (v === undefined) continue
    // The pinned models.json schema (TypeBox, minLength 1) cannot represent an
    // empty string — azure-openai-responses ships `baseUrl: ""` for every model.
    // Fold "" and absent together so sanitising a definition is never reported as
    // a parameter change.
    if (typeof v === 'string' && v.length === 0) continue
    out[k] = v
  }
  return out
}

/**
 * Make a dump definition safe for the pinned models.json schema: drop the string
 * fields that schema rejects at minLength 1 (`baseUrl: ""` on every azure model).
 * A rejected file is not a partial failure — pi's `ModelConfig.load` throws the
 * whole file away, which would also break the user's custom_* entries — so this
 * runs before anything is written.
 */
function schemaSafeDef(def) {
  const out = { ...def }
  for (const key of ['name', 'api', 'baseUrl']) {
    if (typeof out[key] === 'string' && out[key].length === 0) delete out[key]
  }
  if (typeof out.id !== 'string' || out.id.length === 0) return null
  if (typeof out.api !== 'string' || out.api.length === 0) return null
  return out
}

function sameParams(a, b) {
  return JSON.stringify(stable(effective(a))) === JSON.stringify(stable(effective(b)))
}

// ── main ─────────────────────────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2))

// 没有 --new-dir 也没有 FATIAO_PI_AI_CATALOG_DIR 就**不猜路径**：这个脚本以前默认指向维护者
// 构建机上的 /home/user/.hermes/cache/scratch/...，等于把本机目录写进仓库（P0-B6 反例）。
if (!args.newDir) {
  console.error(
    'gen-model-catalog-patch: --new-dir (or FATIAO_PI_AI_CATALOG_DIR) is required — this script no\n' +
      'longer carries a maintainer-machine default path. Point it at the directory of\n' +
      '`<providerId>.json` dumps downloaded from the newer pi-ai package.\n' +
      'usage: node apps/desktop/scripts/gen-model-catalog-patch.mjs --new-dir <dir> [--source <label>] [--out-dir <dir>] [--check] [--quiet]',
  )
  process.exit(2)
}
const pinned = await loadPinnedCatalog()
const { providers: fresh, manifest } = loadNewCatalog(args.newDir)
const generatedAt = new Date().toISOString().slice(0, 10)
const command = `node ${relative(repoRoot, process.argv[1]).replaceAll('\\', '/')}`

const patchProviders = {}
const retired = {}
const stats = []
const droppedApis = new Set()
const unbindableProviders = new Set()

for (const providerId of Object.keys(pinned.providers)) {
  const buckets = fresh[providerId]
  if (!buckets) continue // provider unknown to the pinned pi — handled separately (see README/report)
  const old = pinned.providers[providerId]
  // pi's modelFromJson() throws `baseUrl is required when defining custom models`
  // when the definition, the provider config AND the fallback model all lack a
  // baseUrl. azure-openai-responses ships `baseUrl: ""` on every one of its models
  // (the real endpoint comes from the credential), so no azure model can be patched
  // through models.json without inventing an endpoint — skip the provider entirely
  // and leave its catalog to the pinned build. Retired filtering still applies.
  const pinnedHasBaseUrl = Object.values(old).some(
    (m) => typeof m.baseUrl === 'string' && m.baseUrl.length > 0,
  )
  const seen = new Set()
  const models = []
  if (!pinnedHasBaseUrl) {
    unbindableProviders.add(providerId)
    for (const bucket of buckets) {
      for (const def of bucket.models) {
        if (def.type === 'chat' && typeof def.id === 'string') seen.add(def.id)
      }
    }
  } else {
    for (const bucket of buckets) {
      if (!pinned.apis.has(bucket.api)) {
        droppedApis.add(bucket.api)
        continue
      }
      for (const def of bucket.models) {
        // `type` is present on every entry of the dump; anything that is not a chat
        // model (image / classifier / …) must not land in a chat provider.
        if (def.type !== 'chat') continue
        const safe = schemaSafeDef(def)
        if (!safe) continue
        if (!pinned.apis.has(safe.api)) {
          droppedApis.add(safe.api)
          continue
        }
        if (seen.has(safe.id)) continue // first bucket wins; ids are unique per dump in practice
        seen.add(safe.id)
        const prev = old[safe.id]
        if (prev && sameParams(prev, safe)) continue // unchanged → the built-in entry already matches
        models.push(safe)
      }
    }
  }
  if (models.length) patchProviders[providerId] = { models }
  const removed = Object.keys(old).filter((id) => !seen.has(id))
  if (removed.length) retired[providerId] = removed
  stats.push({
    providerId,
    added: models.filter((m) => !old[m.id]).length,
    changed: models.filter((m) => old[m.id]).length,
    retired: removed.length,
  })
}

const provenance = {
  source: args.source,
  generatedAt,
  baseline: pinned.label,
  ...(manifest?.generatedAt ? { catalogGeneratedAt: manifest.generatedAt } : {}),
  command,
}
const patchFile = { ...provenance, providers: patchProviders }
const retiredFile = { ...provenance, retired }

/**
 * Emit an ESM data module rather than a .json file.
 *
 * `import x from './x.json'` is not legal in plain-node ESM without
 * `with { type: 'json' }`, and three downstream selfchecks
 * (sandbox/tokenSelfTest, agentIpc.sender, tools/bridgedRegistry) reach this
 * directory transitively through modelAuth.ts and are run as `node <file>`.
 * A .mjs module behaves identically under node, tsx and vite.
 */
function dataModule(fileName, what, data) {
  const header = [
    '// AUTO-GENERATED by apps/desktop/scripts/gen-model-catalog-patch.mjs — do not edit by hand.',
    `// ${what}`,
    `// source     : ${provenance.source}`,
    `// generatedAt: ${provenance.generatedAt}`,
    `// baseline   : ${provenance.baseline}`,
    ...(provenance.catalogGeneratedAt ? [`// upstream   : ${provenance.catalogGeneratedAt}`] : []),
    `// regenerate : ${provenance.command}`,
    '//',
    '// ESM data module on purpose: plain-node ESM cannot import .json without an',
    "// import attribute, and the selfcheck runner loads this through modelAuth.ts.",
    '',
  ].join('\n')
  return { name: fileName, text: `${header}export default ${JSON.stringify(data)}\n` }
}

const patchModule = dataModule('model-catalog-patch.mjs', 'Built-in provider model catalog patch merged into agent/models.json.', patchFile)
const retiredModule = dataModule('model-catalog-retired.mjs', 'Built-in model ids retired upstream, hidden from the app list exits.', retiredFile)
const patchPath = join(args.outDir, patchModule.name)
const retiredPath = join(args.outDir, retiredModule.name)

/**
 * Load the would-be models.json with the PINNED pi's own schema validator.
 * pi rejects the whole file on any violation (`ModelConfig.load` → empty map), so
 * a single bad definition would silently disable every models.json entry,
 * including the user's custom_* models. Fail the generation instead.
 */
async function validateInjection(providers) {
  const agentEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
  const { ModelConfig } = await import(
    pathToFileURL(join(dirname(agentEntry), 'core', 'model-config.js')).href
  )
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-catalog-validate-'))
  try {
    const file = join(dir, 'models.json')
    const asWritten = {}
    // Mirror what applyModelCatalogPatch() produces for a fresh install.
    for (const [providerId, entry] of Object.entries(providers)) {
      asWritten[providerId] = { models: entry.models }
    }
    writeFileSync(file, JSON.stringify({ providers: asWritten }))
    const config = await ModelConfig.load(file)
    if (config.error) {
      console.error(`gen-model-catalog-patch: generated patch is not loadable by the pinned pi:\n${config.error}`)
      process.exit(3)
    }
    return config.getProviderIds().length
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const validatedProviders = await validateInjection(patchProviders)

const totalAdded = stats.reduce((a, s) => a + s.added, 0)
const totalChanged = stats.reduce((a, s) => a + s.changed, 0)
const totalRetired = stats.reduce((a, s) => a + s.retired, 0)

console.log(`baseline (pinned) : ${pinned.label} — ${Object.keys(pinned.providers).length} providers, ${pinned.total} models, ${pinned.apis.size} apis`)
console.log(`source  (new)     : ${args.source}  ← ${args.newDir}`)
console.log(`generatedAt       : ${generatedAt}`)
if (manifest) {
  console.log(`dump manifest     : ok, ${manifest.verified} file hashes verified, upstream generatedAt ${manifest.generatedAt}`)
}
console.log(`patch             : +${totalAdded} new ids, ~${totalChanged} changed ids → ${patchModule.text.length} bytes`)
console.log(`retired           : -${totalRetired} ids → ${retiredModule.text.length} bytes`)
console.log(`pinned pi schema  : injection validated (${validatedProviders} provider configs load)`)
if (droppedApis.size) {
  console.log(`skipped apis not streamable by the pinned pi: ${[...droppedApis].sort().join(', ')}`)
}
if (unbindableProviders.size) {
  console.log(`providers whose pinned catalog has no baseUrl (models.json cannot express them, patch skipped): ${[...unbindableProviders].sort().join(', ')}`)
}
const skippedProviders = Object.keys(fresh).filter((id) => !pinned.providers[id]).sort()
if (skippedProviders.length) {
  console.log(`providers not in the pinned catalog (NOT emitted — needs provider-level auth/baseUrl): ${skippedProviders.join(', ')}`)
}
if (!args.quiet) {
  for (const s of stats) {
    if (!s.added && !s.changed && !s.retired) continue
    console.log(`  ${s.providerId}: +${s.added} ~${s.changed} -${s.retired}`)
  }
}

if (args.check) {
  let dirty = false
  for (const [p, text] of [
    [patchPath, patchModule.text],
    [retiredPath, retiredModule.text],
  ]) {
    const current = existsSync(p) ? readFileSync(p, 'utf8') : null
    if (current === text) {
      console.log(`up to date: ${p}`)
    } else {
      dirty = true
      console.log(`DRIFT: ${p} (on disk ${current === null ? 'missing' : `${current.length} bytes`}, generated ${text.length} bytes)`)
    }
  }
  process.exit(dirty ? 1 : 0)
}

mkdirSync(args.outDir, { recursive: true })
writeFileSync(patchPath, patchModule.text, 'utf8')
writeFileSync(retiredPath, retiredModule.text, 'utf8')
// The first revision of this script emitted .json; drop those so a stale copy
// cannot be imported by accident.
for (const legacy of ['model-catalog-patch.json', 'model-catalog-retired.json']) {
  const p = join(args.outDir, legacy)
  if (existsSync(p)) {
    rmSync(p)
    console.log(`removed legacy ${p}`)
  }
}
console.log(`wrote ${patchPath}`)
console.log(`wrote ${retiredPath}`)
