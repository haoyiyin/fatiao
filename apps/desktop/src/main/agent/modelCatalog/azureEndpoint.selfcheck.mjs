#!/usr/bin/env node
/**
 * Azure endpoint selfcheck — run from the repo root:
 *   node --import tsx apps/desktop/src/main/agent/modelCatalog/azureEndpoint.selfcheck.mjs
 *
 * Covers the three pieces of the `azure` provider batch that live in THIS lane:
 *   · `modelCatalog/azureEndpoint.ts` — validation + the request-time env contract,
 *   · `modelCatalog/index.ts` — the `providersUserEndpoint` write/removal rules,
 *   · `settings/store.ts` — the (deliberately loose) `azureEndpoint` schema.
 *
 * Why the pi assertions matter: a models.json entry that pi cannot COMPOSE is not a
 * cosmetic problem — `applyModelsJson()` throws and the pinned pi discards the whole
 * file, which also takes the user's `custom_*` providers down. `baseUrl` is the field
 * that decides it (`ModelDefinitionSchema.baseUrl` is minLength 1, and a provider
 * created by models.json has no fallback baseUrl), so section (d)/(f) prove the real
 * generated definition is loadable and RUNTIME-RESOLVABLE, not merely well-shaped.
 *
 * Determinism: PI_OFFLINE=1 must be set BEFORE pi is imported (it disables pi's
 * remote catalog refresh, which would otherwise add models and change every count).
 */
process.env['PI_OFFLINE'] = '1'
// The kill switch must start from its default (on) — the process may inherit an
// exported value from the caller's shell.
delete process.env['FATIAO_MODEL_CATALOG_PATCH']
delete process.env['AZURE_OPENAI_BASE_URL']
delete process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']
delete process.env['AZURE_OPENAI_API_VERSION']

import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

let failed = 0
function check(name, ok, detail) {
  if (ok) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${detail !== undefined && detail !== '' ? ` — ${detail}` : ''}`)
  }
}

const scratchDirs = []
function tempRoot(label) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-azure-endpoint-${label}-`))
  scratchDirs.push(dir)
  return dir
}

// `applyModelCatalogPatch` must not mutate the caller's map: every fixture passed in
// below is compared with `stable()` before/after where that matters, and the entry
// objects are re-used across calls on purpose.
const stable = (v) => JSON.stringify(v, null, 2)

