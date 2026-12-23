#!/usr/bin/env node
/**
 * modelAuth models.json sync selfcheck — run:
 *   node apps/desktop/src/main/agent/modelAuth.modelsSync.selfcheck.mjs
 *
 * The runner scripts/run-selfchecks.mjs tries `node --import tsx <file>` first; the
 * TS modules used by Part 2 (./modelAuth.ts, ./modelCatalog/index.ts) need that
 * loader. Standalone run: node --import tsx apps/desktop/src/main/agent/modelAuth.modelsSync.selfcheck.mjs
 *
 * ── Part 1 ──
 * Proves a custom_* provider written in Fatiao's models.json shape is
 * visible to a fresh ModelRuntime (the RPC child path: no registerProvider).
 *
 * ── Part 2 ──
 * The generated model catalog overlay (src/main/agent/modelCatalog/, produced by
 * scripts/gen-model-catalog-patch.mjs):
 *   a. both data files are structurally sound (ids/apis/type, no user-owned providers),
 *   b. injecting the patch into models.json makes the pinned pi SEE the new ids and
 *      the corrected parameters — while keeping the file loadable by pi's own schema
 *      validator (pi discards an invalid models.json wholesale, which would also break
 *      custom_* resolution),
 *   c. re-running the sync is byte-identical,
 *   d. FATIAO_MODEL_CATALOG_PATCH=0 injects nothing and filters nothing,
 *   e. retired ids disappear from listRunnableChatOptions()/listModels rows, but never
 *      the model the user currently has selected,
 *   f. custom_* / plugin_* entries and unrelated models.json fields survive,
 *   g. pi-ai alignment: no gap (every patch id is live, every runtime id is pinned
 *      or patched) and no ghost (runtime − pinned − patch − retired is empty at
 *      both the provider walk and the list exit), retired ids really disappear
 *      from the list exit for real providers, and a retired id that IS the current
 *      selection still survives (all picked from the generated files at runtime).
 *
 * ── Part 3 ──
 * A brand-new data root (no agent/models.json at all) gets the overlay BEFORE its
 * first runtime is composed: ModelRuntime.create() reads models.json, so a sync that
 * only ran after construction left the first launch without the patched providers
 * (measured: 40 provider rows, 45 after a relaunch). Also a narrow source guard that
 * the sync call precedes ModelRuntime.create inside both runtime factories.
 *
 * Determinism: PI_OFFLINE=1 is set BEFORE pi is imported, which disables pi's remote
 * catalog refresh. Without it a live remote catalog adds models of its own and every
 * count below becomes machine/network dependent.
 */
process.env['PI_OFFLINE'] = '1'

import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeCredentialSync } from './credentials/encryptedStore.ts'

const here = dirname(fileURLToPath(import.meta.url))

const PROVIDER = 'custom_64a73f96-f13a-4123-9125-030a81572034'
const MODEL = 'deepseek-v4-flash'

const dir = mkdtempSync(join(tmpdir(), 'fatiao-models-sync-'))
const agent = join(dir, 'agent')
mkdirSync(agent, { recursive: true })

