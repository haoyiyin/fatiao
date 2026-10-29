#!/usr/bin/env node
/**
 * modelAuth Azure endpoint IPC selfcheck — run:
 *   node --import tsx apps/desktop/src/main/agent/modelAuth.azureIpc.selfcheck.mjs
 *
 * Drives the REAL `modelAuth:listProviders` / `modelAuth:listModels` /
 * `modelAuth:setAzureEndpoint` handlers of `./modelAuthIpc.ts` (registerModelAuthIpc
 * into a stub ipcMain) against a REAL `ModelRuntime` over a temp data root, for the
 * user-endpoint provider class (`providersUserEndpoint` → `azure`).
 *
 * WHY this file exists: the endpoint provider's whole point is a chicken-and-egg
 * state models.json cannot express — pi's schema requires a non-empty provider
 * `baseUrl`, so `azure` does not exist in the runtime until the user saves one. Two
 * things have to hold at once and both are asserted here:
 *   · BEFORE an endpoint exists, 设置 → 模型 must still be able to list and pick
 *     `azure` (the IPC unions `providersUserEndpoint` in), else the user can never
 *     reach the dialog that would create it;
 *   · AFTER it is saved, the 44 azure models are in models.json, in the runtime and
 *     at the runnable-list exit — while the pinned `azure-openai-responses` 46 ids
 *     stay retired (the generator retired all of them; they would be sent to the
 *     user's Azure endpoint through the wrong api if left offered).
 *
 * Also asserts the sandbox-worker env plumbing (`buildWorkerEnv` pass list +
 * `envExtra` in workerHost.ts): the worker seat runs the request, so a host-only
 * AZURE_OPENAI_* var never reaches the code that reads it.
 *
 * Determinism: PI_OFFLINE=1 is set BEFORE pi is imported (a live remote catalog
 * would add models and change the counts). electron/koffi are stubbed through a
 * resolve hook because modelAuthIpc.ts imports ipcMain/shell from electron.
 */
process.env['PI_OFFLINE'] = '1'

import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

