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
 *                                   command,
 *                                   providers:    { <providerId>: { models: [def…] } },
 *                                   providersNew: { <providerId>: { name, baseUrl,
 *                                                   api?, oauth?, models: [def…] } },
 *                                   providersUserEndpoint:
 *                                                 { <providerId>: { name, api,
 *                                                   models: [def…] } } }
 *       `providers` only ever holds providers the PINNED pi already knows, and only
 *       entries that are new ids or whose effective params changed vs the pinned
 *       catalog. `providersNew` holds the hand-listed providers the pinned pi does
 *       NOT ship but `models.json` can CREATE (see NEW_PROVIDERS) — a different key
 *       on purpose: a name in `providers` would be a provider the pinned runtime
 *       already has, and the app's overlays must not blur the two cases.
 *       `providersUserEndpoint` holds the providers the pinned pi does not ship AND
 *       whose endpoint only the USER can supply (see USER_ENDPOINT_PROVIDERS): the
 *       definitions carry no `baseUrl`, so the app writes the provider into
 *       models.json only once an endpoint is configured.
 *
 *     model-catalog-retired.mjs  export default { source, generatedAt, baseline,
 *                                   command, retired: { <providerId>: [<old id>…] } }
 *       ids the app can still be holding but that must no longer be OFFERED:
 *
 *         retired(p) = ( pinned ids(p)
 *                        ∪ ids of the previously committed patch file(p)
 *                        ∪ ids of the previously committed retired file(p) )
 *                      − ids in the new dump(p) with a chat/supported api
 *
 *       A provider whose pinned models ALL lack a baseUrl is the one exception: no
 *       model of it is expressible through models.json, so EVERY candidate id is
 *       retired — including the ones the new dump still carries, and including a
 *       provider whose dump file is missing entirely because upstream renamed it.
 *
 *       The two "previous file" terms are the GHOST RULE. models.json is
 *       append/merge only (`applyModelsJson()` has no delete), so an id that an
 *       earlier revision of the patch wrote into the user's models.json stays
 *       there forever — even after a later dump drops it. Diffing against the
 *       pinned catalog alone would therefore forget such an id: it would be in
 *       neither the new patch nor the retired list, i.e. still offered in
 *       设置 → 模型 with no upstream to back it. Reading the previous files turns
 *       "was ever shipped" into "is retired". Absent previous files = empty
 *       set, so a first run into an empty dir behaves exactly like a plain
 *       pinned-vs-dump diff.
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
 *               Its *current* `model-catalog-patch.mjs` / `model-catalog-retired.mjs`
 *               are read (before anything is written) as the previous revision —
 *               see the ghost rule above. An empty/missing dir means "no previous
 *               revision".
 *   --check     do not write; exit 1 when the files on disk differ (CI / drift
 *               guard). Prints the byte delta. It reads the on-disk pair as the
 *               previous revision, exactly like a real run, so `--check` right
 *               after a generation is guaranteed to agree with it.
 *   --quiet     suppress the per-provider table.
 *
 *   The pinned baseline is NOT a parameter: it is always the catalog of the
 *   `@earendil-works/pi-ai` that the repo currently resolves — reading it from
 *   node_modules is the only way the patch can stay honest about what it
 *   overwrites. Bumping pi would require re-running this script.
 *
 * DETERMINISM
 *   Output depends only on (new catalog dir contents, pinned pi catalog, the two
 *   previous out-dir files). Keys are emitted in the source files' own order and
 *   every retired id list is sorted, so the retired set is a fixpoint: run N+1
 *   reads run N's files and reproduces them byte for byte. `generatedAt` is the
 *   run date, so a same-day re-run is byte-identical (the selfcheck relies on
 *   that).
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
const DEFAULT_SOURCE = '@earendil-works/pi-ai@1.3.0'
const DEFAULT_OUT_DIR = resolve(here, '../src/main/agent/modelCatalog')

