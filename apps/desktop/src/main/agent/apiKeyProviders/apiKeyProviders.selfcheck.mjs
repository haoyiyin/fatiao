#!/usr/bin/env node
/**
 * apiKeyProviders.selfcheck.mjs — #119 host-owned 13 API-key provider catalog +
 * sealed store, legacy read-through/migration and runtime config builder.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/apiKeyProviders/apiKeyProviders.selfcheck.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

import { setSecretBackendForTest } from '../credentials/secretBox'
import {
  invalidateEncryptedStoreCache,
  readCredentialSync,
  setEncryptedStoreWriteHookForTest,
  writeCredentialSync,
} from '../credentials/encryptedStore'
import { setSettingsDataRoot } from '../../settings/store'
import {
  API_KEY_PROVIDER_SLUGS,
  BUILTIN_API_KEY_PROVIDERS,
  apiKeyProviderId,
  buildApiKeyProviderRuntimeConfigs,
  clearApiKeyProviderKey,
  getApiKeyProviderPreset,
  isApiKeyProviderId,
  legacyPluginProviderId,
  listApiKeyProviderRows,
  migrateLegacyApiKeyProviders,
  normalizeLegacyApiKeyProviderId,
  resolveApiKeyProviderBaseUrl,
  resolveApiKeyProviderSecret,
  saveApiKeyProviderConfig,
} from './index'

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

const KEY = 0x5c
let mangleKey = false
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ KEY
    return Buffer.concat([Buffer.from('KXAPKEY'), out])
  },
  decrypt: (sealed) => {
    if (sealed.subarray(0, 7).toString('utf8') !== 'KXAPKEY') throw new Error('bad magic')
    const body = sealed.subarray(7)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
    const plain = out.toString('utf8')
    if (mangleKey) return plain.replace(/"key":"[^"]*"/, '"key":"sk-mangled"')
    return plain
  },
})

const makeRoot = (label) => mkdtempSync(join(tmpdir(), `fatiao-apikey-${label}-`))
const roots = []
function newRoot(label) {
  const r = makeRoot(label)
  roots.push(r)
  setSettingsDataRoot(r)
  invalidateEncryptedStoreCache()
  return r
}
const settingsText = (root) =>
  existsSync(join(root, 'settings.json')) ? readFileSync(join(root, 'settings.json'), 'utf-8') : '{}'
const credsText = (root) =>
  existsSync(join(root, 'agent', 'credentials.enc'))
    ? readFileSync(join(root, 'agent', 'credentials.enc'), 'utf-8')
    : '{}'

const here = fileURLToPath(new URL('.', import.meta.url))

try {
  // ── 1. catalog mirrors all 13 bundled provider packs verbatim ─────────────
  check('catalog has exactly the 13 expected slugs', JSON.stringify(BUILTIN_API_KEY_PROVIDERS.map((p) => p.slug)) === JSON.stringify([...API_KEY_PROVIDER_SLUGS]) && API_KEY_PROVIDER_SLUGS.length === 13 && BUILTIN_API_KEY_PROVIDERS.length === 13)
  // Snapshot digests keep parity checks working even after Lane 119-C1 deletes
  // the retired provider pack directories.
  const PRESET_DIGESTS = {
    anthropic: 'ad765bd2b66dd720a8d16ccb6ea3b227f66881eeb4e7902cd01f54619e0ad7ca',
    openai: '69f75638adca33645c46fefe76a5821fac7fe0ca3c8eea7e1d4455d80dd43752',
    google: '34ce260eda51cd1bb2548f3f2895f1f17f67340329fd563383240b0f77ab80b8',
    deepseek: '06d96077ff1cc6d556ec1d628da380b004f188a88bc206373e58d0d1868b79c3',
    moonshot: '0978e91fbfabc8b054b51efb4cea0afeab2ef6ac7a13033826d3f6107d339dac',
    minimax: '364cbf59a69d9e05633481d0ad0ceb8979b34c393af6f20e0691c3d74e20cf0d',
    qwen: 'b07e20021bf186fe4aef7b41586128ed47c86d2ce1153ec6977b280c668a315c',
    zai: '9b260765fbb13c3f593cf5ba216276a9398dbfe409571e4f3640e936edd49f78',
    xai: '0f768e9f325f83b127ff5cb8a62499526f6d2d30c2c42dfd93efae6668643a77',
    mistral: 'c3b507f03055f9705f06dcf0fba47394b4ce74a92dd8b8af4160bc43ee196699',
    groq: 'c007498be4ac1b8eac5906e451807c475e02d385e316d83de12d8fa3740e1ec5',
    openrouter: '24ba2458cf98e0b874e7e1c89796bd9cea6e8163ab6816f90e2297384851cd3a',
    azure: '51da206073229a384c97183b09dfe8217dc0f6447ee7bd5121a7ceb6276d89d6',
  }
  for (const slug of API_KEY_PROVIDER_SLUGS) {
    const dir = join(here, '..', '..', '..', '..', 'resources', 'plugins', `provider-${slug}`)
    const preset = getApiKeyProviderPreset(slug)
    check(`preset ${slug} loaded`, !!preset)
    if (!preset) continue
    const norm = {
      slug: preset.slug,
      providerId: preset.providerId,
      name: preset.name,
      nameZh: preset.nameZh,
      api: preset.api,
      baseUrl: preset.baseUrl,
      ...(preset.authHeader !== undefined ? { authHeader: preset.authHeader } : {}),
      requiresEndpoint: preset.requiresEndpoint,
      ...(preset.hostDefault !== undefined ? { hostDefault: preset.hostDefault } : {}),
      ...(preset.hostChoices !== undefined ? { hostChoices: preset.hostChoices } : {}),
      models: preset.models,
    }
    const digest = createHash('sha256').update(JSON.stringify(norm)).digest('hex')
    if (existsSync(join(dir, 'provider.json'))) {
      const plugin = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf-8'))
      const provider = JSON.parse(readFileSync(join(dir, 'provider.json'), 'utf-8'))
      const options = JSON.parse(readFileSync(join(dir, 'options.json'), 'utf-8'))
      const hostOpt = options.options.find((o) => o.key === 'host')
      const expectModels = provider.models.map((m) => ({
        id: m.id,
        name: m.name,
        ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
        ...(m.api !== undefined ? { api: m.api } : {}),
        ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
      }))
      check(
        `preset ${slug} matches plugin/provider/options verbatim`,
        preset.providerId === `apikey_${slug}` &&
          preset.name === (plugin.nameEn ?? plugin.name) &&
          preset.nameZh === plugin.name &&
          preset.api === provider.api &&
          preset.baseUrl === provider.baseUrl &&
          preset.authHeader === provider.authHeader &&
          preset.requiresEndpoint === (slug === 'azure') &&
          JSON.stringify(preset.models) === JSON.stringify(expectModels) &&
          (!hostOpt ||
            (preset.hostDefault === hostOpt.default &&
              JSON.stringify(preset.hostChoices) === JSON.stringify(hostOpt.choices))),
        JSON.stringify({ preset, expectModels }),
      )
    } else {
      check(`preset ${slug} matches frozen catalog snapshot`, digest === PRESET_DIGESTS[slug], `${digest} != ${PRESET_DIGESTS[slug]}`)
    }
  }
  check('xai grok-4.5 keeps openai-responses api override', getApiKeyProviderPreset('xai')?.models.find((m) => m.id === 'grok-4.5')?.api === 'openai-responses')
  check('getApiKeyProviderPreset accepts slug / apikey id / legacy id', getApiKeyProviderPreset('openai')?.slug === 'openai' && getApiKeyProviderPreset('apikey_openai')?.slug === 'openai' && getApiKeyProviderPreset('plugin_provider-openai')?.slug === 'openai')
  check('isApiKeyProviderId accepts built-ins, rejects legacy/others', isApiKeyProviderId('apikey_openai') && !isApiKeyProviderId('plugin_provider-openai') && !isApiKeyProviderId('apikey_unknown'))

  // ── 2. normalize legacy ids only for the 13 built-ins ─────────────────────
  {
    let normOk = true
    for (const slug of API_KEY_PROVIDER_SLUGS) {
      if (normalizeLegacyApiKeyProviderId(`plugin_provider-${slug}`) !== `apikey_${slug}`) normOk = false
    }
    check('normalizeLegacyApiKeyProviderId maps all 13 legacy ids', normOk)
    check(
      'normalizeLegacyApiKeyProviderId leaves outsiders untouched',
      normalizeLegacyApiKeyProviderId('custom_abc') === 'custom_abc' &&
        normalizeLegacyApiKeyProviderId('openai') === 'openai' &&
        normalizeLegacyApiKeyProviderId('fatiaoai-oauth') === 'fatiaoai-oauth' &&
        normalizeLegacyApiKeyProviderId('plugin_foo') === 'plugin_foo' &&
        normalizeLegacyApiKeyProviderId('plugin_provider-unknown') === 'plugin_provider-unknown',
    )
  }

  // ── 3. save seals key in credentials.enc, never settings.json ─────────────
  const root1 = newRoot('save')
  {
    const res = await saveApiKeyProviderConfig(root1, { slug: 'openai', apiKey: 'sk-test-openai-secret' })
    check('save openai ok', res.ok === true, JSON.stringify(res))
    check('save returns ready row with resolved baseUrl', res.ok && res.value.provider.hasKey === true && res.value.provider.ready === true && res.value.provider.resolvedBaseUrl === 'https://api.openai.com/v1' && res.value.provider.models.length === 15)
    check('row JSON never carries the api key', res.ok && !JSON.stringify(res).includes('sk-test-openai-secret'))
    const sealed = readCredentialSync(root1, 'apikey_openai')
    check('api key sealed under apikey_openai', sealed?.type === 'api_key' && sealed.key === 'sk-test-openai-secret')
    check('settings.json has no plaintext key', !settingsText(root1).includes('sk-test-openai-secret'))
    check('credentials.enc has no plaintext key', !credsText(root1).includes('sk-test-openai-secret'))
    check('resolveApiKeyProviderSecret returns saved key', resolveApiKeyProviderSecret(root1, 'openai') === 'sk-test-openai-secret')

    const nullKey = await saveApiKeyProviderConfig(root1, { slug: 'openai', apiKey: 'x'.repeat(8193) })
    check('oversized key rejected', nullKey.ok === false && /at most/.test(nullKey.message))
    const unknown = await saveApiKeyProviderConfig(root1, { slug: 'not-a-provider', apiKey: 'k' })
    check('unknown provider rejected', unknown.ok === false)
  }

  // ── 4. host (qwen) + endpoint (azure) config & base URL resolution ────────
  const root2 = newRoot('config')
  {
    const q1 = await saveApiKeyProviderConfig(root2, { slug: 'qwen', apiKey: 'sk-qwen', host: 'dashscope-intl.aliyuncs.com' })
    check('qwen intl resolved', q1.ok && q1.value.provider.resolvedBaseUrl === 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' && q1.value.provider.host === 'dashscope-intl.aliyuncs.com')
    const q2 = await saveApiKeyProviderConfig(root2, { slug: 'qwen', host: 'dashscope.aliyuncs.com' })
    check('qwen cn resolved', q2.ok && q2.value.provider.resolvedBaseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1' && q2.value.provider.host === 'dashscope.aliyuncs.com')
    const qBad = await saveApiKeyProviderConfig(root2, { slug: 'qwen', host: 'evil.example.com' })
    check('qwen rejects arbitrary host', qBad.ok === false && /host must be one of/.test(qBad.message))

    const azBad = [
      'http://127.0.0.1/foo',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://localhost/foo',
      'https://10.0.0.1/foo',
      '',
    ]
    for (const endpoint of azBad) {
      if (endpoint === '') {
        check('azure empty endpoint yields unresolved row', resolveApiKeyProviderBaseUrl(getApiKeyProviderPreset('azure'), {}).ok === false)
        continue
      }
      const r = await saveApiKeyProviderConfig(root2, { slug: 'azure', endpoint })
      check(`azure rejects unsafe endpoint ${endpoint}`, r.ok === false, JSON.stringify(r))
    }
    const azOk = await saveApiKeyProviderConfig(root2, { slug: 'azure', endpoint: 'https://my-res.openai.azure.com/', apiKey: 'sk-azure' })
    check('azure accepts valid endpoint + key', azOk.ok && azOk.value.provider.ready === true && azOk.value.provider.endpoint === 'https://my-res.openai.azure.com/' && azOk.value.provider.resolvedBaseUrl === 'https://my-res.openai.azure.com/')
    check('settings.json stores only non-secret endpoint/host', (() => {
      const text = settingsText(root2)
      return !text.includes('sk-qwen') && !text.includes('sk-azure') && text.includes('my-res.openai.azure.com')
    })())
  }

  // ── 5. legacy key read-through + atomic verified migration ────────────────
  const root3 = newRoot('legacy-key')
  {
    writeCredentialSync(root3, 'plugin_provider-openai', { type: 'api_key', key: 'sk-legacy-openai' })
    check('legacy key readable through fallback', resolveApiKeyProviderSecret(root3, 'openai') === 'sk-legacy-openai')
    check('legacy key readable via apikey id argument', resolveApiKeyProviderSecret(root3, 'apikey_openai') === 'sk-legacy-openai')
    check('target apikey_openai absent before migration', readCredentialSync(root3, 'apikey_openai') === undefined)

    // Write failure: migration must not report success or leave a key.
    setEncryptedStoreWriteHookForTest(() => {
      throw new Error('simulated write failure')
    })
    invalidateEncryptedStoreCache()
    const failedMig = migrateLegacyApiKeyProviders(root3)
    setEncryptedStoreWriteHookForTest(null)
    invalidateEncryptedStoreCache()
    check('failed sealed write migrates no key', !failedMig.migratedKeys.includes('openai') && readCredentialSync(root3, 'apikey_openai') === undefined)
    check('legacy key survives failed migration', readCredentialSync(root3, 'plugin_provider-openai')?.key === 'sk-legacy-openai')

    const mig = migrateLegacyApiKeyProviders(root3)
    check('migration copies legacy key to apikey_openai', mig.migratedKeys.includes('openai') && readCredentialSync(root3, 'apikey_openai')?.key === 'sk-legacy-openai')
    check('legacy key retained for backward compatibility', readCredentialSync(root3, 'plugin_provider-openai')?.key === 'sk-legacy-openai')
    const again = migrateLegacyApiKeyProviders(root3)
    check('migration is idempotent', again.migratedKeys.length === 0 && again.migratedConfigs.length === 0)

    // New key saved after legacy wins over legacy fallback.
    const changed = await saveApiKeyProviderConfig(root3, { slug: 'openai', apiKey: 'sk-new-openai' })
    check('saved key overrides legacy key', changed.ok && resolveApiKeyProviderSecret(root3, 'openai') === 'sk-new-openai')
    check('legacy fallback never resurrects after clear', await (async () => {
      const c = await clearApiKeyProviderKey(root3, 'openai')
      if (!c.ok || c.value.provider.hasKey) return false
      const afterMig = migrateLegacyApiKeyProviders(root3)
      return (
        readCredentialSync(root3, 'apikey_openai') === undefined &&
        readCredentialSync(root3, 'plugin_provider-openai') === undefined &&
        afterMig.migratedKeys.length === 0 &&
        resolveApiKeyProviderSecret(root3, 'openai') === undefined &&
        listApiKeyProviderRows(root3).find((r) => r.slug === 'openai')?.hasKey === false
      )
    })())
  }

  // ── 6. legacy pack config.json migration (incl. .retired aside) ───────────
  const root4 = newRoot('legacy-config')
  {
    const azDir = join(root4, 'agent', 'plugins', 'provider-azure')
    mkdirSync(azDir, { recursive: true })
    writeFileSync(join(azDir, 'config.json'), JSON.stringify({ endpoint: 'https://legacy-res.openai.azure.com/', 'api-key': 'sk-leaked-azure' }, null, 2))
    const qDir = join(root4, 'agent', 'plugins', 'provider-qwen.retired')
    mkdirSync(qDir, { recursive: true })
    writeFileSync(join(qDir, 'config.json'), JSON.stringify({ host: 'dashscope.aliyuncs.com', 'api-key': 'sk-leaked-qwen' }, null, 2))
    writeCredentialSync(root4, 'plugin_provider-azure', { type: 'api_key', key: 'sk-azure-legacy' })

    const mig = migrateLegacyApiKeyProviders(root4)
    check('migratedConfigs includes azure + qwen', mig.migratedConfigs.includes('azure') && mig.migratedConfigs.includes('qwen'))
    check('legacy azure key also migrated', mig.migratedKeys.includes('azure') && readCredentialSync(root4, 'apikey_azure')?.key === 'sk-azure-legacy')
    const text = settingsText(root4)
    check('legacy plaintext config api-key values never persisted', !text.includes('sk-leaked-azure') && !text.includes('sk-leaked-qwen'))
    check('legacy config api-key values never sealed', resolveApiKeyProviderSecret(root4, 'azure') === 'sk-azure-legacy' && resolveApiKeyProviderSecret(root4, 'qwen') === undefined)

    const rows = listApiKeyProviderRows(root4)
    const azRow = rows.find((r) => r.slug === 'azure')
    const qRow = rows.find((r) => r.slug === 'qwen')
    check('azure endpoint migrated into row', azRow?.endpoint === 'https://legacy-res.openai.azure.com/' && azRow?.resolvedBaseUrl === 'https://legacy-res.openai.azure.com/' && azRow?.ready === true)
    check('qwen host migrated from retired aside into row', qRow?.host === 'dashscope.aliyuncs.com' && qRow?.resolvedBaseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1')
    const again = migrateLegacyApiKeyProviders(root4)
    check('config migration idempotent', again.migratedConfigs.length === 0 && again.migratedKeys.length === 0)

    // ── 7. runtime configs ────────────────────────────────────────────────
    const configs = buildApiKeyProviderRuntimeConfigs(root4)
    const byId = new Map(configs.map((c) => [c.id, c]))
    check('runtime configs skip unconfigured endpoint provider only when invalid; include valid azure', byId.has('apikey_azure') && byId.get('apikey_azure').config.baseUrl === 'https://legacy-res.openai.azure.com/')
    check('runtime configs include ready presets', byId.has('apikey_openai') && byId.has('apikey_qwen') && configs.length === 13)
    const xai = byId.get('apikey_xai')
    check(
      'runtime config preserves xai per-model api override',
      !!xai && xai.config.api === 'openai-completions' && xai.config.models.find((m) => m.id === 'grok-4.5')?.api === 'openai-responses',
    )
    check('runtime config resolves sealed key', byId.get('apikey_azure')?.apiKey === 'sk-azure-legacy' && byId.get('apikey_azure')?.hasKey === true)
    check('runtime config without key still has hasKey false', byId.get('apikey_openai')?.apiKey === undefined && byId.get('apikey_openai')?.hasKey === false)
  }

  // ── 8. stored configuration survives fresh settings-store load ────────────
  {
    setSettingsDataRoot(root2)
    invalidateEncryptedStoreCache()
    const rows = listApiKeyProviderRows(root2)
    const az = rows.find((r) => r.slug === 'azure')
    const q = rows.find((r) => r.slug === 'qwen')
    check('azure endpoint survives fresh settings load', az?.endpoint === 'https://my-res.openai.azure.com/' && az?.hasKey === true && az?.ready === true)
    check('qwen host survives fresh settings load', q?.host === 'dashscope.aliyuncs.com' && q?.ready === true)
  }
} finally {
  setEncryptedStoreWriteHookForTest(null)
  setSecretBackendForTest(null)
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

if (failed > 0) {
  console.error(`\napiKeyProviders.selfcheck FAILED (${failed}/${checks} failed, ${checks - failed} passed)`)
  process.exit(1)
}
console.log(`\napiKeyProviders.selfcheck PASS (${checks} checks)`)