// ── electron / koffi stubs ───────────────────────────────────────────────────
// Real files in a scratch dir instead of `data:` URLs: under `node --import tsx`
// a virtual/data-URL electron stub is misresolved (see scripts/run-selfchecks.mjs).
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-azure-ipc-stub-'))
const ELECTRON_STUB = join(stubDir, 'electron.mjs')
const KOFFI_STUB = join(stubDir, 'koffi.mjs')
writeFileSync(
  ELECTRON_STUB,
  `globalThis.__ipcHandlers = globalThis.__ipcHandlers ?? new Map()
export const ipcMain = {
  handle: (channel, fn) => { globalThis.__ipcHandlers.set(channel, fn) },
  removeHandler: (channel) => { globalThis.__ipcHandlers.delete(channel) },
}
export const shell = { openExternal: async () => true }
export class BrowserWindow {
  constructor() { this.webContents = { send: () => {} } }
  isDestroyed() { return false }
}
export const app = { getPath: () => '', getAppPath: () => '', isPackaged: false }
export const dialog = {}
export default { ipcMain, shell, app, dialog }
`,
)
writeFileSync(
  KOFFI_STUB,
  `const stub = new Proxy(function () {}, { get: () => function () { return {} }, apply: () => ({}) })
export default stub
`,
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: pathToFileURL(ELECTRON_STUB).href, shortCircuit: true }
    if (specifier === 'koffi') return { url: pathToFileURL(KOFFI_STUB).href, shortCircuit: true }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      (context.parentURL?.includes('/apps/desktop/') || context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

// The host process must not leak a real provider/model pair into the fixture.
for (const k of ['FATIAO_LLM_PROVIDER', 'FATIAO_LLM_MODEL', 'FATIAO_LLM_API_KEY', 'LLM_API_KEY']) {
  delete process.env[k]
}

let failed = 0
function check(name, ok, detail) {
  if (ok) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const scratchDirs = [stubDir]
function makeRoot(label, { auth = {}, settings = { version: 2, customModels: [] } } = {}) {
  const root = mkdtempSync(join(tmpdir(), `fatiao-azure-ipc-${label}-`))
  scratchDirs.push(root)
  mkdirSync(join(root, 'agent'), { recursive: true })
  writeFileSync(join(root, 'agent', 'auth.json'), JSON.stringify(auth, null, 2))
  writeFileSync(join(root, 'settings.json'), JSON.stringify(settings, null, 2))
  return { root, modelsFile: join(root, 'agent', 'models.json') }
}

function readModels(file) {
  if (!existsSync(file)) return undefined
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** A stub BrowserWindow whose webContents.send records the broadcast payloads. */
function makeWindow() {
  const sent = []
  return {
    sent,
    win: {
      webContents: { send: (_channel, payload) => sent.push(payload) },
      isDestroyed: () => false,
    },
  }
}

/** Invoke a registered handler the way ipcRenderer.invoke would. */
async function invoke(channel, params) {
  // Read the registry at CALL time: the stub module is only evaluated when
  // modelAuthIpc.ts is imported, i.e. after this module's top-level ran.
  const fn = globalThis.__ipcHandlers?.get(channel)
  if (!fn) throw new Error(`no handler registered for ${channel}`)
  return fn({}, params)
}

try {
  const { setSettingsDataRoot, setMainSettings } = await import('../settings/store.ts')
  const { invalidateEncryptedStoreCache, writeCredentialSync } = await import('./credentials/encryptedStore.ts')
  const modelAuth = await import('./modelAuth.ts')
  const { registerModelAuthIpc } = await import('./modelAuthIpc.ts')
  const catalog = await import('./modelCatalog/index.ts')
  const patch = (await import('./modelCatalog/model-catalog-patch.mjs')).default
  const retiredFile = (await import('./modelCatalog/model-catalog-retired.mjs')).default
  const { getBuiltinModels } = await import('@earendil-works/pi-ai/providers/all')

  const azureEntry = patch.providersUserEndpoint?.azure
  const AZURE_IDS = (azureEntry?.models ?? []).map((m) => m.id)
  const PINNED_AZURE_IDS = Object.keys(retiredFile.retired ?? {})
  check('generated data ships providersUserEndpoint.azure (this gate is not vacuous)', !!azureEntry && AZURE_IDS.length > 0, `${AZURE_IDS.length} models`)
  check(
    "retired['azure-openai-responses'] carries the pinned ids (this gate is not vacuous)",
    Array.isArray(retiredFile.retired?.['azure-openai-responses']) && retiredFile.retired['azure-openai-responses'].length > 0,
    `${(retiredFile.retired?.['azure-openai-responses'] ?? []).length} ids (all retired providers: ${PINNED_AZURE_IDS.length})`,
  )

  const KEY = '***'
  const fx = makeRoot('main', {
    auth: { 'azure-openai-responses': { type: 'api_key', key: KEY } },
  })
  // No `azure` credential yet: the row listProviders shows BEFORE an endpoint exists
  // must come from the `providersUserEndpoint` union, not from an auth.json entry.
  // The PINNED provider gets a key on purpose — with auth present the list exits
  // actually walk its 46 ids, so "not offered" below is a real filter assertion and
  // not an artefact of an unauthenticated provider.
  const authFile = join(fx.root, 'agent', 'auth.json')
  // #166: the credential SoR is now the sealed agent/credentials.enc, so
  // "replace the whole auth set" has to mean BOTH files — auth.json alone would
  // leave an earlier section's sealed entry alive (the migration only ever adds).
  const encFile = join(fx.root, 'agent', 'credentials.enc')
  // …and a LITERAL key in auth.json is deliberately NOT served any more
  // (`credentials/legacyAuthJson.ts` only resolves `$…`/`!…` references), so the
  // fixture has to be written through the sealed store or "the provider is
  // configured" can never become true. `writeCredentialSync` is the same call the
  // login IPC makes; `rmSync` + cache invalidation keep "replace" semantics.
  const setAuth = (records) => {
    rmSync(encFile, { force: true })
    // #166 shape: the SEALED store holds the key, auth.json holds the post-migration
    // stub (`key:null` + `migrated`). Writing the literal key into auth.json instead
    // makes the very next runtime creation run `migrateAuthJsonToEncryptedSafe`,
    // which — on a host with no OS keyring — refuses the plaintext fallback and
    // DELETES the sealed entry it had just written, so the fixture would erase
    // itself and every "configured" assertion would read false for a reason that has
    // nothing to do with the code under test.
    const legacy = {}
    for (const [providerId, record] of Object.entries(records)) {
      if (!record || typeof record !== 'object') continue
      const rec = record
      const key = rec.key
      const literal = rec.type === 'api_key' && typeof key === 'string' && key.length > 0 && !key.startsWith('$') && !key.startsWith('!')
      if (literal) {
        legacy[providerId] = { type: 'api_key', key: null, migrated: true }
        writeCredentialSync(fx.root, providerId, { type: 'api_key', key })
      } else {
        legacy[providerId] = rec
      }
    }
    writeFileSync(authFile, JSON.stringify(legacy, null, 2))
    invalidateEncryptedStoreCache()
    modelAuth.invalidateModelAuthRuntime()
  }
  setSettingsDataRoot(fx.root)
  modelAuth.setModelAuthDataRoot(fx.root)
  modelAuth.invalidateModelAuthRuntime()

  const recorder = makeWindow()
  registerModelAuthIpc(() => recorder.win)

  // ── provider-plugin-split §3.6: the builtin-provider UI (and with it the
  // Azure endpoint dialog) is DELETED, so its IPC handlers must be gone. The
  // endpoint MACHINERY stays as documented residue (azureEndpoint.ts +
  // applyAzureRequestEnv + the modelAuth:status endpoint fields), so the rest of
  // this gate drives the exact same steps locally instead of through the handler.
  for (const gone of [
    'modelAuth:login',
    'modelAuth:logout',
    'modelAuth:setAzureEndpoint',
    'modelAuth:cancelLogin',
  ]) {
    check(`deleted IPC handler is not registered: ${gone}`, !globalThis.__ipcHandlers?.has(gone))
  }
  // `modelAuth:answer` is the ONE channel kept: both builtin OAuth flows prompt
  // (openai-codex asks for the login method), so the block-cancellable
  // providerOAuthLogin needs a way to resolve its prompts. It moved next to the
  // pending registry in agent/modelAuthInteraction.ts.
  for (const kept of [
    'modelAuth:answer',
    'modelAuth:status',
    'modelAuth:listProviders',
    'modelAuth:listModels',
    'modelAuth:listCustomModels',
    'modelAuth:setDefaultModel',
  ]) {
    check(`surviving IPC handler is registered: ${kept}`, globalThis.__ipcHandlers?.has(kept) === true)
  }

  const { notifyProvidersChanged } = await import('./modelAuthIpc.ts')
  const { normalizeAzureEndpoint, validateDeploymentMap, validateApiVersion, applyAzureRequestEnv, clearAzureRequestEnv, azureRuntimeSettings } =
    await import('./modelCatalog/azureEndpoint.ts')

  /**
   * The deleted `modelAuth:setAzureEndpoint` handler, step for step (validate →
   * persist settings.json → env for the in-process seat → drop the cached
   * runtime → re-sync models.json → tell the UI). Every call below is the REAL
   * module the handler used; only the IPC envelope is gone.
   */
  async function setAzureEndpointLocal(raw) {
    const endpointInput = String(raw.endpoint ?? '').trim()
    const deploymentInput = String(raw.deploymentMap ?? '').trim()
    const apiVersionInput = String(raw.apiVersion ?? '').trim()
    if (endpointInput.length === 0) {
      setMainSettings({ azureEndpoint: { endpoint: '' } })
      clearAzureRequestEnv()
      modelAuth.invalidateModelAuthRuntime()
      modelAuth.syncCustomModelsToModelsJson(fx.root)
      notifyProvidersChanged()
      return { ok: true, value: { endpoint: '' } }
    }
    const endpoint = normalizeAzureEndpoint(endpointInput)
    if (!endpoint.ok) return { ok: false, message: endpoint.error }
    const deploymentMap = validateDeploymentMap(deploymentInput)
    if (!deploymentMap.ok) return { ok: false, message: deploymentMap.error }
    const apiVersion = validateApiVersion(apiVersionInput)
    if (!apiVersion.ok) return { ok: false, message: apiVersion.error }
    const value = {
      endpoint: endpoint.url,
      ...(deploymentMap.value.length > 0 ? { deploymentMap: deploymentMap.value } : {}),
      ...(apiVersion.value.length > 0 ? { apiVersion: apiVersion.value } : {}),
    }
    setMainSettings({ azureEndpoint: value })
    applyAzureRequestEnv(azureRuntimeSettings(fx.root))
    modelAuth.invalidateModelAuthRuntime()
    modelAuth.syncCustomModelsToModelsJson(fx.root)
    notifyProvidersChanged()
    return { ok: true, value }
  }

  // ── (1) BEFORE configuring: selectable but not present ─────────────────────
  console.log('\n-- before an endpoint is configured --')

  const beforeProviders = await invoke('modelAuth:listProviders', {})
  check('listProviders returns ok', beforeProviders.ok === true, JSON.stringify(beforeProviders).slice(0, 200))
  const azureRow = beforeProviders.ok ? beforeProviders.value.providers.find((p) => p.providerId === 'azure') : undefined
  check('listProviders contains `azure` before any endpoint exists', !!azureRow, beforeProviders.ok ? beforeProviders.value.providers.map((p) => p.providerId).slice(0, 8).join(',') : '')
  check('azure row: endpointRequired === true', azureRow?.endpointRequired === true)
  check('azure row: endpointConfigured === false', azureRow?.endpointConfigured === false)
  check('azure row: endpoint is absent (nothing configured)', azureRow?.endpoint === undefined)
  check('azure row: configured === false (no key yet)', azureRow?.configured === false)
  check('azure row: supportsApiKey === true', azureRow?.supportsApiKey === true)
  check('azure row: supportsOauth === false', azureRow?.supportsOauth === false)
  check(
    'a normal provider carries no endpoint fields (the union is targeted)',
    beforeProviders.ok === true &&
      beforeProviders.value.providers
        .filter((p) => p.providerId !== 'azure')
        .every((p) => p.endpointRequired === undefined && p.endpointConfigured === undefined),
  )

  const beforeRt = await modelAuth.getModelAuthRuntime()
  check('runtime does not know `azure` yet (pi cannot compose it without a baseUrl)', beforeRt.getProvider('azure') === undefined)
  check('getModels("azure") is empty before configuring', beforeRt.getModels('azure').length === 0, `${beforeRt.getModels('azure').length} models`)
  check('models.json has no providers.azure yet', readModels(fx.modelsFile)?.providers?.azure === undefined)
  check(
    'a fresh root really wrote models.json (the byte-compare below is not "absent == absent")',
    existsSync(fx.modelsFile),
  )

  const beforeModels = await invoke('modelAuth:listModels', { providerId: 'azure' })
  check('listModels({providerId:"azure"}) is empty before configuring', beforeModels.ok === true && beforeModels.value.models.length === 0)

  // ── (2) rejected endpoints leave the file byte-identical ───────────────────
  console.log('\n-- invalid endpoints are rejected without touching models.json --')

  const pristineBytes = readFileSync(fx.modelsFile, 'utf8')
  const foreign = await setAzureEndpointLocal({ endpoint: 'https://evil.example.com' })
  check('foreign host is rejected', foreign.ok === false, JSON.stringify(foreign).slice(0, 160))
  check(
    'the rejection message is the validator\'s own text (host whitelist)',
    foreign.ok === false && /\.openai\.azure\.com/.test(foreign.message),
    foreign.ok === false ? foreign.message : '',
  )
  check('models.json is byte-identical after a rejected endpoint', readFileSync(fx.modelsFile, 'utf8') === pristineBytes)

  const httpOnly = await setAzureEndpointLocal({ endpoint: 'http://probe.openai.azure.com' })
  check('http:// is rejected', httpOnly.ok === false && /https/.test(httpOnly.message), httpOnly.ok === false ? httpOnly.message : '')
  check('still byte-identical after the second rejection', readFileSync(fx.modelsFile, 'utf8') === pristineBytes)

  const badMap = await setAzureEndpointLocal({
    endpoint: 'https://probe.openai.azure.com',
    deploymentMap: 'gpt-4',
  })
  check('a malformed deployment map is rejected', badMap.ok === false && /deployment map/.test(badMap.message), badMap.ok === false ? badMap.message : '')
  check('still byte-identical after the map rejection', readFileSync(fx.modelsFile, 'utf8') === pristineBytes)

  const badVersion = await setAzureEndpointLocal({
    endpoint: 'https://probe.openai.azure.com',
    apiVersion: '2025-01-01/preview',
  })
  check('an api version with "/" is rejected', badVersion.ok === false && /\//.test(badVersion.message), badVersion.ok === false ? badVersion.message : '')
  check('still byte-identical after the version rejection', readFileSync(fx.modelsFile, 'utf8') === pristineBytes)

  // No zod envelope any more; the validator is the guard.
  const nonString = normalizeAzureEndpoint(42)
  check('a non-string endpoint is rejected by the validator', nonString.ok === false, JSON.stringify(nonString).slice(0, 160))

  // ── (3) a valid endpoint lands in models.json + the runtime ────────────────
  console.log('\n-- a valid endpoint is written, composed and offered --')

  const saved = await setAzureEndpointLocal({
    endpoint: 'https://probe.openai.azure.com',
    deploymentMap: 'gpt-4=dep-a',
    apiVersion: '2025-01-01-preview',
  })
  check('setAzureEndpoint succeeds', saved.ok === true, JSON.stringify(saved).slice(0, 240))
  check(
    'it returns the NORMALIZED endpoint',
    saved.ok === true && saved.value.endpoint === 'https://probe.openai.azure.com/openai/v1',
    saved.ok === true ? saved.value.endpoint : '',
  )
  check('it returns the validated deployment map', saved.ok === true && saved.value.deploymentMap === 'gpt-4=dep-a')
  check('it returns the api version', saved.ok === true && saved.value.apiVersion === '2025-01-01-preview')
  check(
    'the UI is told to reload (custom_models_changed broadcast)',
    recorder.sent.some((m) => m && m.type === 'custom_models_changed'),
    JSON.stringify(recorder.sent).slice(0, 160),
  )

  const diskAfter = readModels(fx.modelsFile)
  check(
    'models.json carries providers.azure.baseUrl === the normalized endpoint',
    diskAfter?.providers?.azure?.baseUrl === 'https://probe.openai.azure.com/openai/v1',
    String(diskAfter?.providers?.azure?.baseUrl),
  )
  check('models.json providers.azure.api === azure-openai-responses', diskAfter?.providers?.azure?.api === 'azure-openai-responses')
  check(
    `models.json providers.azure carries exactly ${AZURE_IDS.length} models`,
    diskAfter?.providers?.azure?.models?.length === AZURE_IDS.length,
    `${diskAfter?.providers?.azure?.models?.length}`,
  )
  check('the settings block is persisted (settings.json.azureEndpoint)', JSON.parse(readFileSync(join(fx.root, 'settings.json'), 'utf8'))?.azureEndpoint?.endpoint === 'https://probe.openai.azure.com/openai/v1')
  check(
    'the in-process seat sees AZURE_OPENAI_* (pi reads process.env at request time)',
    process.env['AZURE_OPENAI_BASE_URL'] === 'https://probe.openai.azure.com/openai/v1' &&
      process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === 'gpt-4=dep-a' &&
      process.env['AZURE_OPENAI_API_VERSION'] === '2025-01-01-preview',
    `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']} | ${process.env['AZURE_OPENAI_API_VERSION']}`,
  )

  // The endpoint exists, the KEY is a separate step (设置 → 模型 登录) — store it the
  // same way the login IPC does (auth.json) and recreate the runtime so the
  // "configured"/"runnable" assertions below are not vacuous.
  setAuth({ azure: { type: 'api_key', key: KEY }, 'azure-openai-responses': { type: 'api_key', key: KEY } })

  // The SYNC itself must also re-apply the request env: `syncCustomModelsToModelsJson`
  // runs from the runtime factories and from ensureCustomProvidersRegistered, so a
  // settings change applied without the IPC (worker boot, another window, a relaunch)
  // would otherwise leave a stale/absent AZURE_OPENAI_* on the in-process seat.
  delete process.env['AZURE_OPENAI_BASE_URL']
  delete process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']
  delete process.env['AZURE_OPENAI_API_VERSION']
  modelAuth.syncCustomModelsToModelsJson(fx.root)
  check(
    'syncCustomModelsToModelsJson re-applies AZURE_OPENAI_* after the write',
    process.env['AZURE_OPENAI_BASE_URL'] === 'https://probe.openai.azure.com/openai/v1' &&
      process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === 'gpt-4=dep-a',
    `${process.env['AZURE_OPENAI_BASE_URL']} | ${process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP']}`,
  )

  const rt = await modelAuth.getModelAuthRuntime()
  check('the runtime now lists `azure`', rt.getProvider('azure') !== undefined)
  check(`the runtime lists exactly ${AZURE_IDS.length} azure models`, rt.getModels('azure').length === AZURE_IDS.length, `${rt.getModels('azure').length}`)
  check(
    'every azure model carries the provider baseUrl',
    rt.getModels('azure').every((m) => m.baseUrl === 'https://probe.openai.azure.com/openai/v1'),
    JSON.stringify(rt.getModels('azure').map((m) => m.baseUrl).slice(0, 2)),
  )

  const afterRow = await invoke('modelAuth:listProviders', {})
  const afterAzure = afterRow.ok ? afterRow.value.providers.find((p) => p.providerId === 'azure') : undefined
  check('listProviders still lists azure (from the runtime now)', !!afterAzure)
  check('after saving: endpointConfigured === true', afterAzure?.endpointConfigured === true)
  check(
    'after saving: endpoint === the normalized endpoint',
    afterAzure?.endpoint === 'https://probe.openai.azure.com/openai/v1',
    String(afterAzure?.endpoint),
  )
  check('after storage: the provider is configured (temp auth key present)', afterAzure?.configured === true, JSON.stringify(afterAzure).slice(0, 200))
  check(
    'after storage: supportsApiKey is the provider capability, not the union default',
    afterAzure?.supportsApiKey === true,
  )

  const azureModels = await invoke('modelAuth:listModels', { providerId: 'azure' })
  check(
    `listModels({providerId:"azure"}) returns ${AZURE_IDS.length}`,
    azureModels.ok === true && azureModels.value.models.length === AZURE_IDS.length,
    azureModels.ok === true ? `${azureModels.value.models.length}` : JSON.stringify(azureModels).slice(0, 160),
  )
  check(
    'every listModels row is scoped to providerId azure',
    azureModels.ok === true && azureModels.value.models.every((m) => m.providerId === 'azure'),
  )

  const runnable = await modelAuth.listRunnableChatOptions()
  const azureRunnable = runnable.filter((o) => o.providerId === 'azure')
  check(
    `listRunnableChatOptions offers all ${AZURE_IDS.length} azure models (auth key present)`,
    azureRunnable.length === AZURE_IDS.length,
    `${azureRunnable.length}`,
  )

  // ── (4) the pinned azure-openai-responses ids stay retired ────────────────
  console.log('\n-- the pinned azure-openai-responses catalog stays hidden --')

  const pinnedIds = new Set(getBuiltinModels('azure-openai-responses').map((m) => m.id))
  const bothCatalogs = AZURE_IDS.filter((id) => pinnedIds.has(id))
  check('a few ids exist in BOTH catalogs (this gate is not vacuous)', bothCatalogs.length >= 3, `${bothCatalogs.length} shared ids`)
  const sample = bothCatalogs.slice(0, 3)
  check(
    'the pinned provider is genuinely live in the runtime (else "hidden" would be vacuous)',
    rt.getModels('azure-openai-responses').length > 0,
    `${rt.getModels('azure-openai-responses').length} pinned models`,
  )
  const offeredPairs = new Set(runnable.map((o) => `${o.providerId}::${o.modelId}`))
  const leaked = sample.filter((id) => offeredPairs.has(`azure-openai-responses::${id}`))
  check(
    'the sampled shared ids are NOT offered under azure-openai-responses',
    leaked.length === 0,
    leaked.join(','),
  )
  check(
    'the sampled shared ids ARE offered under azure',
    sample.every((id) => offeredPairs.has(`azure::${id}`)),
    sample.filter((id) => !offeredPairs.has(`azure::${id}`)).join(','),
  )
  check(
    'the whole pinned 46-id catalog is hidden at the list exit',
    rt.getModels('azure-openai-responses').every((m) => !offeredPairs.has(`azure-openai-responses::${m.id}`)),
    rt
      .getModels('azure-openai-responses')
      .filter((m) => offeredPairs.has(`azure-openai-responses::${m.id}`))
      .map((m) => m.id)
      .slice(0, 3)
      .join(','),
  )

  // keep rule: the user's CURRENT pinned selection must survive the retired filter
  const keepId = sample[0]
  setMainSettings({ llmProvider: 'azure-openai-responses', llmModel: keepId, lastModel: null })
  const keepList = await invoke('modelAuth:listModels', {})
  check(
    'a pinned azure id that IS the current selection survives (keep rule)',
    keepList.ok === true && keepList.value.models.some((m) => m.providerId === 'azure-openai-responses' && m.id === keepId),
    keepList.ok === true ? `${keepList.value.models.length} rows` : JSON.stringify(keepList).slice(0, 160),
  )
  const keepRunnable = await modelAuth.listRunnableChatOptions()
  check(
    '…and it survives listRunnableChatOptions as well',
    keepRunnable.some((o) => o.providerId === 'azure-openai-responses' && o.modelId === keepId),
    keepId,
  )
  check(
    'the OTHER pinned ids are still hidden while one is kept',
    !keepRunnable.some((o) => o.providerId === 'azure-openai-responses' && o.modelId !== keepId),
    keepRunnable.filter((o) => o.providerId === 'azure-openai-responses').map((o) => o.modelId).join(','),
  )
  setMainSettings({ llmProvider: undefined, llmModel: undefined, lastModel: null })

  // ── (5) clearing removes the provider again ───────────────────────────────
  console.log('\n-- clearing the endpoint removes the provider --')

  const cleared = await setAzureEndpointLocal({ endpoint: '' })
  check('clearing succeeds', cleared.ok === true, JSON.stringify(cleared).slice(0, 160))
  check('clearing returns endpoint ""', cleared.ok === true && cleared.value.endpoint === '')
  check('models.json no longer carries providers.azure', readModels(fx.modelsFile)?.providers?.azure === undefined)
  check(
    'the env vars are CLEARED too (a stale AZURE_OPENAI_BASE_URL would keep calling the old resource)',
    process.env['AZURE_OPENAI_BASE_URL'] === undefined &&
      process.env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] === undefined &&
      process.env['AZURE_OPENAI_API_VERSION'] === undefined,
    `${process.env['AZURE_OPENAI_BASE_URL']}`,
  )
  const clearedRt = await modelAuth.getModelAuthRuntime()
  check('the recreated runtime no longer has azure', clearedRt.getProvider('azure') === undefined)
  check('…and getModels("azure") is empty again', clearedRt.getModels('azure').length === 0)
  const clearedModels = await invoke('modelAuth:listModels', { providerId: 'azure' })
  check('listModels is empty after clearing', clearedModels.ok === true && clearedModels.value.models.length === 0)
  const clearedRunnable = await modelAuth.listRunnableChatOptions()
  check('listRunnableChatOptions offers no azure model after clearing', !clearedRunnable.some((o) => o.providerId === 'azure'))
  const clearedRow = (await invoke('modelAuth:listProviders', {})).value.providers.find((p) => p.providerId === 'azure')
  check('azure is STILL selectable (the union keeps the entry point alive)', !!clearedRow)
  check('…with endpointConfigured back to false', clearedRow?.endpointConfigured === false)
  check('…and the endpoint field gone', clearedRow?.endpoint === undefined)

  // A corrupt/hand-edited settings.json must NOT throw on the sync path (broadcast,
  // runtime boot, IPC) and must remove the now-invalid provider from models.json —
  // pi would otherwise keep calling a dead endpoint.
  const badSettingsFile = join(fx.root, 'settings.json')
  writeFileSync(badSettingsFile, JSON.stringify({ version: 2, customModels: [], azureEndpoint: { endpoint: 'not a url' } }, null, 2))
  setSettingsDataRoot(fx.root)
  let syncThrew = null
  try {
    modelAuth.syncCustomModelsToModelsJson(fx.root)
  } catch (err) {
    syncThrew = err instanceof Error ? err.message : String(err)
  }
  check('a semantically-bad settings.json does not throw on the sync path', syncThrew === null, String(syncThrew))
  check('…and the invalid provider is removed from models.json', readModels(fx.modelsFile)?.providers?.azure === undefined)
  check(
    '…and the stale env is cleared (no half-configured seat)',
    process.env['AZURE_OPENAI_BASE_URL'] === undefined,
    String(process.env['AZURE_OPENAI_BASE_URL']),
  )

  // ── (6) kill switch silences the union ───────────────────────────────────
  console.log('\n-- kill switch --')
  // Drop the stored azure key first: a credential row is a legitimate source of
  // an `azure` row, and this section is about the UNION disappearing.
  setAuth({ 'azure-openai-responses': { type: 'api_key', key: KEY } })
  process.env['FATIAO_MODEL_CATALOG_PATCH'] = '0'
  try {
    const offProviders = await invoke('modelAuth:listProviders', {})
    check(
      'kill switch off: the endpoint provider is NOT unioned in',
      offProviders.ok === true && !offProviders.value.providers.some((p) => p.providerId === 'azure'),
      offProviders.ok ? offProviders.value.providers.map((p) => p.providerId).join(',').slice(0, 120) : '',
    )
  } finally {
    delete process.env['FATIAO_MODEL_CATALOG_PATCH']
  }
  const backOn = await invoke('modelAuth:listProviders', {})
  check(
    'kill switch back on: the endpoint provider is unioned in again',
    backOn.ok === true && backOn.value.providers.some((p) => p.providerId === 'azure'),
  )

  // ── (7) worker env plumbing (static + behavioural) ───────────────────────
  console.log('\n-- sandbox worker env plumbing --')

  const AZURE_ENV_NAMES = ['AZURE_OPENAI_BASE_URL', 'AZURE_OPENAI_DEPLOYMENT_NAME_MAP', 'AZURE_OPENAI_API_VERSION']
  const spawnSrc = readFileSync(join(here, 'sandbox', 'spawnSandboxedWorker.ts'), 'utf8')
  const passStart = spawnSrc.indexOf('const pass = [')
  const passEnd = spawnSrc.indexOf(']', spawnSrc.indexOf("'FATIAO_UI_LOCALE',", passStart))
  const passBlock = passStart < 0 || passEnd < 0 ? '' : spawnSrc.slice(passStart, passEnd)
  check('buildWorkerEnv pass list found', passBlock.length > 0, `${passStart}/${passEnd}`)
  for (const name of AZURE_ENV_NAMES) {
    check(`buildWorkerEnv pass list forwards ${name}`, passBlock.includes(`'${name}'`))
  }

  const hostSrc = readFileSync(join(here, 'sandbox', 'workerHost.ts'), 'utf8')
  const envExtraAt = hostSrc.indexOf('const envExtra: Record<string, string> = {')
  const spawnCallAt = hostSrc.indexOf('spawnSandboxedWorker({', envExtraAt)
  const envExtraBlock = envExtraAt < 0 || spawnCallAt < 0 ? '' : hostSrc.slice(envExtraAt, spawnCallAt)
  check('the envExtra block (envExtra → spawnSandboxedWorker call) is found', envExtraBlock.length > 0)
  check(
    'envExtra is populated from azureRequestEnv(azureRuntimeSettings(<dataRoot>))',
    /azureRequestEnv\(\s*azureRuntimeSettings\(/.test(envExtraBlock),
    envExtraBlock.slice(0, 80).replace(/\n/g, ' '),
  )
  check(
    'workerHost imports both helpers from modelCatalog/azureEndpoint',
    /import\s*\{[^}]*azureRequestEnv[^}]*azureRuntimeSettings[^}]*\}\s*from\s*'\.\.\/modelCatalog\/azureEndpoint'/.test(hostSrc),
  )

  // behavioural: the REAL buildWorkerEnv must forward a set AZURE_OPENAI_* var and
  // drop one that is not in the pass list (else the static check proves nothing).
  const { buildWorkerEnv } = await import('./sandbox/spawnSandboxedWorker.ts')
  process.env['AZURE_OPENAI_BASE_URL'] = 'https://probe.openai.azure.com/openai/v1'
  process.env['FATIAO_SELFCHECK_NONPASSED'] = 'leak-me'
  try {
    const env = buildWorkerEnv({ PI_CODING_AGENT_DIR: '/tmp/x' })
    check('buildWorkerEnv really forwards AZURE_OPENAI_BASE_URL', env['AZURE_OPENAI_BASE_URL'] === 'https://probe.openai.azure.com/openai/v1', String(env['AZURE_OPENAI_BASE_URL']))
    check('buildWorkerEnv still drops a var outside the pass list', env['FATIAO_SELFCHECK_NONPASSED'] === undefined)
    check('buildWorkerEnv keeps the caller envExtra', env['PI_CODING_AGENT_DIR'] === '/tmp/x')
  } finally {
    delete process.env['AZURE_OPENAI_BASE_URL']
    delete process.env['FATIAO_SELFCHECK_NONPASSED']
  }
} catch (err) {
  failed++
  console.log(`  FAIL threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
}

for (const d of scratchDirs) {
  try {
    rmSync(d, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

if (failed) {
  console.log(`modelAuth.azureIpc.selfcheck FAILED ${failed}`)
  process.exit(1)
}
console.log('modelAuth.azureIpc.selfcheck PASSED')