/**
 * Providers the pinned pi does NOT ship, but that `models.json` can CREATE.
 *
 * WHY A HAND-WRITTEN TABLE: for a provider pi has never heard of, models.json is not
 * an overlay but a full definition — pi's `composeModelProvider()` falls back to
 * `config.name ?? providerId` and `auth: { apiKey: composeApiKeyAuth(...) }`, so a
 * provider-level entry with a name + baseUrl + models produces a runtime provider
 * with an API-key login surface and no runtime code at all. Nothing in the dump says
 * whether that works for a given provider, so the decision is a review artefact, not
 * a derivation: the pinned 0.80.10 is asked at run time (`pinned.providers[id]`) and
 * the run FAILS if a listed id turns out to be one the pinned pi already ships — then
 * it belongs in `providers`, not here.
 *
 * `radius` is the one with a nuance: models.json is only allowed to create an
 * OAuth-shaped provider when the provider layer exists in the pinned build. It does
 * (`radiusProvider` + the `pi-messages` api), and `oauth: 'radius'` is what makes
 * `ModelRuntime.configureRadiusProviders()` swap in `radiusProvider({ gateway })`;
 * without `oauth` the provider still loads but with 0 models, and without a
 * provider-level `baseUrl` pi throws `"baseUrl" is required when "oauth" is set`.
 *
 * DELIBERATELY EXCLUDED:
 *   typesafe — classifier models only (`type: "classifier"`, api `typesafe-system-one`);
 *              the pinned pi cannot stream them, so a chat entry would be a lie.
 *   azure    — NOT excluded any more: it moved to USER_ENDPOINT_PROVIDERS below, because
 *              its endpoint/deployment come from the user, not from the catalog.
 *   azure-openai-responses — the pinned provider id, not a dump file: upstream renamed the
 *              file to `azure`, so this id has no dump bucket and is retired wholesale
 *              (see the RETIRE-ALL branch in the pinned-provider loop).
 */
const NEW_PROVIDERS = [
  {
    id: 'baseten',
    name: 'Baseten',
    api: 'openai-completions',
    baseUrl: 'https://inference.baseten.co/v1',
  },
  {
    id: 'meta',
    name: 'Meta',
    api: 'openai-responses',
    baseUrl: 'https://api.meta.ai/v1',
  },
  {
    id: 'qwen-token-plan',
    name: 'Qwen Token Plan',
    api: 'openai-completions',
    baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'qwen-token-plan-cn',
    name: 'Qwen Token Plan CN',
    api: 'openai-completions',
    baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'qwen-token-plan-individual',
    name: 'Qwen Token Plan Individual',
    api: 'openai-completions',
    baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'radius',
    name: 'Radius',
    api: 'pi-messages',
    baseUrl: 'https://radius.pi.dev/v1',
    oauth: 'radius',
  },
]

/**
 * The ONLY model fields a `providersNew` definition may carry.
 *
 * The pinned `ModelDefinitionSchema` is a `Type.Object` without
 * `additionalProperties: false`, so it silently accepts anything — but pi's
 * `modelFromJson()` reads exactly this list and ignores the rest. The dump carries
 * extra keys we must NOT copy: `type` (always "chat" here — a selfcheck rejects any
 * other value and it is not part of the schema), `provider` (a lie: pi sets it from
 * the provider id at compose time), plus `inputLimits` / `lab` / `enabled` /
 * `providers` / `thinkingLevelMap`-adjacent metadata that only the upstream reference
 * implementation consumes. Shipping them would be dead weight in a 700 KB module and
 * `provider` would actively mislead anyone reading models.json.
 *
 * The same whitelist is reused verbatim for `providersUserEndpoint` definitions
 * (`newProviderDef()`), which is why `baseUrl` can be dropped for both classes by one
 * rule: an empty/absent string is skipped below, and the endpoint class never has one.
 */