try {
  const {
    AZURE_PROVIDER_ID,
    AZURE_ENDPOINT_MAX_LEN,
    AZURE_REQUEST_ENV_NAMES,
    normalizeAzureEndpoint,
    validateDeploymentMap,
    validateApiVersion,
    azureRuntimeSettings,
    azureRequestEnv,
    applyAzureRequestEnv,
    clearAzureRequestEnv,
  } = await import('./azureEndpoint.ts')
  const { applyModelCatalogPatch, MODEL_CATALOG_PATCH } = await import('./index.ts')
  const settingsStore = await import('../../settings/store.ts')

  // ── (a) normalizeAzureEndpoint ─────────────────────────────────────────────
  console.log('\n-- (a) normalizeAzureEndpoint --')

  check('AZURE_PROVIDER_ID is azure', AZURE_PROVIDER_ID === 'azure', AZURE_PROVIDER_ID)
  check('AZURE_ENDPOINT_MAX_LEN is 300', AZURE_ENDPOINT_MAX_LEN === 300, String(AZURE_ENDPOINT_MAX_LEN))

  const accepts = [
    ['https://r.openai.azure.com', 'https://r.openai.azure.com/openai/v1', 'bare host'],
    ['https://r.openai.azure.com/', 'https://r.openai.azure.com/openai/v1', 'trailing slash'],
    ['  https://r.openai.azure.com  ', 'https://r.openai.azure.com/openai/v1', 'surrounding spaces'],
    ['https://r.openai.azure.com/openai', 'https://r.openai.azure.com/openai/v1', '/openai'],
    ['https://r.openai.azure.com/openai/', 'https://r.openai.azure.com/openai/v1', '/openai/'],
    ['https://r.openai.azure.com/openai/v1', 'https://r.openai.azure.com/openai/v1', '/openai/v1 unchanged'],
    ['https://r.openai.azure.com/openai/v1/', 'https://r.openai.azure.com/openai/v1', '/openai/v1/ idempotent'],
    ['https://r.cognitiveservices.azure.com', 'https://r.cognitiveservices.azure.com/openai/v1', '.cognitiveservices.azure.com'],
    ['https://r.ai.azure.com', 'https://r.ai.azure.com/openai/v1', '.ai.azure.com'],
    ['https://my-res.openai.azure.com/openai/v1', 'https://my-res.openai.azure.com/openai/v1', 'dash in resource name'],
  ]
  for (const [input, want, label] of accepts) {
    const got = normalizeAzureEndpoint(input)
    check(`accepts ${label} (${JSON.stringify(input)})`, got.ok === true && got.url === want, got.ok ? got.url : got.error)
  }
  // idempotency over OUR OWN output — this is what makes the settings.json → models.json
  // round-trip a byte-stable no-op
  for (const input of accepts.map(([i]) => i)) {
    const once = normalizeAzureEndpoint(input)
    const twice = once.ok ? normalizeAzureEndpoint(once.url) : { ok: false, url: '' }
    check(`idempotent: normalize(normalize(${JSON.stringify(input)}))`, once.ok && twice.ok && twice.url === once.url, twice.ok ? twice.url : String(twice.error))
  }

  const longEndpoint = `https://${'a'.repeat(AZURE_ENDPOINT_MAX_LEN)}.openai.azure.com`
  const rejects = [
    ['', 'empty'],
    ['   ', 'whitespace only'],
    ['http://r.openai.azure.com', 'http scheme'],
    ['https://evil.example.com', 'foreign host'],
    ['https://evil-openai.azure.com.attacker.example', 'host merely containing an azure suffix'],
    ['https://r.openai.azure.com?api-version=1', 'query string'],
    ['https://r.openai.azure.com#frag', 'fragment'],
    ['not a url at all', 'not a URL'],
    [longEndpoint, `> ${AZURE_ENDPOINT_MAX_LEN} chars`],
    ['ftp://r.openai.azure.com', 'ftp scheme'],
  ]
  const seenErrors = new Map()
  for (const [input, label] of rejects) {
    const got = normalizeAzureEndpoint(input)
    check(`rejects ${label}`, got.ok === false, got.ok ? `accepted as ${got.url}` : '')
    if (!got.ok) {
      const shown = input.length > 40 ? `${input.slice(0, 20)}…(${input.length} chars)` : JSON.stringify(input)
      check(`rejection message is non-empty for ${label}`, typeof got.error === 'string' && got.error.length > 0, shown)
      if (!seenErrors.has(got.error)) seenErrors.set(got.error, [])
      seenErrors.get(got.error).push(label)
    }
  }
  // Distinct messages: each rejection names its own cause, so the renderer (which
  // prints res.message verbatim) never shows one generic "invalid" for five inputs.
  // Three pairs legitimately share a text because they are the SAME cause:
  //   empty ↔ whitespace-only      → "endpoint is required"
  //   http:// ↔ ftp://            → "must use https://"
  //   foreign host ↔ suffix-bait   → "host must end with …" (both are not-Azure)
  const duplicates = [...seenErrors.entries()].filter(([, labels]) => labels.length > 1)
  const sameCausePairs = new Set([
    'empty+whitespace only',
    'http scheme+ftp scheme',
    'foreign host+host merely containing an azure suffix',
  ])
  check(
    'every rejection message is distinct per cause (empty/http/host/query/length all differ)',
    duplicates.every(([, labels]) => sameCausePairs.has(labels.join('+'))),
    duplicates.map(([err, labels]) => `${err} ← ${labels.join('+')}`).join(' | '),
  )
  // The five causes the plan names must really carry five different texts.
  const planCauses = ['empty', 'http scheme', 'foreign host', 'query string', `> ${AZURE_ENDPOINT_MAX_LEN} chars`]
  const messagesFor = planCauses.map((label) => {
    const hit = [...seenErrors.entries()].find(([, labels]) => labels.includes(label))
    return hit ? hit[0] : `<no message for ${label}>`
  })
  check(
    'empty / http / foreign host / query / over-long each have a DISTINCT message',
    new Set(messagesFor).size === planCauses.length,
    messagesFor.join(' | '),
  )

  // ── (b) validateDeploymentMap ──────────────────────────────────────────────
  console.log('\n-- (b) validateDeploymentMap --')

  const mapOk = validateDeploymentMap('gpt-4=dep-a,gpt-5=dep-b')
  check(
    "accepts 'gpt-4=dep-a,gpt-5=dep-b' and round-trips it verbatim",
    mapOk.ok === true && mapOk.value === 'gpt-4=dep-a,gpt-5=dep-b',
    mapOk.ok ? mapOk.value : mapOk.error,
  )
  const mapSpaced = validateDeploymentMap(' gpt-4 = dep-a , gpt-5=dep b ')
  check(
    'trims ids/commas and keeps a space INSIDE a deployment name (pi only trim()s)',
    mapSpaced.ok === true && mapSpaced.value === 'gpt-4=dep-a,gpt-5=dep b',
    mapSpaced.ok ? mapSpaced.value : mapSpaced.error,
  )
  const mapEmpty = validateDeploymentMap('')
  check('empty input is valid (= unset)', mapEmpty.ok === true && mapEmpty.value === '', stable(mapEmpty))
  const mapBlank = validateDeploymentMap('   ')
  check('whitespace-only input is valid (= unset)', mapBlank.ok === true && mapBlank.value === '', stable(mapBlank))
  for (const [input, label] of [
    ['gpt-4', 'a pair without "="'],
    ['=dep', 'an empty model id'],
    ['a=', 'an empty deployment name'],
    ['a=b,,c=d', 'an empty pair'],
    ['a=b=c', 'two "=" in one pair'],
  ]) {
    const got = validateDeploymentMap(input)
    check(`rejects ${label} (${JSON.stringify(input)})`, got.ok === false, got.ok ? got.value : '')
  }

  // ── (c) validateApiVersion ─────────────────────────────────────────────────
  console.log('\n-- (c) validateApiVersion --')

  const vDefault = validateApiVersion('')
  check("default is 'v1'", vDefault.ok === true && vDefault.value === 'v1', vDefault.ok ? vDefault.value : vDefault.error)
  const vPreview = validateApiVersion('2025-01-01-preview')
  check('accepts 2025-01-01-preview', vPreview.ok === true && vPreview.value === '2025-01-01-preview', vPreview.ok ? vPreview.value : vPreview.error)
  const vBlank = validateApiVersion('   ')
  check("whitespace-only falls back to 'v1'", vBlank.ok === true && vBlank.value === 'v1', vBlank.ok ? vBlank.value : vBlank.error)
  for (const [input, label] of [
    ['v1 ', 'trailing whitespace'],
    [' v1', 'leading whitespace'],
    ['2025-01-01 preview', 'embedded whitespace'],
    ['v1/x', 'a slash'],
  ]) {
    const got = validateApiVersion(input)
    check(`rejects ${label} (${JSON.stringify(input)})`, got.ok === false, got.ok ? got.value : '')
  }

  // ── (d) no write without a valid endpoint (REAL generated data) ────────────
  console.log('\n-- (d) write only with a valid endpoint --')

  const endpointData = MODEL_CATALOG_PATCH.providersUserEndpoint
  check(
    'generated data carries providersUserEndpoint.azure (this gate is not vacuous)',
    !!endpointData && !!endpointData[AZURE_PROVIDER_ID] && endpointData[AZURE_PROVIDER_ID].models.length > 0,
    endpointData ? Object.keys(endpointData).join(',') : 'providersUserEndpoint missing from model-catalog-patch.mjs',
  )
  const azureData = endpointData?.[AZURE_PROVIDER_ID]
  const azureModelIds = new Set((azureData?.models ?? []).map((m) => m.id))
  check('data: azure api is azure-openai-responses', azureData?.api === 'azure-openai-responses', String(azureData?.api))
  check(
    'data: no definition carries its own baseUrl (the user supplies it)',
    (azureData?.models ?? []).every((m) => !('baseUrl' in m)),
    (azureData?.models ?? []).filter((m) => 'baseUrl' in m).map((m) => m.id).slice(0, 3).join(','),
  )

  const noEndpoint = applyModelCatalogPatch({}, process.env, {})
  check('no endpoint → NO azure key is written', !('azure' in noEndpoint), JSON.stringify(Object.keys(noEndpoint).filter((k) => k === 'azure')))
  const explicitEmpty = applyModelCatalogPatch({}, process.env, { endpointBaseUrls: { azure: '' } })
  check('endpointBaseUrls.azure = "" → NO azure key is written', !('azure' in explicitEmpty), Object.keys(explicitEmpty).join(','))

  const withEndpoint = applyModelCatalogPatch({}, process.env, {
    endpointBaseUrls: { azure: 'https://r.openai.azure.com' },
  })
  const azureEntry = withEndpoint.azure
  check('configured endpoint → providers.azure is written', !!azureEntry, Object.keys(withEndpoint).join(','))
  check(
    'providers.azure.baseUrl is the NORMALIZED endpoint',
    azureEntry?.baseUrl === 'https://r.openai.azure.com/openai/v1',
    String(azureEntry?.baseUrl),
  )
  check('providers.azure.name/baseUrl/api come from the data', azureEntry?.name === azureData?.name && azureEntry?.api === azureData?.api, `${azureEntry?.name}/${azureEntry?.api}`)
  check(
    'providers.azure has exactly providersUserEndpoint.azure.models.length definitions',
    azureEntry?.models?.length === azureData?.models.length,
    `${azureEntry?.models?.length} != ${azureData?.models?.length}`,
  )
  check(
    'every written definition is one the data ships, in order',
    JSON.stringify(azureEntry?.models?.map((m) => m.id)) === JSON.stringify(azureData?.models.map((m) => m.id)),
    'id list differs',
  )
  check(
    'NO written definition carries a baseUrl key (provider-level baseUrl is the only one)',
    (azureEntry?.models ?? []).every((m) => !('baseUrl' in m)),
    (azureEntry?.models ?? []).filter((m) => 'baseUrl' in m).map((m) => m.id).slice(0, 3).join(','),
  )
  check(
    'the endpoint the user typed is what lands in models.json (bad input does NOT)',
    !('azure' in applyModelCatalogPatch({}, process.env, { endpointBaseUrls: { azure: 'https://evil.example.com' } })) &&
      !('azure' in applyModelCatalogPatch({}, process.env, { endpointBaseUrls: { azure: 'http://r.openai.azure.com' } })),
  )
  // idempotency / byte-stability: the second pass must produce the identical string,
  // including key ORDER (auto-commit diffs models.json on every launch).
  const secondPass = applyModelCatalogPatch(withEndpoint, process.env, {
    endpointBaseUrls: { azure: 'https://r.openai.azure.com/openai/v1' },
  })
  check('re-applying the patch is byte-identical (idempotent)', stable(secondPass) === stable(withEndpoint))

  // ── (e) stale removal only for OUR entry ───────────────────────────────────
  console.log('\n-- (e) stale removal only for our entry --')

  // ours = api matches the data AND every model id ⊆ the generated id set
  const oursFull = {
    name: azureData?.name,
    baseUrl: 'https://old-res.openai.azure.com/openai/v1',
    api: azureData?.api,
    models: azureData?.models,
  }
  const clearedOurs = applyModelCatalogPatch({ keepme: { models: [] }, azure: oursFull }, process.env, { endpointBaseUrls: { azure: '' } })
  check('OUR azure entry is removed when the endpoint is cleared', !('azure' in clearedOurs), Object.keys(clearedOurs).join(','))
  check('…and every other provider survives', 'keepme' in clearedOurs, Object.keys(clearedOurs).join(','))

  const oursSubset = {
    name: azureData?.name,
    baseUrl: 'https://old-res.openai.azure.com/openai/v1',
    api: azureData?.api,
    models: (azureData?.models ?? []).slice(0, 2),
  }
  check(
    'OUR entry written with a SUBSET of the ids is also removed (every id ⊆ generated set)',
    !('azure' in applyModelCatalogPatch({ azure: oursSubset }, process.env, {})),
  )

  const foreignApi = {
    name: 'my own azure',
    baseUrl: 'https://hand-written.example.com/v1',
    api: 'openai-completions',
    headers: { 'x-keep': 'yes' },
    models: [{ id: 'my-model', name: 'mine', api: 'openai-completions' }],
  }
  const afterForeign = applyModelCatalogPatch({ azure: foreignApi }, process.env, { endpointBaseUrls: { azure: '' } })
  check(
    'a same-id entry with a DIFFERENT api is preserved verbatim',
    stable(afterForeign.azure) === stable(foreignApi),
    String(stable(afterForeign.azure)).slice(0, 200),
  )

  const foreignModel = {
    name: azureData?.name,
    baseUrl: 'https://hand-written.example.com/v1',
    api: azureData?.api,
    models: [{ ...(azureData?.models?.[0] ?? { id: 'x' }), id: 'my-azure-only-model' }],
  }
  const afterForeignModel = applyModelCatalogPatch({ azure: foreignModel }, process.env, { endpointBaseUrls: { azure: '' } })
  check(
    'a same-api entry with an id we never generated is preserved verbatim',
    stable(afterForeignModel.azure) === stable(foreignModel),
    String(stable(afterForeignModel.azure)).slice(0, 200),
  )

  const afterRewrite = applyModelCatalogPatch({ azure: oursFull }, process.env, {
    endpointBaseUrls: { azure: 'https://new-res.openai.azure.com' },
  })
  check(
    'a changed endpoint REWRITES our entry instead of leaving the old baseUrl',
    afterRewrite.azure?.baseUrl === 'https://new-res.openai.azure.com/openai/v1',
    String(afterRewrite.azure?.baseUrl),
  )

  // custom_* / plugin_* can never be written or removed, even if the generated data
  // were ever wrong (the generator refuses those ids; this is the runtime guard).
  const userOwned = applyModelCatalogPatch(
    { custom_azure: { name: 'mine', api: 'openai-completions', models: [] }, plugin_azure: { name: 'pack' } },
    process.env,
    { endpointBaseUrls: { azure: 'https://r.openai.azure.com' } },
  )
  check(
    'custom_* / plugin_* entries are untouched by the endpoint write',
    stable(userOwned.custom_azure) === stable({ name: 'mine', api: 'openai-completions', models: [] }) &&
      stable(userOwned.plugin_azure) === stable({ name: 'pack' }),
  )

  // ── (f) THE FILE PI LOADS ──────────────────────────────────────────────────
  console.log('\n-- (f) pi loads / resolves / prepares the produced models.json --')

  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  const piAgentEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
  const { ModelConfig } = await import(pathToFileURL(join(dirname(piAgentEntry), 'core', 'model-config.js')).href)

  const KEY = '***'
  const NORMALIZED = 'https://r.openai.azure.com/openai/v1'

  function writeFixture(label, providers, auth = {}) {
    const root = tempRoot(label)
    const agent = join(root, 'agent')
    mkdirSync(agent, { recursive: true })
    const modelsFile = join(agent, 'models.json')
    const authFile = join(agent, 'auth.json')
    writeFileSync(modelsFile, stable({ providers }))
    writeFileSync(authFile, stable(auth))
    return { modelsFile, authFile }
  }

  const azureFixture = writeFixture('azure', withEndpoint, { azure: { type: 'api_key', key: KEY } })
  const azureCfg = await ModelConfig.load(azureFixture.modelsFile)
  check('ModelConfig.load() reports no error for the produced models.json', azureCfg.error === undefined, String(azureCfg.error).slice(0, 300))
  check('…and the config resolves provider azure with the normalized baseUrl', azureCfg.error === undefined && azureCfg.getProvider('azure')?.baseUrl === NORMALIZED, String(azureCfg.getProvider('azure')?.baseUrl))

  const azureRt = await ModelRuntime.create({
    authPath: azureFixture.authFile,
    modelsPath: azureFixture.modelsFile,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  check('runtime lists provider azure', azureRt.getProviders().some((p) => p.id === 'azure'), azureRt.getProviders().map((p) => p.id).join(',').slice(0, 200))
  const azureModels = azureRt.getModels('azure')
  check(
    `runtime lists azure with the full model count (${azureData?.models.length})`,
    azureModels.length === azureData?.models.length,
    `${azureModels.length} != ${azureData?.models.length}`,
  )
  check(
    "every azure model's baseUrl is the normalized endpoint",
    azureModels.every((m) => m.baseUrl === NORMALIZED),
    [...new Set(azureModels.map((m) => m.baseUrl))].join(',').slice(0, 200),
  )
  check("hasConfiguredAuth('azure') is true after a stored key", azureRt.hasConfiguredAuth('azure') === true)
  check('runtime reports no composition error', azureRt.getError() === undefined, String(azureRt.getError()).slice(0, 300))

  const prepared = await azureRt['prepareRequest'](azureModels[0], {})
  check(
    'prepareRequest returns options.apiKey + model.baseUrl (the request can actually reach Azure)',
    prepared?.options?.apiKey === KEY && prepared?.model?.baseUrl === NORMALIZED,
    `apiKey=${prepared?.options?.apiKey} baseUrl=${prepared?.model?.baseUrl}`,
  )
  check('prepareRequest keeps the azure api', prepared?.model?.api === 'azure-openai-responses', String(prepared?.model?.api))

  // custom_* control: the whole point of the baseUrl guard is that a broken azure
  // entry would silently take the user's own provider down with it.
  const customProvider = {
    name: 'mine',
    baseUrl: 'http://127.0.0.1:9/v1',
    api: 'openai-completions',
    authHeader: true,
    models: [
      {
        id: 'deepseek-v4-flash',
        name: 'mine',
        api: 'openai-completions',
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  }
  const mixedFixture = writeFixture(
    'mixed',
    { custom_keepme: customProvider, ...withEndpoint },
    { custom_keepme: { type: 'api_key', key: KEY }, azure: { type: 'api_key', key: KEY } },
  )
  const mixedCfg = await ModelConfig.load(mixedFixture.modelsFile)
  check('models.json with custom_* AND azure loads without error', mixedCfg.error === undefined, String(mixedCfg.error).slice(0, 300))
  check('…the custom provider is still resolved', mixedCfg.getProvider('custom_keepme') !== undefined)
  check('…and so is azure', mixedCfg.getProvider('azure')?.baseUrl === NORMALIZED)
  const mixedRt = await ModelRuntime.create({
    authPath: mixedFixture.authFile,
    modelsPath: mixedFixture.modelsFile,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  check(
    'runtime keeps the custom_* provider loadable (1 model)',
    mixedRt.getModels('custom_keepme').length === 1 && mixedRt.getModel('custom_keepme', 'deepseek-v4-flash') !== undefined,
    String(mixedRt.getModels('custom_keepme').length),
  )
  check(
    'runtime keeps the full azure model list',
    mixedRt.getModels('azure').length === azureData?.models.length,
    String(mixedRt.getModels('azure').length),
  )

  // ── (g) azureRequestEnv / applyAzureRequestEnv ─────────────────────────────
  console.log('\n-- (g) request env --')

  check(
    'AZURE_REQUEST_ENV_NAMES is exactly the three pi reads',
    JSON.stringify([...AZURE_REQUEST_ENV_NAMES]) ===
      JSON.stringify(['AZURE_OPENAI_BASE_URL', 'AZURE_OPENAI_DEPLOYMENT_NAME_MAP', 'AZURE_OPENAI_API_VERSION']),
    [...AZURE_REQUEST_ENV_NAMES].join(','),
  )

  const fullSettings = { endpoint: 'https://r.openai.azure.com', deploymentMap: 'gpt-4=dep-a,gpt-5=dep-b', apiVersion: '2025-01-01-preview' }
  const env = azureRequestEnv(fullSettings)
  check(
    'full settings → baseUrl (normalized) + deployment map + api version',
    env['AZURE_OPENAI_BASE_URL'] === NORMALIZED &&
      env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === 'gpt-4=dep-a,gpt-5=dep-b' &&
      env['AZURE_OPENAI_API_VERSION'] === '2025-01-01-preview',
    stable(env),
  )
  check(
    'only the vars that are SET are emitted (endpoint only → 1 key)',
    JSON.stringify(Object.keys(azureRequestEnv({ endpoint: 'https://r.openai.azure.com' }))) === JSON.stringify(['AZURE_OPENAI_BASE_URL']),
    JSON.stringify(Object.keys(azureRequestEnv({ endpoint: 'https://r.openai.azure.com' }))),
  )
  check('empty settings → no env at all', Object.keys(azureRequestEnv({ endpoint: '' })).length === 0, stable(azureRequestEnv({ endpoint: '' })))
  check(
    'an invalid endpoint yields no env and does not throw',
    Object.keys(azureRequestEnv({ endpoint: 'https://evil.example.com' })).length === 0,
  )
  check(
    'an invalid deployment map is dropped, the endpoint still applies',
    Object.keys(azureRequestEnv({ endpoint: 'https://r.openai.azure.com', deploymentMap: 'gpt-4' })).join(',') === 'AZURE_OPENAI_BASE_URL',
    stable(azureRequestEnv({ endpoint: 'https://r.openai.azure.com', deploymentMap: 'gpt-4' })),
  )

  // a stale value from a previous configuration must NOT survive a clear — when WE are the ones
  // who wrote it. The pre-set value here is deliberately installed BEFORE our first write, so it
  // counts as "the user's own" and is restored on clear (see g1b); what must vanish is the value
  // we put there.
  process.env['AZURE_OPENAI_BASE_URL'] = 'https://stale.openai.azure.com/openai/v1'
  process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] = 'stale=stale'
  delete process.env['AZURE_OPENAI_API_VERSION']
  applyAzureRequestEnv(fullSettings)
  check(
    'applyAzureRequestEnv writes all three',
    process.env['AZURE_OPENAI_BASE_URL'] === NORMALIZED &&
      process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === 'gpt-4=dep-a,gpt-5=dep-b' &&
      process.env['AZURE_OPENAI_API_VERSION'] === '2025-01-01-preview',
    `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']} | ${process.env['AZURE_OPENAI_API_VERSION']}`,
  )
  clearAzureRequestEnv()
  check(
    'clearing removes the values WE wrote, and restores what was there before us',
    process.env['AZURE_OPENAI_BASE_URL'] === 'https://stale.openai.azure.com/openai/v1' &&
      process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === 'stale=stale' &&
      process.env['AZURE_OPENAI_API_VERSION'] === undefined,
    `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']} | ${process.env['AZURE_OPENAI_API_VERSION']}`,
  )
  // TWIN (opposite direction): a sync with NO endpoint is not a clear — our keys must survive.
  applyAzureRequestEnv(fullSettings)
  const ownedBeforeNoEndpoint = `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']} | ${process.env['AZURE_OPENAI_API_VERSION']}`
  applyAzureRequestEnv(undefined)
  check(
    'KEEP-twins: a no-endpoint sync leaves OUR installed values exactly as they were (no clear)',
    ownedBeforeNoEndpoint ===
      `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']} | ${process.env['AZURE_OPENAI_API_VERSION']}` &&
      process.env['AZURE_OPENAI_BASE_URL'] === NORMALIZED,
    `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']} | ${process.env['AZURE_OPENAI_API_VERSION']}`,
  )
  clearAzureRequestEnv()
  // a key WE created (nothing was there before) must be gone after the clear, not left stale
  delete process.env['AZURE_OPENAI_BASE_URL']
  delete process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']
  applyAzureRequestEnv(fullSettings)
  clearAzureRequestEnv()
  check(
    'a key we created ourselves is unset on clear (no stale endpoint survives)',
    process.env['AZURE_OPENAI_BASE_URL'] === undefined &&
      process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === undefined,
    `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']}`,
  )
  // TWIN (opposite direction): a no-endpoint sync must NOT unset a key we created ourselves.
  applyAzureRequestEnv(fullSettings)
  applyAzureRequestEnv(undefined)
  check(
    'KEEP-twins: a no-endpoint sync leaves a key WE created still set (it is not unset)',
    process.env['AZURE_OPENAI_BASE_URL'] === NORMALIZED &&
      process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === 'gpt-4=dep-a,gpt-5=dep-b',
    `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']}`,
  )
  clearAzureRequestEnv()
  delete process.env['AZURE_OPENAI_BASE_URL']
  delete process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']
  delete process.env['AZURE_OPENAI_API_VERSION']

  // ── (g1b) a value the USER exported is never destroyed by our sync ─────────
  // sync runs before every runtime compose, so a profile with no configured endpoint used to
  // delete a user's own AZURE_OPENAI_BASE_URL: with two profiles, B's sync wiped A's endpoint.
  // Overwriting it and then clearing must also restore the original rather than unset it.
  {
    const BEFORE = 'https://user-own.openai.azure.com/openai/v1'
    delete process.env['AZURE_OPENAI_BASE_URL']
    process.env['AZURE_OPENAI_BASE_URL'] = BEFORE
    applyAzureRequestEnv(undefined)
    check(
      'a sync with no endpoint leaves the user\'s own AZURE_OPENAI_BASE_URL alone',
      process.env['AZURE_OPENAI_BASE_URL'] === BEFORE,
      String(process.env['AZURE_OPENAI_BASE_URL']),
    )
    applyAzureRequestEnv({ endpoint: 'https://ui.openai.azure.com' })
    check(
      'our endpoint still wins while it is configured',
      process.env['AZURE_OPENAI_BASE_URL'] === 'https://ui.openai.azure.com/openai/v1',
      String(process.env['AZURE_OPENAI_BASE_URL']),
    )
    clearAzureRequestEnv()
    check(
      'clearing restores the user\'s original value instead of deleting it',
      process.env['AZURE_OPENAI_BASE_URL'] === BEFORE,
      String(process.env['AZURE_OPENAI_BASE_URL']),
    )
    // TWIN (opposite direction): a no-endpoint sync over a user-exported value leaves it
    // byte-identical — both before our write and after we handed it back.
    const userBytes = process.env['AZURE_OPENAI_BASE_URL']
    applyAzureRequestEnv(undefined)
    check(
      'KEEP-twins: a no-endpoint sync over a user-exported value leaves it byte-identical',
      process.env['AZURE_OPENAI_BASE_URL'] === userBytes && userBytes === BEFORE,
      String(process.env['AZURE_OPENAI_BASE_URL']),
    )
    process.env['AZURE_OPENAI_BASE_URL'] = BEFORE
    applyAzureRequestEnv({ endpoint: 'https://ui.openai.azure.com' })
    applyAzureRequestEnv(undefined)
    check(
      'KEEP-twins: a no-endpoint sync does not release the user value our write shadowed',
      process.env['AZURE_OPENAI_BASE_URL'] === 'https://ui.openai.azure.com/openai/v1',
      String(process.env['AZURE_OPENAI_BASE_URL']),
    )
    clearAzureRequestEnv()
    check(
      'KEEP-twins: the user value is still byte-identical once we hand it back',
      process.env['AZURE_OPENAI_BASE_URL'] === BEFORE,
      String(process.env['AZURE_OPENAI_BASE_URL']),
    )
    delete process.env['AZURE_OPENAI_BASE_URL']
  }

  // ── (g1c) two profiles: B's no-endpoint sync never wipes A's endpoint ──────
  {
    delete process.env['AZURE_OPENAI_BASE_URL']
    delete process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']
    delete process.env['AZURE_OPENAI_API_VERSION']
    applyAzureRequestEnv({ endpoint: 'https://a.openai.azure.com' })
    applyAzureRequestEnv(undefined)
    check(
      'two profiles: A applies then B\'s no-endpoint sync keeps A\'s endpoint',
      process.env['AZURE_OPENAI_BASE_URL'] === 'https://a.openai.azure.com/openai/v1',
      String(process.env['AZURE_OPENAI_BASE_URL']),
    )
    clearAzureRequestEnv()
    delete process.env['AZURE_OPENAI_BASE_URL']
    delete process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']
    delete process.env['AZURE_OPENAI_API_VERSION']
  }

  // ── (g2) azureRuntimeSettings + the loose settings schema ──────────────────
  console.log('\n-- (g2) azureRuntimeSettings / settings schema --')

  // BEFORE any root is initialised: empty settings, no throw (worker boot / early IPC).
  let uninitialised
  try {
    uninitialised = azureRuntimeSettings()
    check(
      'azureRuntimeSettings() without an initialised root returns empty settings (no throw)',
      stable(uninitialised) === stable({ endpoint: '' }),
      stable(uninitialised),
    )
  } catch (err) {
    check('azureRuntimeSettings() without an initialised root returns empty settings (no throw)', false, String(err))
  }

  const storeRoot = tempRoot('settings')
  // deliberately unvalidated host + an unrelated flag: the schema must keep the file,
  // NOT reset it — a rejected settings.json would drop agentSandbox/customModels too.
  writeFileSync(
    join(storeRoot, 'settings.json'),
    stable({
      version: 2,
      agentSandbox: false,
      customModels: [],
      azureEndpoint: { endpoint: 'https://not-an-azure-host.example.com', deploymentMap: 'a=b', apiVersion: 'v1' },
    }),
  )
  settingsStore.setSettingsDataRoot(storeRoot)
  const stored = settingsStore.getMainSettings()
  check(
    'settings.json with a semantically-bad endpoint still LOADS (loose schema)',
    stored.azureEndpoint?.endpoint === 'https://not-an-azure-host.example.com',
    stable(stored.azureEndpoint),
  )
  check('…and unrelated settings are not reset', stored.agentSandbox === false, String(stored.agentSandbox))
  check(
    'azureRuntimeSettings() reads the store',
    azureRuntimeSettings().endpoint === 'https://not-an-azure-host.example.com',
    stable(azureRuntimeSettings()),
  )

  // A file a hand-editor left with `azureEndpoint: null` or `{}` must not reset either.
  const nullRoot = tempRoot('settings-null')
  writeFileSync(join(nullRoot, 'settings.json'), stable({ version: 2, agentSandbox: false, azureEndpoint: null }))
  settingsStore.setSettingsDataRoot(nullRoot)
  const nullStored = settingsStore.getMainSettings()
  check(
    'settings.json with azureEndpoint:null still loads (unrelated settings kept)',
    nullStored.agentSandbox === false && nullStored.azureEndpoint === undefined,
    stable({ agentSandbox: nullStored.agentSandbox, azureEndpoint: nullStored.azureEndpoint }),
  )
  check(
    '…and azureRuntimeSettings() then reports "not configured"',
    azureRuntimeSettings().endpoint === '',
    stable(azureRuntimeSettings()),
  )

  const bareRoot = tempRoot('settings-bare')
  writeFileSync(join(bareRoot, 'settings.json'), stable({ version: 2, agentSandbox: false, azureEndpoint: {} }))
  settingsStore.setSettingsDataRoot(bareRoot)
  const bareStored = settingsStore.getMainSettings()
  check(
    'settings.json with azureEndpoint:{} defaults endpoint to "" (not configured)',
    bareStored.agentSandbox === false && bareStored.azureEndpoint?.endpoint === '',
    stable({ agentSandbox: bareStored.agentSandbox, azureEndpoint: bareStored.azureEndpoint }),
  )

  const goodRoot = tempRoot('settings-good')
  writeFileSync(
    join(goodRoot, 'settings.json'),
    stable({ version: 2, azureEndpoint: { endpoint: 'https://r.openai.azure.com', deploymentMap: 'gpt-4=dep-a', apiVersion: 'v1' } }),
  )
  check(
    'azureRuntimeSettings(root) reads settings.json of an explicit root (worker-host path)',
    stable(azureRuntimeSettings(goodRoot)) ===
      stable({ endpoint: 'https://r.openai.azure.com', deploymentMap: 'gpt-4=dep-a', apiVersion: 'v1' }),
    stable(azureRuntimeSettings(goodRoot)),
  )
  check('azureRuntimeSettings(<empty dir>) returns empty settings', stable(azureRuntimeSettings(tempRoot('empty'))) === stable({ endpoint: '' }))
  writeFileSync(join(goodRoot, 'settings.json'), '{ not json')
  check(
    'azureRuntimeSettings(<corrupt settings.json>) returns empty settings instead of throwing',
    stable(azureRuntimeSettings(goodRoot)) === stable({ endpoint: '' }),
    stable(azureRuntimeSettings(goodRoot)),
  )

  settingsStore.setSettingsDataRoot(goodRoot)
  const beforeWrite = readFileSync(join(goodRoot, 'settings.json'), 'utf8')
  settingsStore.setMainSettings({ azureEndpoint: { endpoint: 'https://r.openai.azure.com', deploymentMap: 'gpt-4=dep-a', apiVersion: 'v1' } })
  const afterWrite = readFileSync(join(goodRoot, 'settings.json'), 'utf8')
  check('setMainSettings({ azureEndpoint }) persists the block', afterWrite !== beforeWrite && azureRuntimeSettings().endpoint === 'https://r.openai.azure.com', afterWrite.slice(0, 200))

  // ── (h) kill switch ────────────────────────────────────────────────────────
  console.log('\n-- (h) kill switch --')

  const offEnv = { ...process.env, FATIAO_MODEL_CATALOG_PATCH: '0' }
  const offWrite = applyModelCatalogPatch({}, offEnv, { endpointBaseUrls: { azure: 'https://r.openai.azure.com' } })
  check('kill switch: no azure key is written even with a valid endpoint', !('azure' in offWrite), Object.keys(offWrite).join(','))
  const offRemoval = applyModelCatalogPatch({ azure: oursFull }, offEnv, { endpointBaseUrls: { azure: '' } })
  check(
    'kill switch: no stale removal either (our entry survives verbatim)',
    stable(offRemoval.azure) === stable(oursFull),
    stable(offRemoval).slice(0, 200),
  )
  const offNoOpts = applyModelCatalogPatch({ azure: oursFull }, offEnv)
  check('kill switch: passing no opts writes/removes nothing', stable(offNoOpts.azure) === stable(oursFull))
} catch (err) {
  failed++
  console.log(`  FAIL uncaught: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
} finally {
  for (const d of scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

console.log('')
if (failed) {
  console.log(`azureEndpoint.selfcheck FAILED ${failed}`)
  process.exit(1)
}
console.log('azureEndpoint.selfcheck PASSED')