const modelsJson = {
  providers: {
    [PROVIDER]: {
      name: 'router',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      models: [
        {
          id: MODEL,
          name: 'router',
          api: 'openai-completions',
          reasoning: false,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    },
  },
}
writeFileSync(join(agent, 'models.json'), JSON.stringify(modelsJson, null, 2))
writeFileSync(
  join(agent, 'auth.json'),
  JSON.stringify({ [PROVIDER]: { type: 'api_key', key: 'sk-test-not-used' } }, null, 2),
)

let failed = 0
function check(name, ok, detail) {
  if (ok) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// every fixture goes in here so a failing assertion cannot leak a ~700 KB models.json
const scratchDirs = []
function makeFixture(label, { auth = {}, modelsJson = null, settings = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), `fatiao-models-sync-${label}-`))
  scratchDirs.push(root)
  const agent = join(root, 'agent')
  mkdirSync(agent, { recursive: true })
  // #166 moved the credential SoR from plaintext `agent/auth.json` to the sealed
  // `agent/credentials.enc` (`credentials/legacyAuthJson.ts` deliberately never
  // serves a literal key from auth.json). Seed the sealed store, i.e. the state a
  // real profile is in after the boot migration — plain node has no safeStorage,
  // so that migration aborts here. auth.json therefore gets the post-migration
  // STUB shape: a literal key there is unreadable anyway, and leaving one would
  // make the (aborting) boot migration roll the sealed entry back out again.
  for (const [providerId, credential] of Object.entries(auth)) {
    writeCredentialSync(root, providerId, credential)
  }
  const authStubs = Object.fromEntries(
    Object.keys(auth).map((providerId) => [providerId, { type: 'api_key', key: null, migrated: true }]),
  )
  writeFileSync(join(agent, 'auth.json'), JSON.stringify(authStubs, null, 2))
  if (modelsJson) writeFileSync(join(agent, 'models.json'), JSON.stringify(modelsJson, null, 2))
  if (settings) writeFileSync(join(root, 'settings.json'), JSON.stringify(settings, null, 2))
  return { root, modelsFile: join(agent, 'models.json') }
}

try {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  const rt = await ModelRuntime.create({
    authPath: join(agent, 'auth.json'),
    modelsPath: join(agent, 'models.json'),
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  const model = rt.getModel(PROVIDER, MODEL)
  check('getModel(custom_*, modelId) resolves', !!model, model ? '' : 'undefined')
  check('model.id', model?.id === MODEL, `got ${model?.id}`)
  check('model.provider', model?.provider === PROVIDER, `got ${model?.provider}`)
  check('hasConfiguredAuth', rt.hasConfiguredAuth(PROVIDER) === true)
  // round-trip: written file still {providers:{custom_*:...}}
  const disk = JSON.parse(readFileSync(join(agent, 'models.json'), 'utf8'))
  check('models.json top-level providers object', !!disk.providers?.[PROVIDER])
  check('provider.api openai-completions', disk.providers[PROVIDER].api === 'openai-completions')
} catch (err) {
  failed++
  console.log(`  FAIL runtime: ${err instanceof Error ? err.message : String(err)}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Part 2 — generated model catalog overlay
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n-- catalog overlay --')

// Load the generated overlays the same way the app does (a plain import of the
// ESM data modules) so this selfcheck also proves they are plain-node loadable.
const patch = (await import('./modelCatalog/model-catalog-patch.mjs')).default
const retiredFile = (await import('./modelCatalog/model-catalog-retired.mjs')).default
const catalog = await import('./modelCatalog/index.ts')
// Regression guard for the plain-node JSON-import breakage: the overlays must ship
// as .mjs data modules (three downstream selfchecks `node <file>` through modelAuth).
check(
  'overlays ship as ESM data modules and no stale .json remains',
  existsSync(join(here, 'modelCatalog', 'model-catalog-patch.mjs')) &&
    existsSync(join(here, 'modelCatalog', 'model-catalog-retired.mjs')) &&
    !existsSync(join(here, 'modelCatalog', 'model-catalog-patch.json')) &&
    !existsSync(join(here, 'modelCatalog', 'model-catalog-retired.json')),
)
const { getBuiltinModels, getBuiltinProviders } = await import('@earendil-works/pi-ai/providers/all')
// #119 host-owned `apikey_*` providers register in ensureCustomProvidersRegistered
// from a pure built-in catalog. They are a legitimate fourth class of runtime
// provider (neither pinned pi nor the generated overlay), so the gap/ghost walk
// must explain them — but only from the catalog, so an unknown apikey model still
// fails the alignment suite.
const { BUILTIN_API_KEY_PROVIDERS, API_KEY_PROVIDER_PREFIX } = await import('./apiKeyProviders/catalog.ts')
const apiKeyCatalogById = new Map(
  BUILTIN_API_KEY_PROVIDERS.map((p) => [p.providerId, new Set(p.models.map((m) => m.id))]),
)
const piAgentEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
const { ModelConfig } = await import(
  pathToFileURL(join(dirname(piAgentEntry), 'core', 'model-config.js')).href
)
const { setSettingsDataRoot, setMainSettings } = await import('../settings/store.ts')

// ── (a) data file shape ──────────────────────────────────────────────────────

const pinnedProviders = new Set(getBuiltinProviders())
const pinnedApis = new Set()
{
  const { registerBuiltInApiProviders, getApiProviders } = await import('@earendil-works/pi-ai/compat')
  registerBuiltInApiProviders()
  for (const p of getApiProviders()) pinnedApis.add(p.api)
}

check(
  'patch: provenance strings present',
  ['source', 'generatedAt', 'baseline', 'command'].every((k) => typeof patch[k] === 'string' && patch[k].length > 0),
)
check('patch: generatedAt is a date', /^\d{4}-\d{2}-\d{2}$/.test(String(patch.generatedAt)), String(patch.generatedAt))
check(
  'retired: provenance strings present',
  ['source', 'generatedAt', 'baseline', 'command'].every((k) => typeof retiredFile[k] === 'string' && retiredFile[k].length > 0),
)

const patchProviderIds = Object.keys(patch.providers ?? {})
const retiredProviderIds = Object.keys(retiredFile.retired ?? {})
check('patch: providers object non-empty', patchProviderIds.length > 0, `${patchProviderIds.length}`)
check(
  'patch: only built-in providers',
  patchProviderIds.every((id) => pinnedProviders.has(id) && !id.startsWith('custom_') && !id.startsWith('plugin_')),
  patchProviderIds.filter((id) => !pinnedProviders.has(id)).join(','),
)
check(
  'retired: only built-in providers',
  retiredProviderIds.every((id) => pinnedProviders.has(id) && !id.startsWith('custom_') && !id.startsWith('plugin_')),
  retiredProviderIds.filter((id) => !pinnedProviders.has(id)).join(','),
)
check(
  'supported apis are all registered by the pinned pi',
  catalog.SUPPORTED_MODEL_APIS.every((api) => pinnedApis.has(api)),
  catalog.SUPPORTED_MODEL_APIS.filter((a) => !pinnedApis.has(a)).join(','),
)
// pi's modelFromJson() throws when definition, provider config and fallback model
// all lack a baseUrl — azure-openai-responses ships "" everywhere, so its ids can
// never be patched through models.json. The generator must skip such providers.
check(
  'patch: every provider can actually carry a baseUrl in models.json',
  patchProviderIds.every((id) => getBuiltinModels(id).some((m) => typeof m.baseUrl === 'string' && m.baseUrl.length > 0)),
  patchProviderIds.filter((id) => !getBuiltinModels(id).some((m) => typeof m.baseUrl === 'string' && m.baseUrl.length > 0)).join(','),
)

let defCount = 0
const shapeProblems = []
const emptyStringFields = []
const duplicatedIds = []
for (const [providerId, entry] of Object.entries(patch.providers ?? {})) {
  const ids = new Set()
  for (const def of entry.models ?? []) {
    defCount++
    if (typeof def.id !== 'string' || def.id.length === 0) shapeProblems.push(`${providerId}: id`)
    if (def.type !== 'chat') shapeProblems.push(`${providerId}/${def.id}: type=${def.type}`)
    if (!catalog.SUPPORTED_MODEL_APIS.includes(def.api)) shapeProblems.push(`${providerId}/${def.id}: api=${def.api}`)
    // the pinned models.json schema rejects empty strings (minLength 1)
    for (const k of ['name', 'api', 'baseUrl']) {
      if (typeof def[k] === 'string' && def[k].length === 0) emptyStringFields.push(`${providerId}/${def.id}:${k}`)
    }
    if (ids.has(def.id)) duplicatedIds.push(`${providerId}/${def.id}`)
    ids.add(def.id)
  }
}
check('patch: every definition is a chat model with a supported api', shapeProblems.length === 0, shapeProblems.slice(0, 3).join(' | '))
check('patch: no empty-string name/api/baseUrl (pinned schema minLength 1)', emptyStringFields.length === 0, emptyStringFields.slice(0, 3).join(','))
check('patch: ids unique within a provider', duplicatedIds.length === 0, duplicatedIds.slice(0, 3).join(','))
check('patch: definitions present', defCount > 0, `${defCount} definitions`)
check(
  'retired: ids are non-empty strings',
  Object.values(retiredFile.retired ?? {}).every(
    (ids) => Array.isArray(ids) && ids.every((i) => typeof i === 'string' && i.length > 0),
  ),
)
check(
  'retired: no id is both patched and retired',
  Object.entries(retiredFile.retired ?? {}).every(([pid, ids]) => {
    const patchedIds = new Set((patch.providers?.[pid]?.models ?? []).map((m) => m.id))
    return ids.every((id) => !patchedIds.has(id))
  }),
)

// ── (b) injection + (c) idempotency on a fresh dataRoot ──────────────────────

// Same placeholder style as the Part 1 fixture above: never a real credential.
const KEY = '***'
const fx = makeFixture('overlay', {
  auth: { deepseek: { type: 'api_key', key: KEY }, anthropic: { type: 'api_key', key: KEY } },
  settings: { version: 2, customModels: [] },
})
setSettingsDataRoot(fx.root)

const modelAuth = await import('./modelAuth.ts')
modelAuth.setModelAuthDataRoot(fx.root)
modelAuth.invalidateModelAuthRuntime()
modelAuth.syncCustomModelsToModelsJson(fx.root)
const firstWrite = readFileSync(fx.modelsFile, 'utf8')

const cfg = await ModelConfig.load(fx.modelsFile)
check('injected models.json is schema-valid for the pinned pi', cfg.error === undefined, String(cfg.error).slice(0, 200))
check(
  'injected models.json keeps every patch provider',
  cfg.error === undefined && patchProviderIds.every((id) => cfg.getProvider(id) !== undefined),
  `loaded ${cfg.getProviderIds().length} providers, expected ${patchProviderIds.length}`,
)

const rt = await modelAuth.getModelAuthRuntime()

const countProblems = []
const paramProblems = []
for (const [providerId, entry] of Object.entries(patch.providers)) {
  const builtinIds = new Set(getBuiltinModels(providerId).map((m) => m.id))
  const added = entry.models.filter((m) => !builtinIds.has(m.id)).length
  const expected = builtinIds.size + added
  const have = rt.getModels(providerId)
  if (have.length !== expected) countProblems.push(`${providerId}: ${have.length} != ${expected}`)
  const byId = new Map(have.map((m) => [m.id, m]))
  for (const def of entry.models) {
    const got = byId.get(def.id)
    if (!got) {
      paramProblems.push(`${providerId}/${def.id}: missing from runtime`)
      continue
    }
    if (def.contextWindow !== undefined && got.contextWindow !== def.contextWindow) paramProblems.push(`${providerId}/${def.id}: contextWindow ${got.contextWindow} != ${def.contextWindow}`)
    if (def.maxTokens !== undefined && got.maxTokens !== def.maxTokens) paramProblems.push(`${providerId}/${def.id}: maxTokens ${got.maxTokens} != ${def.maxTokens}`)
    if (def.api !== undefined && got.api !== def.api) paramProblems.push(`${providerId}/${def.id}: api ${got.api} != ${def.api}`)
    if (def.baseUrl !== undefined && got.baseUrl !== def.baseUrl) paramProblems.push(`${providerId}/${def.id}: baseUrl ${got.baseUrl} != ${def.baseUrl}`)
    if (def.name !== undefined && got.name !== def.name) paramProblems.push(`${providerId}/${def.id}: name ${got.name} != ${def.name}`)
    if (def.cost !== undefined && JSON.stringify(got.cost) !== JSON.stringify(def.cost)) paramProblems.push(`${providerId}/${def.id}: cost mismatch`)
  }
}
check('runtime model count = pinned builtin + patch additions (every provider)', countProblems.length === 0, countProblems.slice(0, 3).join(' | '))
check('every patch definition is live in the runtime with its patch parameters', paramProblems.length === 0, paramProblems.slice(0, 3).join(' | '))

// a real same-id parameter change (not just a new id) must be observable
const pinnedNova2 = getBuiltinModels('amazon-bedrock').find((m) => m.id === 'amazon.nova-2-lite-v1:0')
const nova2 = rt.getModel('amazon-bedrock', 'amazon.nova-2-lite-v1:0')
check(
  'same-id override applies (amazon-bedrock/amazon.nova-2-lite-v1:0)',
  nova2 !== undefined && pinnedNova2.contextWindow !== 1000000 && nova2.contextWindow === 1000000 && nova2.maxTokens === 65535,
  `runtime ctx=${nova2?.contextWindow} max=${nova2?.maxTokens}`,
)
const newId = rt.getModel('deepseek', 'deepseek-flash')
check('new id from the newer catalog is selectable (deepseek/deepseek-flash)', newId !== undefined && newId.provider === 'deepseek', `got ${newId?.provider}`)

modelAuth.syncCustomModelsToModelsJson(fx.root)
check('re-sync is byte-identical (idempotent)', readFileSync(fx.modelsFile, 'utf8') === firstWrite)

// ── (f) unrelated fields / user-owned providers survive ──────────────────────

const fxKeep = makeFixture('preserve', {
  auth: {},
  settings: {
    version: 2,
    // a real custom_* model: the sync rebuilds custom_* from settings, so the
    // meaningful assertion is that the catalog patch adds NOTHING to it.
    customModels: [
      { id: 'custom_keepme', name: 'mine', baseUrl: 'https://example.invalid/v1', modelId: 'x' },
    ],
  },
  modelsJson: {
    topLevelUnknown: { keep: true },
    providers: {
      deepseek: {
        apiKey: 'keep-me',
        models: [
          {
            id: 'deepseek-flash',
            name: 'user-owned',
            api: 'openai-completions',
            baseUrl: 'https://example.invalid/v1',
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
      custom_keepme: {
        name: 'mine',
        baseUrl: 'https://example.invalid/v1',
        api: 'openai-completions',
        models: [{ id: 'x', name: 'x', api: 'openai-completions', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
      plugin_keepme: { name: 'pack', baseUrl: 'https://example.invalid/v1', api: 'openai-completions' },
    },
  },
})
setSettingsDataRoot(fxKeep.root)
modelAuth.setModelAuthDataRoot(fxKeep.root)
modelAuth.invalidateModelAuthRuntime()
modelAuth.syncCustomModelsToModelsJson(fxKeep.root)
const kept = JSON.parse(readFileSync(fxKeep.modelsFile, 'utf8'))
check('unknown top-level models.json keys survive', kept.topLevelUnknown?.keep === true)
check('other provider fields survive (deepseek.apiKey)', kept.providers.deepseek?.apiKey === 'keep-me')
check('custom_* provider rebuilt from settings, not patched', kept.providers.custom_keepme?.name === 'mine')
check('plugin_* provider untouched', kept.providers.plugin_keepme?.name === 'pack')
check(
  'custom_* holds only its own model (the patch never injects into it)',
  kept.providers.custom_keepme?.models?.length === 1 && kept.providers.custom_keepme.models[0].id === 'x',
  JSON.stringify(kept.providers.custom_keepme?.models?.map((m) => m.id)),
)
check('plugin_* got no injected models', kept.providers.plugin_keepme?.models === undefined)
check('user entry for a patched id is overwritten by the patch', kept.providers.deepseek.models.find((m) => m.id === 'deepseek-flash')?.name !== 'user-owned')
check('merged file is still schema-valid for the pinned pi', (await ModelConfig.load(fxKeep.modelsFile)).error === undefined)

// ── (d) kill switch ──────────────────────────────────────────────────────────

const fxOff = makeFixture('killswitch', { auth: {}, settings: { version: 2, customModels: [] } })
setSettingsDataRoot(fxOff.root)
modelAuth.setModelAuthDataRoot(fxOff.root)
modelAuth.invalidateModelAuthRuntime()
process.env['FATIAO_MODEL_CATALOG_PATCH'] = '0'
try {
  modelAuth.syncCustomModelsToModelsJson(fxOff.root)
} finally {
  delete process.env['FATIAO_MODEL_CATALOG_PATCH']
}
const offDisk = JSON.parse(readFileSync(fxOff.modelsFile, 'utf8'))
check('kill switch: no built-in provider is written', Object.keys(offDisk.providers ?? {}).length === 0, JSON.stringify(Object.keys(offDisk.providers ?? {})))
check(
  'kill switch: filtering disabled (list filter is a no-op)',
  catalog.filterRetiredModels('anthropic', [{ id: 'claude-opus-4-1' }], null, { FATIAO_MODEL_CATALOG_PATCH: '0' }).length === 1,
)
check('kill switch value "false" also disables', catalog.modelCatalogOverlayEnabled({ FATIAO_MODEL_CATALOG_PATCH: 'false' }) === false)
check('default (unset) enables the overlay', catalog.modelCatalogOverlayEnabled({}) === true)

// ── (e) retired filtering + "keep the current selection" ─────────────────────

// The fixtures above repointed the settings + runtime singletons; go back to the
// overlay fixture (it has deepseek/anthropic credentials).
setSettingsDataRoot(fx.root)
modelAuth.setModelAuthDataRoot(fx.root)
modelAuth.invalidateModelAuthRuntime()

const RETIRED = ['deepseek::deepseek-v4-flash', 'anthropic::claude-opus-4-1']
const LIVE = ['deepseek::deepseek-v4-pro', 'deepseek::deepseek-flash', 'anthropic::claude-opus-5']
for (const pair of RETIRED) {
  const [pid, id] = pair.split('::')
  check(`${pid}/${id} is in the generated retired list`, catalog.isModelRetired(pid, id) === true)
}
check('a live id is not retired', catalog.isModelRetired('deepseek', 'deepseek-v4-pro') === false)

const anthropicModels = rt.getModels('anthropic')
check('filterRetiredModels drops a retired id', !catalog.filterRetiredModels('anthropic', anthropicModels, null).some((m) => m.id === 'claude-opus-4-1'))
check(
  'filterRetiredModels keeps the current selection',
  catalog.filterRetiredModels('anthropic', anthropicModels, { providerId: 'anthropic', modelId: 'claude-opus-4-1' }).some((m) => m.id === 'claude-opus-4-1'),
)
check('filterRetiredModels ignores custom_* (never filtered)', catalog.filterRetiredModels('custom_x', [{ id: 'claude-opus-4-1' }], null).length === 1)
check(
  'filterRetiredModelRows keeps the caller keep (listModels IPC path)',
  catalog
    .filterRetiredModelRows(
      [
        { providerId: 'anthropic', id: 'claude-opus-4-1' },
        { providerId: 'anthropic', id: 'claude-opus-5' },
        { providerId: 'custom_x', id: 'claude-opus-4-1' },
      ],
      { providerId: 'anthropic', modelId: 'claude-opus-4-1' },
    )
    .map((r) => `${r.providerId}/${r.id}`)
    .join(',') === 'anthropic/claude-opus-4-1,anthropic/claude-opus-5,custom_x/claude-opus-4-1',
)

// selection pointing at neither retired id → both disappear from the runnable list
setMainSettings({ llmProvider: 'deepseek', llmModel: 'deepseek-v4-pro', lastModel: null })
let options = await modelAuth.listRunnableChatOptions()
const values = new Set(options.map((o) => `${o.providerId}::${o.modelId}`))
check('listRunnableChatOptions hides retired ids', RETIRED.every((v) => !values.has(v)), [...values].filter((v) => RETIRED.includes(v)).join(','))
check('listRunnableChatOptions keeps live ids', LIVE.every((v) => values.has(v)), LIVE.filter((v) => !values.has(v)).join(','))
check(
  'listRunnableChatOptions keeps every custom_/plugin_ option',
  options.every((o) => !catalog.retiredModelIds(o.providerId).includes(o.modelId)),
)

// selection IS the retired id → it must survive (else the Select falls back to options[0])
setMainSettings({ llmProvider: 'anthropic', llmModel: 'claude-opus-4-1' })
options = await modelAuth.listRunnableChatOptions()
check(
  'selected retired model survives listRunnableChatOptions',
  options.some((o) => o.providerId === 'anthropic' && o.modelId === 'claude-opus-4-1'),
)
check(
  'currentModelSelections reports the settings selection',
  modelAuth.currentModelSelections().some((s) => s.providerId === 'anthropic' && s.modelId === 'claude-opus-4-1'),
)

// lastModel is honoured too (agent:run path)
setMainSettings({ llmProvider: 'deepseek', llmModel: 'deepseek-v4-pro', lastModel: { providerId: 'anthropic', modelId: 'claude-opus-4-1' } })
options = await modelAuth.listRunnableChatOptions()
check('lastModel selection also survives', options.some((o) => o.providerId === 'anthropic' && o.modelId === 'claude-opus-4-1'))

// ── catalog completeness (pi-ai alignment) ───────────────────────────────────

console.log('\n-- catalog completeness (pi-ai alignment) --')

// Same overlay fixture shape as above, but with credentials for every provider in
// the generated retired file: the list exit (listRunnableChatOptions) only walks
// providers that HAVE auth, so without these the "hidden" assertions would pass
// vacuously for every provider except deepseek/anthropic.
const alignAuth = { deepseek: { type: 'api_key', key: KEY }, anthropic: { type: 'api_key', key: KEY } }
for (const pid of retiredProviderIds) alignAuth[pid] = { type: 'api_key', key: KEY }
// …and for the providers the overlay CREATES (`providersNew`): a configured one must
// show up in the list exit, else the provider exists but the user can never pick it.
for (const pid of Object.keys(patch.providersNew ?? {})) alignAuth[pid] = { type: 'api_key', key: KEY }
// …and for the THIRD class (`providersUserEndpoint`): those providers only exist in
// models.json while the user's endpoint is configured, so the fixture must carry one
// (settings.json) AND a credential — otherwise they are absent from the runtime and
// the alignment suite below would be vacuous for them (a green run proving nothing).
const endpointProviderIds = Object.keys(patch.providersUserEndpoint ?? {})
for (const pid of endpointProviderIds) alignAuth[pid] = { type: 'api_key', key: KEY }
const alignSettings = { version: 2, customModels: [] }
for (const pid of endpointProviderIds) {
  // 1.3.0 dumps a single endpoint provider; its probe URL is schema-legal and local.
  alignSettings.azureEndpoint = { endpoint: `https://align-${pid}.openai.azure.com` }
}
const fxAlign = makeFixture('align', { auth: alignAuth, settings: alignSettings })
setSettingsDataRoot(fxAlign.root)
modelAuth.setModelAuthDataRoot(fxAlign.root)
modelAuth.invalidateModelAuthRuntime()
modelAuth.syncCustomModelsToModelsJson(fxAlign.root)
// a live (never retired) selection, so "hidden" below cannot be explained by the
// keep-the-current-selection exemption
setMainSettings({ llmProvider: 'deepseek', llmModel: 'deepseek-v4-pro', lastModel: null })
const alignRt = await modelAuth.getModelAuthRuntime()

// The pinned catalog is the oracle and the dump is outside the repo, so the
// self-contained equivalent of "no gap" is: patch ⊆ runtime ⊆ pinned ∪ patch.
// `providersNew` is the other half of the overlay: providers the pinned pi does not
// ship, created from scratch through models.json (an id that lands here is as
// "explained" as a patched one — same merge, same list exits). The THIRD class,
// `providersUserEndpoint`, is explained the same way once its endpoint is
// configured: its models DO reach models.json (and therefore the runtime), so it
// must be part of the union or the two predicates below would flag 44 live ids as
// unexplained/ghost.
const newProviderIds = Object.keys(patch.providersNew ?? {})
const patchIdsByProvider = new Map(
  [...new Set([...patchProviderIds, ...newProviderIds, ...endpointProviderIds])].map((pid) => [
    pid,
    new Set([
      ...(patch.providers?.[pid]?.models ?? []).map((m) => m.id),
      ...(patch.providersNew?.[pid]?.models ?? []).map((m) => m.id),
      ...(patch.providersUserEndpoint?.[pid]?.models ?? []).map((m) => m.id),
    ]),
  ]),
)
const pinnedIds = (pid) => new Set(getBuiltinModels(pid).map((m) => m.id))

// (1a) every patch id is live in the runtime, and no runtime id is missing from
// pinned ∪ patch (the count assertion above only covers the patch side).
const deadPatchIds = []
const unexplainedRuntimeIds = []
for (const [pid, ids] of patchIdsByProvider) {
  const live = new Set(alignRt.getModels(pid).map((m) => m.id))
  for (const id of ids) if (!live.has(id)) deadPatchIds.push(`${pid}/${id}`)
}
for (const p of alignRt.getProviders()) {
  const pinned = pinnedIds(p.id)
  const patched = patchIdsByProvider.get(p.id) ?? new Set()
  const hostOwned = apiKeyCatalogById.get(p.id) ?? new Set()
  for (const m of alignRt.getModels(p.id)) if (!pinned.has(m.id) && !patched.has(m.id) && !hostOwned.has(m.id)) unexplainedRuntimeIds.push(`${p.id}/${m.id}`)
}
check('every patch id is live in the runtime', deadPatchIds.length === 0, deadPatchIds.slice(0, 5).join(','))
check(
  'no runtime id is missing from pinned builtins ∪ patch ∪ host-owned apikey catalog',
  unexplainedRuntimeIds.length === 0,
  unexplainedRuntimeIds.slice(0, 5).join(','),
)
const apiKeyRuntimeIds = alignRt.getProviders().map((p) => p.id).filter((id) => id.startsWith(API_KEY_PROVIDER_PREFIX))
check(
  'host-owned apikey_* providers are live and explained by the built-in catalog',
  apiKeyRuntimeIds.length > 0 && apiKeyRuntimeIds.every((id) => apiKeyCatalogById.has(id)),
  apiKeyRuntimeIds.filter((id) => !apiKeyCatalogById.has(id)).join(','),
)

// (1c) NO GHOST — an offered id must be a pinned built-in, an aligned patch id or
// explicitly retired; anything else is a dead model the settings list would offer
// (models.json is merge-only, so an id dropped from the patch lingers forever).
// This walks the runtime provider by provider on purpose: the auth-gated list exit
// below only covers providers the fixture has credentials for.
const ghostPairs = []
for (const p of alignRt.getProviders()) {
  const pinned = pinnedIds(p.id)
  const patched = patchIdsByProvider.get(p.id) ?? new Set()
  const hostOwned = apiKeyCatalogById.get(p.id) ?? new Set()
  const retiredIds = new Set(retiredFile.retired?.[p.id] ?? [])
  for (const m of alignRt.getModels(p.id)) {
    if (!pinned.has(m.id) && !patched.has(m.id) && !hostOwned.has(m.id) && !retiredIds.has(m.id)) ghostPairs.push(`${p.id}/${m.id}`)
  }
}
check(
  'no ghost ids: runtime − pinned − patch − host-owned apikey catalog − retired is empty (every provider)',
  ghostPairs.length === 0,
  `${ghostPairs.length} ghost id(s): ${ghostPairs.slice(0, 5).join(',')}`,
)

// (1b) `providersNew` — providers the pinned pi does not ship, created by the overlay.
// They must reach the runtime with exactly the patch's model count, else settings would
// list a provider that cannot be called.
const newProviderProblems = []
for (const [pid, entry] of Object.entries(patch.providersNew ?? {})) {
  const live = alignRt.getModels(pid).length
  const want = (entry.models ?? []).length
  if (live !== want) newProviderProblems.push(`${pid}: ${live}!=${want}`)
  if (alignRt.getModel(pid, entry.models?.[0]?.id) === undefined) newProviderProblems.push(`${pid}: first id unresolved`)
}
check(
  `providersNew providers exist in the runtime with their full model list (${Object.keys(patch.providersNew ?? {}).length})`,
  newProviderProblems.length === 0,
  newProviderProblems.slice(0, 5).join(','),
)

// (1b') `providersUserEndpoint` — the third class, and the reason the two predicates
// above union it in. A configured endpoint provider must really be IN the runtime
// with its full model list (and offered at the list exit), else this fixture would
// make the alignment suite vacuous for it while looking green.
const endpointProviderProblems = []
for (const [pid, entry] of Object.entries(patch.providersUserEndpoint ?? {})) {
  const live = alignRt.getModels(pid).length
  const want = (entry.models ?? []).length
  if (live !== want) endpointProviderProblems.push(`${pid}: ${live}!=${want}`)
  if (alignRt.getProvider(pid) === undefined) endpointProviderProblems.push(`${pid}: provider absent`)
}
check(
  `providersUserEndpoint providers exist in the runtime with their full model list (${endpointProviderIds.length})`,
  endpointProviderIds.length > 0 && endpointProviderProblems.length === 0,
  endpointProviderIds.length === 0
    ? 'patch.providersUserEndpoint is empty (fixture cannot exercise the union)'
    : endpointProviderProblems.slice(0, 5).join(','),
)

const alignOptions = await modelAuth.listRunnableChatOptions()
// a configured `providersNew` provider must be pickable, not just present
const newNotPickable = Object.keys(patch.providersNew ?? {}).filter(
  (pid) => !alignOptions.some((o) => o.providerId === pid),
)
check(
  'every configured providersNew provider is offered at the list exit',
  newNotPickable.length === 0,
  newNotPickable.join(','),
)

// …same for the endpoint class: a configured endpoint provider that never reaches
// the list exit is a provider the user can configure but not call.
const endpointNotPickable = endpointProviderIds.filter(
  (pid) => !alignOptions.some((o) => o.providerId === pid),
)
check(
  'every configured providersUserEndpoint provider is offered at the list exit',
  endpointProviderIds.length > 0 && endpointNotPickable.length === 0,
  endpointProviderIds.length === 0 ? 'no endpoint provider in the patch' : endpointNotPickable.join(','),
)

const optionGhosts = alignOptions
  .filter((o) => !pinnedIds(o.providerId).has(o.modelId) && !(patchIdsByProvider.get(o.providerId)?.has(o.modelId) ?? false))
  .map((o) => `${o.providerId}/${o.modelId}`)
check(
  'listRunnableChatOptions offers no id outside pinned ∪ patch (second check)',
  optionGhosts.length === 0,
  optionGhosts.slice(0, 5).join(','),
)

// (2) retired ids are really hidden at the list exit — data-driven from the
// generated retired file (never hardcoded, so it survives the next regeneration).
// A retired id only proves anything when the pinned pi still ships it (otherwise it
// was never listable at all), so the candidates are retired ∩ runtime.
const retiredLeaks = []
const hiddenProviders = []
for (const [pid, ids] of Object.entries(retiredFile.retired ?? {})) {
  if (ids.length === 0 || !alignRt.hasConfiguredAuth(pid)) continue
  const listable = new Set(alignRt.getModels(pid).map((m) => m.id))
  const candidates = ids.filter((id) => listable.has(id))
  if (candidates.length === 0) continue
  const offered = new Set(alignOptions.filter((o) => o.providerId === pid).map((o) => o.modelId))
  const leaked = candidates.filter((id) => offered.has(id))
  if (leaked.length > 0) retiredLeaks.push(...leaked.map((id) => `${pid}/${id}`))
  else hiddenProviders.push(`${pid} (${candidates.length})`)
}
const [firstRetiredProvider, firstRetiredIds] = Object.entries(retiredFile.retired ?? {}).find(([, ids]) => ids.length > 0) ?? []
const firstOffered = new Set(alignOptions.filter((o) => o.providerId === firstRetiredProvider).map((o) => o.modelId))
const firstVisible = (firstRetiredIds ?? []).filter((id) => alignRt.getModel(firstRetiredProvider, id) !== undefined)
check(
  `retired ids of the first non-empty retired provider are hidden at the list exit (${firstRetiredProvider})`,
  firstVisible.length > 0 && firstVisible.every((id) => !firstOffered.has(id)),
  firstVisible.length === 0 ? `${firstRetiredProvider}: no retired id is still in the runtime` : firstVisible.filter((id) => firstOffered.has(id)).join(','),
)
check(
  'retired ids are hidden at the list exit for at least three different providers',
  retiredLeaks.length === 0 && hiddenProviders.length >= 3,
  retiredLeaks.length > 0 ? `leaked ${retiredLeaks.slice(0, 5).join(',')}` : `only ${hiddenProviders.length} provider(s): ${hiddenProviders.join(',')}`,
)

// (3) selection safety: a retired id the user already has selected must survive the
// list exit (else the Select falls back to options[0]). Picked from the retired file
// so it keeps working after the next regeneration — the hardcoded case above does not.
const [keepProvider, keepIds] = Object.entries(retiredFile.retired ?? {}).find(
  ([pid, ids]) => alignRt.hasConfiguredAuth(pid) && ids.some((id) => alignRt.getModel(pid, id) !== undefined),
) ?? []
const keepModel = keepIds?.find((id) => alignRt.getModel(keepProvider, id) !== undefined)
setMainSettings({ llmProvider: keepProvider, llmModel: keepModel, lastModel: null })
const keptOptions = await modelAuth.listRunnableChatOptions()
check(
  'selection safety: a retired id set as the current selection survives listRunnableChatOptions',
  !!keepModel && keptOptions.some((o) => o.providerId === keepProvider && o.modelId === keepModel),
  `${keepProvider}/${keepModel}`,
)

// ─────────────────────────────────────────────────────────────────────────────
// Part 3 — fresh data root: the overlay must hit disk BEFORE the runtime reads it
// ─────────────────────────────────────────────────────────────────────────────

console.log('\n-- fresh data root (write-before-create) --')

// Measured on a real install: a brand-new data root has no agent/models.json yet.
// ModelRuntime.create() READS that file, so the overlay has to be written before the
// runtime is composed. When the sync ran only inside ensureCustomProvidersRegistered()
// the FIRST runtime composed from the pre-overlay file (40 provider rows instead of 45)
// and only a relaunch — the file now on disk — reached the full catalog.
const fxFresh = makeFixture('fresh', { auth: {}, settings: { version: 2, customModels: [] } })
setSettingsDataRoot(fxFresh.root)
modelAuth.setModelAuthDataRoot(fxFresh.root)
modelAuth.invalidateModelAuthRuntime()
check('fresh root really has no agent/models.json before the first runtime', !existsSync(fxFresh.modelsFile))

// No manual syncCustomModelsToModelsJson() here on purpose: the runtime factory must
// do it itself, otherwise the gate would be testing the fixture, not the code.
const freshRt = await modelAuth.getModelAuthRuntime()
check('the first runtime for a fresh root wrote agent/models.json', existsSync(fxFresh.modelsFile))

const freshNewProviderIds = Object.keys(patch.providersNew ?? {})
check('patch.providersNew is non-empty (this gate is not vacuous)', freshNewProviderIds.length > 0, `${freshNewProviderIds.length}`)
const freshLiveProviders = new Set(freshRt.getProviders().map((p) => p.id))
const freshMissingProviders = freshNewProviderIds.filter((pid) => !freshLiveProviders.has(pid))
const freshNewCountProblems = []
for (const pid of freshNewProviderIds) {
  if (!freshLiveProviders.has(pid)) continue
  const live = freshRt.getModels(pid).length
  const want = (patch.providersNew[pid].models ?? []).length
  if (live !== want) freshNewCountProblems.push(`${pid}: ${live}!=${want}`)
}
check(
  `first runtime of a fresh root lists every patch.providersNew provider (${freshNewProviderIds.join(', ')})`,
  freshMissingProviders.length === 0,
  `missing: ${freshMissingProviders.join(',')} (runtime has ${freshLiveProviders.size} providers)`,
)
check(
  'first runtime of a fresh root carries the full patch model count for every providersNew provider',
  freshNewCountProblems.length === 0,
  freshNewCountProblems.join(','),
)

// …and one patched BUILT-IN provider: the overlay also appends/overrides ids of
// providers the pinned pi already ships, so its patch model count must be live too.
// Picked data-driven (first provider whose patch adds at least one new id).
const freshBuiltin = Object.entries(patch.providers ?? {}).find(([pid, entry]) => {
  const pinned = getBuiltinModels(pid)
  if (pinned.length === 0) return false
  const pinnedIds = new Set(pinned.map((m) => m.id))
  return (entry.models ?? []).some((m) => !pinnedIds.has(m.id))
})
check('a patched built-in provider that adds ids exists (this gate is not vacuous)', !!freshBuiltin, Object.keys(patch.providers ?? {}).length + ' patched providers')
if (freshBuiltin) {
  const [freshBuiltinId, freshBuiltinEntry] = freshBuiltin
  const pinnedIds = new Set(getBuiltinModels(freshBuiltinId).map((m) => m.id))
  const added = (freshBuiltinEntry.models ?? []).filter((m) => !pinnedIds.has(m.id)).length
  const expected = pinnedIds.size + added
  const liveModels = freshRt.getModels(freshBuiltinId)
  const liveIds = new Set(liveModels.map((m) => m.id))
  const missingPatchIds = (freshBuiltinEntry.models ?? []).filter((m) => !liveIds.has(m.id)).map((m) => m.id)
  check(
    `first runtime of a fresh root has the patched built-in provider's full model count (${freshBuiltinId}: ${pinnedIds.size} pinned + ${added} patched)`,
    liveModels.length === expected && missingPatchIds.length === 0,
    `live ${liveModels.length}, expected ${expected}${missingPatchIds.length ? `, missing ${missingPatchIds.slice(0, 3).join(',')}` : ''}`,
  )
}

// ── static guard: the write must precede the read in BOTH runtime factories ──
// ModelRuntime.create() reads models.json, so a sync AFTER it is exactly the
// regression above — and it is invisible to every runtime assertion that arrives
// through a path which pre-syncs. Narrow on purpose: per factory body, one index
// comparison, plus "the sync never calls back into a factory" (no recursion).
{
  const src = readFileSync(join(here, 'modelAuth.ts'), 'utf8')
  const factoryBounds = [
    ['getModelAuthRuntime', 'export function invalidateModelAuthRuntime'],
    ['createRunModelRuntime', 'export function resolveLegacyRunOverride'],
  ]
  const orderProblems = []
  for (const [fn, endMarker] of factoryBounds) {
    const start = src.indexOf(`function ${fn}(`)
    if (start < 0) {
      orderProblems.push(`${fn}: factory not found`)
      continue
    }
    const end = src.indexOf(endMarker, start)
    const body = src.slice(start, end < 0 ? undefined : end)
    const syncAt = body.indexOf('syncCustomModelsToModelsJson(root)')
    const createAt = body.indexOf('ModelRuntime.create(')
    if (syncAt < 0) orderProblems.push(`${fn}: no syncCustomModelsToModelsJson(root) call`)
    else if (createAt < 0) orderProblems.push(`${fn}: no ModelRuntime.create() call`)
    else if (syncAt > createAt) orderProblems.push(`${fn}: sync after ModelRuntime.create`)
  }
  check('syncCustomModelsToModelsJson(root) precedes ModelRuntime.create() in both runtime factories', orderProblems.length === 0, orderProblems.join(' | '))

  const syncStart = src.indexOf('export function syncCustomModelsToModelsJson(')
  const syncBody = syncStart < 0 ? '' : src.slice(syncStart, src.indexOf('export async function ensureCustomProvidersRegistered', syncStart))
  check(
    'syncCustomModelsToModelsJson never calls getModelAuthRuntime/createRunModelRuntime (no recursion)',
    syncStart >= 0 && syncBody.length > 0 && !syncBody.includes('getModelAuthRuntime') && !syncBody.includes('createRunModelRuntime'),
    syncStart < 0 ? 'sync function not found' : 'sync body references a runtime factory',
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Part 4 — plugin-provider DNS: concurrent, cached, bounded
// ─────────────────────────────────────────────────────────────────────────────
//
// ~12 enabled provider packs each needed a `dns.lookup` before it could register.
// Run row by row on a slow/blocked resolver that stalled modelAuthListModels /
// modelAuthStatus / modelAuthListProviders AND every new sandbox worker's first
// createRunModelRuntime (measured 10.6s, 40s cold). Two halves fixed here:
//   • modelAuth awaits the rows concurrently (same order, same skips),
//   • urlGuard bounds each lookup (2500ms) and caches verdicts (60s ok / 5s fail).
// The lookup is injected (`setDnsLookupForTest`) so the timing is deterministic.

console.log('\n-- plugin-provider DNS fan-out --')

const { setDnsLookupForTest, clearDnsCacheForTest, assertResolvedIp } = await import('../tools/urlGuard.ts')

const FAKE_IP = '93.184.216.34'

/** Fake ModelRuntime: only the members ensureCustomProvidersRegistered touches. */
function makeFakeRuntime() {
  const providers = []
  const registered = new Map()
  const keys = new Map()
  const removals = []
  return {
    registered,
    keys,
    removals,
    getProviders: () => providers,
    registerProvider(id, cfg) {
      registered.set(id, cfg)
      const at = providers.findIndex((p) => p.id === id)
      const entry = { id, name: cfg.name ?? id, baseUrl: cfg.baseUrl, auth: cfg.oauth ? { oauth: cfg.oauth } : {} }
      if (at >= 0) Object.assign(providers[at], entry)
      else providers.push(entry)
    },
    unregisterProvider(id) {
      registered.delete(id)
      const at = providers.findIndex((p) => p.id === id)
      if (at >= 0) providers.splice(at, 1)
    },
    async setRuntimeApiKey(id, key) {
      keys.set(id, key)
    },
    async removeRuntimeApiKey(id) {
      removals.push(id)
      keys.delete(id)
    },
  }
}

/** Write one provider pack into a data root. */
function writePack(root, slug, provider) {
  const dir = join(root, 'agent', 'plugins', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({ id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['provider'] }),
  )
  writeFileSync(join(dir, 'provider.json'), JSON.stringify(provider))
  return dir
}

const SLOW_MS = 150
const HOSTS = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, '0')}.example.test`)

// ── (a) IP literals never touch DNS ──
{
  let lookups = 0
  setDnsLookupForTest(async () => {
    lookups++
    return [FAKE_IP]
  })
  const v = await assertResolvedIp('127.0.0.1')
  check('(a) IP literals return ok without a DNS lookup', v.ok === true && lookups === 0, `lookups=${lookups}`)
}

// ── (b) concurrent lookups for ONE host dedupe into a single query ──
{
  let lookups = 0
  setDnsLookupForTest(async () => {
    lookups++
    await new Promise((r) => setTimeout(r, 20))
    return [FAKE_IP]
  })
  const all = await Promise.all([assertResolvedIp('same.test'), assertResolvedIp('same.test'), assertResolvedIp('same.test')])
  check(
    '(b) three concurrent lookups of the same host issue one DNS query',
    lookups === 1 && all.every((v) => v.ok === true),
    `lookups=${lookups}`,
  )
}

// ── (c) a stalled resolver is bounded, never left to the OS DNS timeout ──
{
  setDnsLookupForTest(() => new Promise(() => {}))
  // the bound's timer is unref'd on purpose (never keeps Node alive on quit), so the
  // test has to hold the loop open itself
  const keepAlive = setInterval(() => {}, 100)
  const t0 = Date.now()
  const v = await assertResolvedIp('stalled.test')
  const ms = Date.now() - t0
  clearInterval(keepAlive)
  check(
    `(c) a stalled lookup is bounded (${ms}ms, resolver never answers)`,
    v.ok === false && ms >= 2000 && ms <= 4000,
    `ok=${v.ok} ms=${ms}`,
  )
}

// ── (d) 12 slow provider hosts register CONCURRENTLY (order preserved) ──
const dnsRoot = mkdtempSync(join(tmpdir(), 'fatiao-models-sync-dns-'))
scratchDirs.push(dnsRoot)
setSettingsDataRoot(dnsRoot)
modelAuth.setModelAuthDataRoot(dnsRoot)
const dnsSlugs = HOSTS.map((_, i) => `p${String(i).padStart(2, '0')}`)
for (const [i, host] of HOSTS.entries()) {
  writePack(dnsRoot, dnsSlugs[i], { baseUrl: `https://${host}/v1`, models: [{ id: 'm' }] })
}
{
  let active = 0
  let peak = 0
  const seen = []
  setDnsLookupForTest(async (host) => {
    seen.push(host)
    active++
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, SLOW_MS))
    active--
    return [FAKE_IP]
  })
  const rt = makeFakeRuntime()
  const t0 = Date.now()
  await modelAuth.ensureCustomProvidersRegistered(rt, dnsRoot)
  const ms = Date.now() - t0
  const ids = [...rt.registered.keys()].filter((id) => id.startsWith('plugin_'))
  check(
    `(d) 12 slow providers resolve in ~one host time (${ms}ms, peak ${peak} concurrent, sequential would be ~${12 * SLOW_MS}ms)`,
    ms < 900 && peak === 12 && seen.length === 12,
    `ms=${ms} peak=${peak} lookups=${seen.length}`,
  )
  check(
    '(d) every slow provider still registered, in enabled (index) order',
    ids.length === 12 && ids.map((id) => id.slice('plugin_'.length)).join(',') === dnsSlugs.join(','),
    ids.join(','),
  )
}

// ── (e) the second registration inside the TTL does ZERO lookups ──
{
  let lookups = 0
  setDnsLookupForTest(async () => {
    lookups++
    await new Promise((r) => setTimeout(r, SLOW_MS))
    return [FAKE_IP]
  })
  const warmRt = makeFakeRuntime()
  await modelAuth.ensureCustomProvidersRegistered(warmRt, dnsRoot)
  const before = lookups
  const t0 = Date.now()
  const rt2 = makeFakeRuntime()
  await modelAuth.ensureCustomProvidersRegistered(rt2, dnsRoot)
  const ms = Date.now() - t0
  check(
    `(e) re-registration inside the TTL hits the DNS cache (${ms}ms, ${lookups - before} lookups)`,
    lookups - before === 0 && ms < 300 && [...rt2.registered.keys()].filter((id) => id.startsWith('plugin_')).length === 12,
    `lookups=${lookups - before} ms=${ms}`,
  )
}

// ── (f) one unresolvable host skips itself, siblings still register ──
{
  clearDnsCacheForTest()
  let lookups = 0
  setDnsLookupForTest(async (host) => {
    lookups++
    await new Promise((r) => setTimeout(r, 20))
    return host === 'p05.example.test' ? [] : [FAKE_IP]
  })
  const rt = makeFakeRuntime()
  await modelAuth.ensureCustomProvidersRegistered(rt, dnsRoot)
  const ids = [...rt.registered.keys()].filter((id) => id.startsWith('plugin_'))
  check(
    '(f) an unresolvable provider is skipped, the other 11 still register',
    !ids.includes('plugin_p05') && ids.length === 11,
    ids.join(','),
  )
  // the FAIL verdict is cached too (5s) — a retry must not re-query
  const before = lookups
  const v = await assertResolvedIp('p05.example.test')
  check('(f) the failure verdict is cached (no second query inside the fail TTL)', v.ok === false && lookups === before, `lookups=${lookups - before}`)
}

// ── (g) an unconfigured config-key pack pays NO runtime-key removal ──────
// `removeRuntimeApiKey()` awaits a full availability refresh, and ~12 unconfigured
// `auth: "config-key"` packs called it on every register: ~24 serialized refresh
// cycles on each cold boot (win-x64: 2,500ms in a worker, 6,000ms in main). The
// removal must still happen for a pack that DOES hold a runtime key.
{
  setDnsLookupForTest(async () => [FAKE_IP])
  const ckRoot = mkdtempSync(join(tmpdir(), 'fatiao-models-sync-configkey-'))
  scratchDirs.push(ckRoot)
  setSettingsDataRoot(ckRoot)
  modelAuth.setModelAuthDataRoot(ckRoot)
  for (const slug of ['ck-idle', 'ck-held']) {
    const packDir = writePack(ckRoot, slug, {
      baseUrl: `https://${slug}.example.test/v1`,
      auth: 'config-key',
      apiKeyConfigKey: 'apiKey',
      models: [{ id: 'm' }],
    })
    writeFileSync(
      join(packDir, 'options.json'),
      JSON.stringify({ options: [{ key: 'apiKey', label: 'Key', type: 'string' }] }),
    )
  }

  /** Fake runtime that reports where a provider's auth actually comes from. */
  function makeKeyedRuntime() {
    const providers = []
    const keys = new Map()
    const removals = []
    return {
      keys,
      removals,
      getProviders: () => providers,
      registerProvider(id, cfg) {
        providers.push({ id, name: cfg.name ?? id })
      },
      unregisterProvider(id) {
        const at = providers.findIndex((p) => p.id === id)
        if (at >= 0) providers.splice(at, 1)
      },
      async setRuntimeApiKey(id, key) {
        keys.set(id, key)
      },
      async removeRuntimeApiKey(id) {
        removals.push(id)
        keys.delete(id)
      },
      getProviderAuthStatus(id) {
        return keys.has(id) ? { configured: true, source: 'runtime' } : { configured: false }
      },
    }
  }

  const idleRt = makeKeyedRuntime()
  await modelAuth.ensureCustomProvidersRegistered(idleRt, ckRoot)
  check(
    '(g) unconfigured config-key packs are registered without a runtime key',
    idleRt.getProviders()
      .map((p) => p.id)
      .filter((id) => id.startsWith('plugin_'))
      .sort()
      .join(',') === 'plugin_ck-held,plugin_ck-idle' &&
      idleRt.keys.size === 0,
    JSON.stringify(idleRt.keys.size),
  )
  check(
    '(g) no removeRuntimeApiKey() call when the runtime holds no key (would await a refresh each)',
    idleRt.removals.length === 0,
    idleRt.removals.join(','),
  )

  const heldRt = makeKeyedRuntime()
  heldRt.keys.set('plugin_ck-held', 'sk-from-a-previous-run')
  await modelAuth.ensureCustomProvidersRegistered(heldRt, ckRoot)
  check(
    '(g) a runtime key that the config key no longer covers IS removed',
    heldRt.removals.join(',') === 'plugin_ck-held' && !heldRt.keys.has('plugin_ck-held'),
    heldRt.removals.join(','),
  )

  // Negative control: the guard is a skip, not a blanket removal of the cleanup —
  // a runtime that cannot report auth status keeps the old behaviour.
  const blindRt = makeFakeRuntime()
  await modelAuth.ensureCustomProvidersRegistered(blindRt, ckRoot)
  check(
    '(g) a runtime without getProviderAuthStatus still attempts the removal (compat fallback)',
    blindRt.removals.filter((id) => id.startsWith('plugin_')).sort().join(',') === 'plugin_ck-held,plugin_ck-idle',
    blindRt.removals.join(','),
  )
}

setDnsLookupForTest(null)

// ─────────────────────────────────────────────────────────────────────────────
// Part 5 — no production ModelRuntime.create() may reach the remote catalog
// ─────────────────────────────────────────────────────────────────────────────
//
// pi's `ModelRuntime.create()` defaults `allowModelNetwork` to true whenever
// `PI_OFFLINE` is unset, and then AWAITS `runtime.refresh({allowNetwork:true})`
// under a 15s timeout over the internet (model-runtime.js:67-80). Measured on a
// packaged Windows build with a WARM DNS cache (0 DNS calls): modelAuthListModels
// still stalled 11,196ms after invalidateModelAuthRuntime(), and every new sandbox
// worker paid 11-15s at startup. The catalog Fatiao ships is the pinned overlay in
// models.json, so the network refresh is pure latency. Every selfcheck above sets
// PI_OFFLINE=1 (or passes allowModelNetwork:false) — which is exactly why the
// production stall was invisible here. Hence this gate: it asserts the option on
// ALL production call sites, and then proves it BEHAVIOURALLY with PI_OFFLINE
// unset and a counting fetch stub.

console.log('\n-- no remote catalog refresh from production runtimes --')

/** Every `ModelRuntime.create({ … })` argument object in a source file. */
function createArgSlices(src) {
  const marker = 'ModelRuntime.create({'
  const out = []
  for (let at = src.indexOf(marker); at >= 0; at = src.indexOf(marker, at + marker.length)) {
    const end = src.indexOf('})', at)
    out.push(end < 0 ? '' : src.slice(at, end))
  }
  return out
}

{
  // Only childSession + agentWorker are read through ~260-char slices
  // (credentials/injection.selfcheck.mjs, workerCredential.selfcheck.mjs); both
  // modelAuth factories are sliced much wider. Keep the option AFTER
  // authPath/modelsPath so those two windows never have to grow.
  const sites = [
    ['modelAuth.ts', join(here, 'modelAuth.ts'), 2, false],
    ['childSession.ts', join(here, 'childSession.ts'), 1, true],
    ['sandbox/agentWorker.ts', join(here, 'sandbox', 'agentWorker.ts'), 1, true],
  ]
  const problems = []
  const sliceProblems = []
  let total = 0
  for (const [label, file, expected, narrowSlice] of sites) {
    const slices = createArgSlices(readFileSync(file, 'utf8'))
    total += slices.length
    if (slices.length !== expected) problems.push(`${label}: ${slices.length} create() call(s), expected ${expected}`)
    slices.forEach((slice, i) => {
      if (!/\ballowModelNetwork\s*:\s*false\b/.test(slice)) problems.push(`${label}#${i + 1}: no allowModelNetwork: false`)
      if (!narrowSlice) return
      const at = slice.search(/\ballowModelNetwork\s*:/)
      if (at < 0 || at > 260) sliceProblems.push(`${label}#${i + 1}: option at ${at}`)
    })
  }
  check('all 4 production ModelRuntime.create() call sites pass allowModelNetwork: false', problems.length === 0 && total === 4, problems.join(' | '))
  check('allowModelNetwork stays within the 260-char slice windows (childSession, agentWorker)', sliceProblems.length === 0, sliceProblems.join(' | '))

  // The detector must be able to go red, otherwise the assertion above is vacuous.
  const bad = 'const rt = await ModelRuntime.create({\n  authPath: a,\n  modelsPath: m,\n})'
  const good = 'const rt = await ModelRuntime.create({\n  authPath: a,\n  modelsPath: m,\n  allowModelNetwork: false,\n})'
  check(
    'the call-site detector flags a create() without the option and accepts one with it',
    createArgSlices(bad).length === 1 &&
      !/allowModelNetwork\s*:\s*false/.test(createArgSlices(bad)[0]) &&
      /allowModelNetwork\s*:\s*false/.test(createArgSlices(good)[0]),
  )
}

// ── behavioural: PI_OFFLINE unset, a fresh runtime must make ZERO fetch calls ──
// A credential is seeded on purpose: pi only calls a provider's remote catalog
// refresh when that provider resolves a credential (models.js#resolveRefreshCredential),
// so an empty profile would make the check below pass even with the bug present.
const fxNoNet = makeFixture('nonet', {
  auth: { openai: { type: 'api_key', key: 'sk-selfcheck-not-used' } },
  settings: { version: 2, customModels: [] },
})
setSettingsDataRoot(fxNoNet.root)
modelAuth.setModelAuthDataRoot(fxNoNet.root)
{
  const realFetch = globalThis.fetch
  const hadOffline = process.env['PI_OFFLINE']
  let calls = 0
  // Counts and fails fast: a real request would make this gate take the very
  // latency it is measuring out of the run.
  globalThis.fetch = async () => {
    calls++
    throw new Error('selfcheck: network disabled')
  }
  try {
    delete process.env['PI_OFFLINE']
    modelAuth.invalidateModelAuthRuntime()
    const rt = await modelAuth.getModelAuthRuntime()
    check(
      `getModelAuthRuntime() with PI_OFFLINE unset performs no remote catalog fetch (${calls} call(s))`,
      calls === 0 && rt.getProviders().length > 0,
      `fetch calls=${calls}`,
    )

    const runRt = await modelAuth.createRunModelRuntime(fxNoNet.root)
    check(
      'createRunModelRuntime() with PI_OFFLINE unset performs no remote catalog fetch',
      calls === 0 && runRt.getProviders().length > 0,
      `fetch calls=${calls}`,
    )

    // Negative control: the SAME stub must observe pi's default network refresh,
    // otherwise "0 calls" could just mean the stub is never reachable. Needs a
    // PLAINTEXT key in auth.json — the options-less runtime uses pi's own store.
    const plainAuth = join(fxNoNet.root, 'agent', 'auth-plain.json')
    writeFileSync(plainAuth, JSON.stringify({ openai: { type: 'api_key', key: 'sk-selfcheck-not-used' } }))
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
    const before = calls
    await ModelRuntime.create({ authPath: plainAuth, modelsPath: join(fxNoNet.root, 'agent', 'models.json') })
    check(
      'negative control: an option-less create() DOES attempt the remote refresh (stub is reachable)',
      calls > before,
      `fetch calls=${calls - before}`,
    )
  } finally {
    globalThis.fetch = realFetch
    if (hadOffline !== undefined) process.env['PI_OFFLINE'] = hadOffline
    modelAuth.invalidateModelAuthRuntime()
  }
}

// ─────────────────────────────────────────────────────────────────────────────

for (const d of scratchDirs) {
  try {
    rmSync(d, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

if (failed) {
  console.log(`modelAuth.modelsSync.selfcheck FAILED ${failed}`)
  process.exit(1)
}
console.log('modelAuth.modelsSync.selfcheck PASSED')