const NEW_PROVIDER_DEF_FIELDS = [
  'id',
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

// ── the two "pinned pi does not ship this" tables ───────────────────────────
//
//   NEW_PROVIDERS           — models.json creates it whole, including a baked-in
//                             `baseUrl` (the upstream catalog knows the endpoint).
//   USER_ENDPOINT_PROVIDERS — models.json creates it WITHOUT a `baseUrl`; the endpoint
//                             comes from the user at run time and is stored separately.
//
// Kept apart on purpose: the emitted data has a different shape, the merge code has a
// different guard (write only when the endpoint is configured) and one id must never
// be in both.

/**
 * Providers the pinned pi does NOT ship and that also must NOT be created with a
 * baked-in `baseUrl` — the endpoint is supplied by the USER at run time (设置 → 模型 →
 * 端点) and lands in `providers.<id>.baseUrl` only once configured.
 *
 * WHY A HAND-WRITTEN TABLE (same reasoning as NEW_PROVIDERS): nothing in the dump
 * says "this provider's base URL is per-tenant". Getting it wrong is not cosmetic —
 * a baked-in guess would send the user's key and prompts to a URL they never chose.
 * So the decision is a review artefact, checked by the run:
 *   - an id the pinned pi already ships as a provider is refused (exit 3);
 *   - an id that also appears in NEW_PROVIDERS is refused (exit 3) — the two tables
 *     describe mutually exclusive lifecycle classes;
 *   - an entry with no dump file, or with no `type: "chat"` model on its own api, is
 *     refused (exit 3): an endpoint provider with zero models would be a dead menu row.
 *
 * `api` is the api the provider's models must be streamed through, and it ALSO selects
 * the dump bucket: a file may carry buckets on several apis (`azure.json` ships both
 * `azure-openai-responses` and `openai-completions`), and only the matching bucket may
 * be emitted — a model streamed through a different api would be sent to the user's
 * endpoint with the wrong wire protocol. Non-matching buckets are named in the run
 * output but are NOT fatal (unlike NEW_PROVIDERS, where an unexpected api means the
 * whole definition is suspect).
 *
 * The emitted definitions carry NO `baseUrl` on purpose (see NEW_PROVIDER_DEF_FIELDS
 * and the note on validateInjection).
 */
const USER_ENDPOINT_PROVIDERS = [
  {
    id: 'azure',
    name: 'Azure',
    api: 'azure-openai-responses',
  },
]

/**
 * Schema-legal placeholder baseUrl per USER_ENDPOINT_PROVIDERS id, used ONLY to make
 * the validation file loadable: pi's `ModelDefinitionSchema.baseUrl`/provider
 * composition require a non-empty baseUrl, but the generated data must not carry one
 * (the user supplies it). A new table entry without an entry here fails the run —
 * "validate it with something plausible" is a decision, not a derivation.
 */
const USER_ENDPOINT_VALIDATION_BASE_URLS = {
  azure: 'https://probe.openai.azure.com/openai/v1',
}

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

// ── previous revision (ghost rule) ───────────────────────────────────────────

/**
 * Read the revision currently sitting in `--out-dir` — BEFORE anything is written.
 *
 * WHY: models.json is merged, never rewritten (`applyModelsJson()` can add and
 * override, it cannot delete). So every id an earlier revision of the patch put
 * into the user's models.json is still there, and stays in 设置 → 模型 unless it is
 * explicitly retired. An id that an older patch shipped and a later dump dropped
 * is in neither the pinned catalog nor the new dump, so a plain pinned-vs-dump
 * diff cannot see it — it lands in neither file and is offered forever with
 * nothing upstream to back it. Unioning the previous files into the retired
 * candidate set is what closes that hole.
 *
 * Missing directory or missing file → empty set, so a first run into an empty
 * directory yields exactly the plain pinned-vs-dump result.
 */
async function loadPreviousData(outDir, fileName) {
  const path = join(outDir, fileName)
  if (!existsSync(path)) return {}
  try {
    const mod = await import(pathToFileURL(path).href)
    return mod?.default ?? {}
  } catch (err) {
    // Silently ignoring an unreadable previous revision would resurrect exactly
    // the ghosts this exists to retire — fail loudly instead of guessing.
    console.error(`gen-model-catalog-patch: cannot read the previous revision ${path}: ${err.message}`)
    process.exit(2)
  }
}

/** Model ids the previous patch revision shipped for one provider. */
function previousPatchIds(providerId) {
  const models = previousPatch.providers?.[providerId]?.models
  if (!Array.isArray(models)) return []
  return models.map((m) => m?.id).filter((id) => typeof id === 'string' && id.length > 0)
}

/** Model ids the previous revision already had in its retired list for one provider. */
function previousRetiredIds(providerId) {
  const ids = previousRetired.retired?.[providerId]
  if (!Array.isArray(ids)) return []
  return ids.filter((id) => typeof id === 'string' && id.length > 0)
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

/**
 * Whitelist a dump definition down to what the pinned `modelFromJson()` reads.
 * Returns null when the entry cannot be a chat definition at all (no usable id,
 * or an empty-string `name`/`api`/`baseUrl`, which the pinned schema's `minLength: 1`
 * rejects — one rejected entry makes pi discard the user's whole models.json).
 */
function newProviderDef(def) {
  if (typeof def?.id !== 'string' || def.id.length === 0) return null
  const out = {}
  for (const key of NEW_PROVIDER_DEF_FIELDS) {
    const value = def[key]
    if (value === undefined) continue
    if (typeof value === 'string' && value.length === 0) continue
    out[key] = value
  }
  return out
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
// The previous revision is read from --out-dir before any write: it is what the
// GHOST RULE unions in (see the header comment and loadPreviousData()).
const previousPatch = await loadPreviousData(args.outDir, 'model-catalog-patch.mjs')
const previousRetired = await loadPreviousData(args.outDir, 'model-catalog-retired.mjs')
const generatedAt = new Date().toISOString().slice(0, 10)
const command = `node ${relative(repoRoot, process.argv[1]).replaceAll('\\', '/')}`

const patchProviders = {}
const retired = {}
const stats = []
const droppedApis = new Set()
const unbindableProviders = new Set()
/** Pinned providers with no usable baseUrl AND no dump file — a renamed upstream file looks exactly like this. */
const retireAllWithoutDump = new Set()

for (const providerId of Object.keys(pinned.providers)) {
  // custom_* / plugin_* are user- or pack-owned: the retired file must never name
  // them (index.ts skips them too, this keeps the generated data honest).
  if (providerId.startsWith('custom_') || providerId.startsWith('plugin_')) continue
  const old = pinned.providers[providerId]
  // pi's `modelFromJson()` throws `baseUrl is required when defining custom models`
  // when the definition, the provider config AND the fallback model all lack a
  // baseUrl. azure-openai-responses ships `baseUrl: ""` on every one of its models
  // (the real endpoint comes from the credential), so not a single one of its models
  // is expressible through models.json. That makes the whole provider un-patchable —
  // and the decision is per PROVIDER, so it must be taken BEFORE looking at the dump
  // (see the RETIRE-ALL branch below).
  const pinnedHasBaseUrl = Object.values(old).some(
    (m) => typeof m.baseUrl === 'string' && m.baseUrl.length > 0,
  )
  const buckets = fresh[providerId]

  // RETIRE-ALL. A pinned provider whose models ALL lack a baseUrl cannot be patched
  // (models.json would need an invented endpoint), so nothing about it may be emitted
  // and every id the app can still be holding must be retired. The candidate set is
  // the GHOST RULE's (pinned ids ∪ previous patch ids ∪ previous retired ids) but,
  // unlike the diff below, NOTHING is subtracted: the dump's ids are retired too,
  // because "still upstream" does not make a model expressible when the provider has
  // no endpoint. This branch must sit above the `if (!buckets) continue` guard: when
  // upstream RENAMES a provider file (azure-openai-responses → azure), the pinned id
  // has no bucket at all, and skipping early was exactly how its 46 ids used to land
  // in neither the patch nor the retired list and stay offered forever.
  //
  // A pinned provider that is missing from the dump but DOES have real baseUrls keeps
  // the historical behaviour: nothing (see the `if (!buckets)` guard below).
  if (!pinnedHasBaseUrl) {
    // Reported in the run output: "no dump file" is the shape a renamed upstream file
    // takes, and a silent disappearance would be indistinguishable from a bug.
    if (buckets) unbindableProviders.add(providerId)
    else retireAllWithoutDump.add(providerId)
    const candidates = new Set(Object.keys(old))
    for (const id of previousPatchIds(providerId)) candidates.add(id)
    for (const id of previousRetiredIds(providerId)) candidates.add(id)
    const removed = [...candidates].sort()
    if (removed.length) retired[providerId] = removed
    stats.push({
      providerId,
      added: 0,
      changed: 0,
      retired: removed.length,
      // ids `removed` only because a previous revision shipped them
      ghosts: removed.filter((id) => !Object.hasOwn(old, id)).length,
    })
    continue
  }

  if (!buckets) continue // provider unknown to the pinned pi — handled separately (see README/report)
  const seen = new Set()
  const models = []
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
  if (models.length) patchProviders[providerId] = { models }

  // GHOST RULE. The candidate set is everything the app may still be holding:
  // the pinned ids, whatever the previous patch revision shipped, and whatever
  // the previous retired file already hid. Anything in that union the new dump
  // does not offer (as a `chat` model on an api the pinned pi can stream) is
  // retired. Sorted so the list is a byte-stable fixpoint: run N+1 reads run N's
  // files and reproduces them exactly, the set never grows on a re-run.
  const candidates = new Set(Object.keys(old))
  for (const id of previousPatchIds(providerId)) candidates.add(id)
  for (const id of previousRetiredIds(providerId)) candidates.add(id)
  const removed = [...candidates].filter((id) => !seen.has(id)).sort()
  if (removed.length) retired[providerId] = removed
  stats.push({
    providerId,
    added: models.filter((m) => !old[m.id]).length,
    changed: models.filter((m) => old[m.id]).length,
    retired: removed.length,
    // ids `removed` only because a previous revision shipped them
    ghosts: removed.filter((id) => !Object.hasOwn(old, id)).length,
  })
}

// ── providers the pinned pi does not ship (`providersNew`) ──────────────────
//
// Same dump, different destination. A provider in this table is not in the pinned
// catalog at all, so there is nothing to diff against and no ghost to union in:
// models.json creates the provider from scratch, every definition is required, and
// the provider entry itself must carry `name` + `baseUrl` (pi's `applyModelsJson()`
// requirement) plus `api` (so a definition that omits it still resolves).
const patchProvidersNew = {}
const newProviderStats = []
/** Table entries the dump has no file for — printed, never silently dropped. */
const missingNewProviders = new Set()
for (const spec of NEW_PROVIDERS) {
  if (Object.hasOwn(pinned.providers, spec.id)) {
    // The table is hand-written; a pinned pi that starts shipping one of these calls
    // for moving it to `providers`. Emitting it here would create a SECOND provider
    // entry for an id the runtime already has, so fail instead of guessing.
    console.error(
      `gen-model-catalog-patch: ${spec.id} is listed in NEW_PROVIDERS but the pinned pi already ships it —\n` +
        'move it to the `providers` path (and out of NEW_PROVIDERS) instead of creating it from models.json.',
    )
    process.exit(3)
  }
  if (spec.id.startsWith('custom_') || spec.id.startsWith('plugin_')) {
    console.error(`gen-model-catalog-patch: ${spec.id} is a user-owned provider namespace and cannot be emitted`)
    process.exit(3)
  }
  const buckets = fresh[spec.id]
  if (!buckets) {
    // The table names a provider this dump does not carry. That is legitimate for a
    // partial dump (the generator selfcheck feeds two-provider fixture dumps), but
    // it is also what a mis-typed id or a renamed upstream file looks like — so it
    // is reported, never silent, and the per-provider line is printed below.
    missingNewProviders.add(spec.id)
    continue
  }
  const ids = new Set()
  const models = []
  const skippedApis = new Set()
  for (const bucket of buckets) {
    // `bucket.api` is the dump's own api for this file; the spec's api is the one
    // models.json will use. They must agree — a provider whose dump moves to an api
    // the pinned pi cannot stream (`typesafe-system-one`) would be unusable.
    if (bucket.api !== spec.api) {
      skippedApis.add(bucket.api)
      continue
    }
    if (!pinned.apis.has(bucket.api)) {
      skippedApis.add(bucket.api)
      continue
    }
    for (const def of bucket.models) {
      // Only streamable chat models: `typesafe` is classifier-only for exactly this
      // reason and is excluded from the table above.
      if (def.type !== 'chat') continue
      if (def.api !== undefined && def.api !== spec.api) continue
      const safe = newProviderDef(def)
      if (!safe) continue
      if (ids.has(safe.id)) continue
      ids.add(safe.id)
      models.push(safe)
    }
  }
  if (skippedApis.size) {
    console.error(
      `gen-model-catalog-patch: ${spec.id} dump has buckets on unexpected api(s): ${[...skippedApis].sort().join(', ')}`,
    )
    process.exit(3)
  }
  if (models.length === 0) {
    console.error(`gen-model-catalog-patch: ${spec.id} produced no chat model definitions — refusing to emit an empty provider`)
    process.exit(3)
  }
  patchProvidersNew[spec.id] = {
    name: spec.name,
    baseUrl: spec.baseUrl,
    api: spec.api,
    ...(spec.oauth ? { oauth: spec.oauth } : {}),
    models,
  }
  newProviderStats.push({ providerId: spec.id, models: models.length, oauth: spec.oauth ?? null })
}

// ── providers whose endpoint the USER supplies (`providersUserEndpoint`) ─────
//
// A third lifecycle class, and a third destination key: the pinned pi does not ship
// the id (like `providersNew`) but the provider entry must NOT carry a baseUrl (unlike
// `providersNew`) — it is invalid without the user's endpoint, so `applyModelCatalogPatch()`
// writes it only once one is configured. Until then the provider is only a menu row.
//
// The dump bucket is selected BY API, not by file name: `azure.json` ships both an
// `azure-openai-responses` bucket (44 chat models) and an `openai-completions` bucket
// (`deepseek-v4-pro`). Only the entry's own api may be emitted — the other bucket's
// model would be streamed through a different wire protocol to the user's endpoint —
// so a second bucket is skipped and NAMED in the run output (reviewable, not fatal:
// upstream may add buckets we never emit, and failing the whole generation for that
// would be hostage to upstream's layout).
const patchProvidersUserEndpoint = {}
const userEndpointStats = []
/** `<providerId>: <api>(<n> models)` for every bucket skipped because its api is not the entry's. */
const skippedUserEndpointBuckets = []
const newProviderIds = new Set(NEW_PROVIDERS.map((spec) => spec.id))
for (const spec of USER_ENDPOINT_PROVIDERS) {
  if (Object.hasOwn(pinned.providers, spec.id)) {
    console.error(
      `gen-model-catalog-patch: ${spec.id} is listed in USER_ENDPOINT_PROVIDERS but the pinned pi already ships it —\n` +
        'an endpoint provider is a provider models.json CREATES; move it to the `providers` path instead.',
    )
    process.exit(3)
  }
  if (newProviderIds.has(spec.id)) {
    console.error(
      `gen-model-catalog-patch: ${spec.id} is listed in BOTH NEW_PROVIDERS and USER_ENDPOINT_PROVIDERS —\n` +
        'one id cannot be created once with a baked-in baseUrl and once without one.',
    )
    process.exit(3)
  }
  if (spec.id.startsWith('custom_') || spec.id.startsWith('plugin_')) {
    console.error(`gen-model-catalog-patch: ${spec.id} is a user-owned provider namespace and cannot be emitted`)
    process.exit(3)
  }
  if (typeof USER_ENDPOINT_VALIDATION_BASE_URLS[spec.id] !== 'string') {
    console.error(
      `gen-model-catalog-patch: ${spec.id} has no USER_ENDPOINT_VALIDATION_BASE_URLS entry — the patch cannot be\n` +
        'schema-validated without a placeholder baseUrl (add one; it is never written to the data module).',
    )
    process.exit(3)
  }
  const buckets = fresh[spec.id]
  if (!buckets) {
    console.error(
      `gen-model-catalog-patch: ${spec.id} is listed in USER_ENDPOINT_PROVIDERS but --new-dir has no ${spec.id}.json —\n` +
        'an endpoint provider with no models would be a dead menu row; fix the dump or the table.',
    )
    process.exit(3)
  }
  const ids = new Set()
  const models = []
  for (const bucket of buckets) {
    if (bucket.api !== spec.api) {
      skippedUserEndpointBuckets.push(`${spec.id}: ${bucket.api} (${bucket.models.length} models)`)
      continue
    }
    for (const def of bucket.models) {
      // Only streamable chat models — same rule as providersNew (image /
      // classifier entries must not land in a chat provider).
      if (def.type !== 'chat') continue
      if (def.api !== undefined && def.api !== spec.api) continue
      // The EXISTING whitelister: same field list as providersNew, and it drops
      // empty strings — which is how the dump's `baseUrl: ""` never reaches the
      // emitted definition. No second whitelister on purpose.
      const safe = newProviderDef(def)
      if (!safe) continue
      if (ids.has(safe.id)) continue
      ids.add(safe.id)
      models.push(safe)
    }
  }
  if (models.length === 0) {
    console.error(
      `gen-model-catalog-patch: ${spec.id} produced no chat model definitions on api ${spec.api} — refusing to emit an empty endpoint provider`,
    )
    process.exit(3)
  }
  patchProvidersUserEndpoint[spec.id] = { name: spec.name, api: spec.api, models }
  userEndpointStats.push({ providerId: spec.id, api: spec.api, models: models.length })
}

// An id that is both patched and retired would be appended to models.json and
// then hidden at every list exit. That is structurally impossible here (patch
// ids are a subset of `seen`, `removed` excludes `seen`), but assert it rather
// than trusting it — models.json is append-only, so a mistake is permanent.
//
// `providersNew` is checked against the retired file too: these providers are new,
// so a retired id for one of them could only come from a future revision that
// starts emitting them under `providers` — which is exactly the state to refuse.
for (const [providerId, entry] of Object.entries({ ...patchProviders, ...patchProvidersNew, ...patchProvidersUserEndpoint })) {
  const hidden = new Set(retired[providerId] ?? [])
  const clash = entry.models.map((m) => m.id).filter((id) => hidden.has(id))
  if (clash.length) {
    console.error(`gen-model-catalog-patch: ${providerId} would both patch and retire: ${clash.join(', ')}`)
    process.exit(3)
  }
}

const provenance = {
  source: args.source,
  generatedAt,
  baseline: pinned.label,
  ...(manifest?.generatedAt ? { catalogGeneratedAt: manifest.generatedAt } : {}),
  command,
}
const patchFile = {
  ...provenance,
  providers: patchProviders,
  providersNew: patchProvidersNew,
  providersUserEndpoint: patchProvidersUserEndpoint,
}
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
 *
 * All three classes are validated in one file, in the shape that class produces:
 * `providers` entries only gain a `models` array (the provider itself is a built-in),
 * `providersNew` entries are created whole (name/baseUrl/api/oauth + models), and
 * `providersUserEndpoint` entries are created whole EXCEPT for the baseUrl, which the
 * user supplies at run time — so they are validated here with a fixed placeholder
 * (`USER_ENDPOINT_VALIDATION_BASE_URLS`) that is never written into the data module
 * and never reaches models.json. Without it pi's composition would throw
 * `"baseUrl" is required`, which is precisely the constraint the real write path
 * enforces by only writing once an endpoint is configured.
 */
async function validateInjection(providers, providersNew, providersUserEndpoint) {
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
    for (const [providerId, entry] of Object.entries(providersNew)) {
      asWritten[providerId] = {
        name: entry.name,
        baseUrl: entry.baseUrl,
        ...(entry.api ? { api: entry.api } : {}),
        ...(entry.oauth ? { oauth: entry.oauth } : {}),
        models: entry.models,
      }
    }
    // Endpoint providers: the ONE difference is the placeholder baseUrl. It is
    // schema-legal on purpose (https, non-empty) and belongs to this temp file only.
    for (const [providerId, entry] of Object.entries(providersUserEndpoint)) {
      asWritten[providerId] = {
        name: entry.name,
        baseUrl: USER_ENDPOINT_VALIDATION_BASE_URLS[providerId],
        ...(entry.api ? { api: entry.api } : {}),
        models: entry.models,
      }
    }
    writeFileSync(file, JSON.stringify({ providers: asWritten }))
    const config = await ModelConfig.load(file)
    if (config.error) {
      console.error(`gen-model-catalog-patch: generated patch is not loadable by the pinned pi:\n${config.error}`)
      process.exit(3)
    }
    if (!Object.keys(providersNew).every((id) => config.getProvider(id) !== undefined)) {
      console.error('gen-model-catalog-patch: a providersNew entry vanished from the validated config')
      process.exit(3)
    }
    // The endpoint class is validated with a placeholder baseUrl, so the assertion is
    // that the config RESOLVES the id at all (a provider pi drops would silently take
    // all 44 endpoint models with it).
    if (!Object.keys(providersUserEndpoint).every((id) => config.getProvider(id) !== undefined)) {
      console.error('gen-model-catalog-patch: a providersUserEndpoint entry vanished from the validated config')
      process.exit(3)
    }
    return config.getProviderIds().length
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const validatedProviders = await validateInjection(patchProviders, patchProvidersNew, patchProvidersUserEndpoint)

const totalAdded = stats.reduce((a, s) => a + s.added, 0)
const totalChanged = stats.reduce((a, s) => a + s.changed, 0)
const totalRetired = stats.reduce((a, s) => a + s.retired, 0)
const totalGhosts = stats.reduce((a, s) => a + s.ghosts, 0)

console.log(`baseline (pinned) : ${pinned.label} — ${Object.keys(pinned.providers).length} providers, ${pinned.total} models, ${pinned.apis.size} apis`)
console.log(`source  (new)     : ${args.source}  ← ${args.newDir}`)
console.log(`generatedAt       : ${generatedAt}`)
if (manifest) {
  console.log(`dump manifest     : ok, ${manifest.verified} file hashes verified, upstream generatedAt ${manifest.generatedAt}`)
}
console.log(`patch             : +${totalAdded} new ids, ~${totalChanged} changed ids → ${patchModule.text.length} bytes`)
if (newProviderStats.length) {
  const newDefs = newProviderStats.reduce((a, s) => a + s.models, 0)
  console.log(
    `providersNew      : ${newProviderStats.length} providers the pinned pi does not ship, ${newDefs} definitions — ` +
      newProviderStats.map((s) => `${s.providerId}(${s.models}${s.oauth ? `, oauth:${s.oauth}` : ''})`).join(', '),
  )
}
if (missingNewProviders.size) {
  console.log(
    `providersNew      : ${missingNewProviders.size} table entr${missingNewProviders.size === 1 ? 'y' : 'ies'} with NO dump file in --new-dir, skipped — ${[...missingNewProviders].sort().join(', ')}`,
  )
}
if (userEndpointStats.length) {
  const endpointDefs = userEndpointStats.reduce((a, s) => a + s.models, 0)
  console.log(
    `providersUserEndpoint: ${userEndpointStats.length} provider${userEndpointStats.length === 1 ? '' : 's'} whose endpoint the user supplies, ` +
      `${endpointDefs} definitions, NO baseUrl — ` +
      userEndpointStats.map((s) => `${s.providerId}(${s.models}, api:${s.api})`).join(', '),
  )
}
if (skippedUserEndpointBuckets.length) {
  console.log(
    `providersUserEndpoint: skipped dump bucket(s) whose api is not the entry's: ${[...skippedUserEndpointBuckets].sort().join(', ')}`,
  )
}
console.log(`retired           : -${totalRetired} ids → ${retiredModule.text.length} bytes`)
if (totalGhosts) {
  console.log(
    `  of which ghosts : ${totalGhosts} ids a previous revision shipped that are gone from both the new dump and the pinned catalog`,
  )
}
console.log(`pinned pi schema  : injection validated (${validatedProviders} provider configs load)`)
if (droppedApis.size) {
  console.log(`skipped apis not streamable by the pinned pi: ${[...droppedApis].sort().join(', ')}`)
}
if (unbindableProviders.size) {
  console.log(`providers whose pinned catalog has no baseUrl (models.json cannot express them, patch skipped): ${[...unbindableProviders].sort().join(', ')}`)
}
if (retireAllWithoutDump.size) {
  console.log(
    `providers retired wholesale with NO dump file (pinned catalog has no baseUrl and upstream renamed/removed the file): ${[...retireAllWithoutDump].sort().join(', ')}`,
  )
}
const skippedProviders = Object.keys(fresh).filter((id) => !pinned.providers[id]).sort()
const emittedNew = new Set(Object.keys(patchProvidersNew))
const emittedUserEndpoint = new Set(Object.keys(patchProvidersUserEndpoint))
if (skippedProviders.length) {
  // Every dump provider the pinned pi does not ship is either CREATE-able (it must be
  // in NEW_PROVIDERS or USER_ENDPOINT_PROVIDERS, and then it was emitted above) or
  // deliberately left out with a written reason. Printing the three lists is what makes
  // the exclusion reviewable.
  const excluded = skippedProviders.filter((id) => !emittedNew.has(id) && !emittedUserEndpoint.has(id))
  console.log(
    `providers not in the pinned catalog: emitted as providersNew → ${[...emittedNew].join(', ') || '(none)'}; ` +
      `emitted as providersUserEndpoint → ${[...emittedUserEndpoint].join(', ') || '(none)'}; ` +
      `deliberately excluded → ${excluded.join(', ') || '(none)'}`,
  )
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
