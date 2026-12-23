#!/usr/bin/env node
/**
 * pluginProviders selfcheck — run:
 *   node apps/desktop/src/main/pluginProviders.selfcheck.mjs
 *
 * Imports the REAL pluginProviders.ts via Node typeless ESM with a resolve
 * hook mapping extensionless relative specifiers to `.ts` (same mechanism
 * as pluginsStore.selfcheck.mjs). pluginProviders pulls only node:urlGuard
 * helpers and @fatiao/shared, so no electron is loaded.
 */
import { join as joinPath } from 'node:path'

installTsHooks()

const {
  pluginProviderId,
  interpolateProviderHeaders,
  interpolateProviderBaseUrl,
  toPluginProviderConfig,
  assertPluginProviderUrl,
} = await import('./pluginProviders.ts')

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// pluginProviderId
check('pluginProviderId prefix', pluginProviderId('free-ai') === 'plugin_free-ai')

// interpolateProviderHeaders
{
  const r = interpolateProviderHeaders(
    { Authorization: 'Bearer {{config.token}}' },
    { token: 'abc' },
  )
  check('interpolate replaces config token', r.ok && r.headers.Authorization === 'Bearer abc')
}

{
  const r = interpolateProviderHeaders(
    { Authorization: 'Bearer {{input.x}}' },
    {},
  )
  check('interpolate rejects input.x', !r.ok)
}

{
  const r = interpolateProviderHeaders(
    { Authorization: 'Bearer {{foo}}' },
    {},
  )
  check('interpolate rejects leftover {{foo}}', !r.ok)
}

{
  const r = interpolateProviderHeaders({ Authorization: 'Bearer xyz' }, {})
  check('interpolate allows Authorization', r.ok)
}

{
  const r = interpolateProviderHeaders({ 'X-Evil': 'v' }, {})
  check('interpolate allows x-* header X-Evil', r.ok)
}
{
  const r = interpolateProviderHeaders({ Host: 'evil' }, {})
  check('interpolate rejects unknown header Host', !r.ok)
}
{
  const r = interpolateProviderHeaders({ 'x-forwarded-for': '1.1.1.1' }, {})
  check('interpolate rejects hop-by-hop x-forwarded-for', !r.ok)
}
{
  const r = interpolateProviderHeaders({ 'x-forwarded-port': '443' }, {})
  check('interpolate rejects hop-by-hop x-forwarded-port', !r.ok)
}

{
  const r = interpolateProviderHeaders({ Authorization: 'a\r\nb' }, {})
  check('interpolate rejects CRLF in value', !r.ok)
}

// assertPluginProviderUrl — http + private loopback globally allowed
check('url accepts http public host', assertPluginProviderUrl('http://api.example.com/v1').ok)
check('url accepts http loopback', assertPluginProviderUrl('http://127.0.0.1:17890/v1').ok)
check('url accepts https loopback', assertPluginProviderUrl('https://127.0.0.1/v1').ok)
check('url accepts https public host', assertPluginProviderUrl('https://api.example.com/v1').ok)
check('url rejects file', !assertPluginProviderUrl('file:///C:/Windows').ok)
check('url rejects javascript', !assertPluginProviderUrl('javascript:alert(1)').ok)

{
  const r = interpolateProviderBaseUrl('https://{{config.host}}/v1', { host: 'api.example.com' })
  check('interpolateProviderBaseUrl replaces host', r.ok && r.baseUrl === 'https://api.example.com/v1')
}
{
  const r = interpolateProviderBaseUrl('https://{{input.x}}/v1', {})
  check('interpolateProviderBaseUrl rejects input.x', !r.ok)
}
{
  const r = interpolateProviderBaseUrl('https://{{foo}}/v1', {})
  check('interpolateProviderBaseUrl rejects leftover {{foo}}', !r.ok)
}
{
  // Blank substitution used to yield `https:///v1` → WHATWG hostname `v` → a real
  // DNS/NetBIOS stall at boot and in every worker (win-x64: 2,778ms per cold boot).
  const r = interpolateProviderBaseUrl('https://{{config.host}}/v1', {})
  check('interpolateProviderBaseUrl missing key is refused (no empty-host URL)', !r.ok, JSON.stringify(r))
}
{
  const r = interpolateProviderBaseUrl('https://{{config.host}}/v1', { host: '   ' })
  check('interpolateProviderBaseUrl blank (whitespace) key is refused', !r.ok, JSON.stringify(r))
}
{
  const r = interpolateProviderBaseUrl('https://{{config.host}}/compatible-mode/v1', {
    host: 'dashscope.aliyuncs.com',
  })
  check(
    'interpolateProviderBaseUrl qwen pack shape resolves a real host',
    r.ok && r.baseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    JSON.stringify(r),
  )
}
check(
  'assertPluginProviderUrl allows http',
  assertPluginProviderUrl('http://evil.example/v1').ok,
)

// toPluginProviderConfig
{
  const cfg = toPluginProviderConfig(
    { baseUrl: 'https://api.example.com/v1', models: [{ id: 'm1', name: 'M1', contextWindow: 1000 }] },
    { Authorization: 'Bearer x' },
    'FreeAI',
  )
  check('toPluginProviderConfig displayName sets name', cfg.name === 'FreeAI')
  check(
    'toPluginProviderConfig api openai-completions + authHeader',
    cfg.api === 'openai-completions' && cfg.authHeader === true,
  )
  check(
    'toPluginProviderConfig model shape',
    cfg.models[0].api === 'openai-completions' &&
      cfg.models[0].reasoning === false &&
      cfg.models[0].contextWindow === 1000 &&
      cfg.models[0].cost.input === 0,
  )
}

// ── wire-api / authHeader / reasoning wiring (provider-plugin-split §3.2) ──
// Hardcoding `openai-completions` made anthropic/google/mistral packs fail at
// REQUEST time, not at load time. These four cases are the contract.
{
  // provider-level api is the default for every model
  const cfg = toPluginProviderConfig(
    {
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      models: [{ id: 'claude-sonnet-5' }, { id: 'claude-haiku-4-5' }],
    },
    {},
  )
  check(
    'provider-level api becomes cfg.api AND the per-model default',
    cfg.api === 'anthropic-messages' && cfg.models.every((m) => m.api === 'anthropic-messages'),
  )
}
{
  // per-model api WINS over the provider-level one
  const cfg = toPluginProviderConfig(
    {
      baseUrl: 'https://api.x.ai/v1',
      api: 'openai-completions',
      models: [{ id: 'grok-4.5', api: 'openai-responses' }, { id: 'grok-4.3' }],
    },
    {},
  )
  check(
    'per-model api overrides the provider-level api',
    cfg.api === 'openai-completions' &&
      cfg.models[0].api === 'openai-responses' &&
      cfg.models[1].api === 'openai-completions',
  )
}
{
  const cfg = toPluginProviderConfig(
    { baseUrl: 'https://api.example.com/v1', authHeader: false, models: [{ id: 'm' }] },
    {},
  )
  check('authHeader:false reaches the provider config', cfg.authHeader === false)
  const dflt = toPluginProviderConfig({ baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] }, {})
  check('authHeader absent defaults to true', dflt.authHeader === true)
}
{
  const cfg = toPluginProviderConfig(
    { baseUrl: 'https://api.example.com/v1', models: [{ id: 'm', reasoning: true }, { id: 'n' }] },
    {},
  )
  check(
    'reasoning:true is per model, default false',
    cfg.models[0].reasoning === true && cfg.models[1].reasoning === false,
  )
}
{
  // No silent fallback on an unknown protocol: whatever the caller passes is
  // passed through, and unknown ids are rejected at validation time instead.
  const cfg = toPluginProviderConfig(
    { baseUrl: 'https://api.example.com/v1', api: 'mistral-conversations', models: [{ id: 'm' }] },
    {},
  )
  check(
    'a non-openai protocol is not rewritten to openai-completions',
    cfg.api === 'mistral-conversations' && cfg.models[0].api === 'mistral-conversations',
  )
}

console.log(`\n${passed} passed, ${failed} failed (behavior)`)

// ── SOURCE GREPS (integration wiring; do NOT import modelAuth) ──
import { readFileSync } from 'node:fs'
import { installTsHooks } from '../../scripts/selfcheckHarness.mjs'

function grepCheck(name, fileRel, needles) {
  const src = readFileSync(joinPath(process.cwd(), fileRel), 'utf-8')
  const missing = needles.filter((n) => !src.includes(n))
  check(name, missing.length === 0)
  if (missing.length) console.log(`   missing: ${missing.join(', ')}`)
}

grepCheck('modelAuth ensure wires plugins', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'listEnabledPluginProviders',
  'unregisterProvider',
  'plugin_',
  'interpolateProviderBaseUrl',
  'resolvePluginModelConfigKey',
  'resolvePluginChatModel',
  'toPluginProviderConfig(',
])
// Static pack credential must be applied BEFORE the auth switch: pi sets
// authHeader=true for plugin providers and re-writes Authorization from the
// runtime key, so a literal authorization header is silently replaced by
// `Bearer public` (upstream → 401). See PluginProvider.apiKey.
check(
  'modelAuth applies provider.apiKey before the auth switch',
  (() => {
    const src = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/agent/modelAuth.ts'), 'utf-8')
    const staticKeyAt = src.indexOf('row.provider.apiKey')
    const authSwitchAt = src.indexOf('const auth = row.provider.auth')
    return staticKeyAt !== -1 && authSwitchAt !== -1 && staticKeyAt < authSwitchAt
  })(),
)
// Provider DNS validation remains enabled in every runtime, including worker.
grepCheck('sandbox worker runs plugin-provider DNS validation', 'apps/desktop/src/main/agent/sandbox/agentWorker.ts', [
  'ensureCustomProvidersRegistered(modelRuntime, dataRoot)',
])
grepCheck('modelAuth always validates plugin-provider DNS', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'await assertResolvedIp(urlCheck.url.hostname)',
])
// provider-plugin-split §3.4: persistApiKey no longer refuses `plugin_*`
// wholesale — the slug-bound guard lives at the host-service boundary
// (providerKeyHost.pluginIdRefusal), and a provider pack's key MUST reach the
// same sealed store the runtimes read. Pin both halves.
grepCheck('modelAuth persistApiKey no longer throws for plugin_', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'agent/credentials/providerKeyHost.ts#pluginIdRefusal',
])
check(
  'modelAuth persistApiKey has no plugin_ refusal left',
  (() => {
    const src = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/agent/modelAuth.ts'), 'utf-8')
    const body = /export async function persistApiKey[\s\S]*?\n}/.exec(src)
    if (!body) return false
    // The explanatory comment is allowed to name plugin_*; the CODE is not.
    const code = body[0].replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    return !/plugin_/.test(code)
  })(),
)
grepCheck('providerKeyHost owns the slug-bound plugin_ guard', 'apps/desktop/src/main/agent/credentials/providerKeyHost.ts', [
  'export function pluginIdRefusal',
  'plugin providers may only write their own key',
])
grepCheck('pluginRuntime forwards the caller slug to both key services', 'apps/desktop/src/main/pluginRuntime.ts', [
  "provideHostService('saveProviderKey', async (args, callerSlug)",
  "provideHostService('providerKeyStatus', async (args, callerSlug)",
  'saveProviderKey(args, callerSlug)',
  'providerKeyStatus(args, callerSlug)',
])
check(
  'pluginRuntime no longer registers retired provider-OAuth services',
  (() => {
    const src = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/pluginRuntime.ts'), 'utf-8')
    return ['providerOAuthLogin', 'providerOAuthLogout', 'providerOAuthCancel'].every((n) => !src.includes(`provideHostService('${n}'`))
  })(),
)
check(
  'hostBridge allowlist no longer admits retired provider-OAuth services',
  (() => {
    const src = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/plugins/hostBridge.ts'), 'utf-8')
    const line = src.split('\n').find((l) => l.includes('HOST_SERVICE_ALLOWLIST')) ?? ''
    return ['providerOAuthLogin', 'providerOAuthLogout', 'providerOAuthCancel'].every((n) => !line.includes(`'${n}'`))
  })(),
)
grepCheck('modelAuth skips adopted packs before the URL/DNS checks', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'if (provider.providerId) continue',
])
grepCheck('modelAuth resolves provider.oauth into ExtensionOAuthConfig', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'resolvePluginOAuth',
  'refreshToken:',
  'getApiKey:',
])
grepCheck('modelAuth reads the sealed key before the config-key option', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'readStoredKey(root, row.id)',
])
// §3.6 deleted the builtin-provider IPC. `modelAuth:answer` is the ONE channel
// kept, because providerOAuthLogin blocks on the builtin OAuth flows' prompts
// (openai-codex asks for the login method). It now lives with the pending
// registry, not with the IPC file's dead login state.
grepCheck('modelAuthIpc no longer owns the deleted login/azure channels', 'apps/desktop/src/main/agent/modelAuthIpc.ts', [
  'registerAuthPromptAnswerIpc()',
])
check(
  'the four deleted IPC channels are gone',
  (() => {
    const src = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/agent/modelAuthIpc.ts'), 'utf-8')
    return ['modelAuth:login', 'modelAuth:logout', 'modelAuth:setAzureEndpoint', 'modelAuth:cancelLogin'].every(
      (ch) => !src.includes(`'${ch}'`),
    )
  })(),
)
grepCheck('modelAuthInteraction owns the answer channel + pending registry', 'apps/desktop/src/main/agent/modelAuthInteraction.ts', [
  "ipcMain.handle('modelAuth:answer'",
  'export function registerAuthPromptAnswerIpc',
  'export function createAuthInteraction',
  'const pendingPrompts = new Map',
])
check(
  'modelAuthInteraction keeps host OAuth interaction and drops provider-pack login plumbing',
  (() => {
    const src = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/agent/modelAuthInteraction.ts'), 'utf-8')
    return src.includes('export function createAuthInteraction') &&
      src.includes('export function rejectAllPending') &&
      !/providerOAuthLogin|activeAbortController/.test(src)
  })(),
)
check(
  'modelAuth key precedence: sealed store → static apiKey → config-key',
  (() => {
    const src = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/agent/modelAuth.ts'), 'utf-8')
    const loop = src.slice(src.indexOf('for (const row of toRegister)'))
    const sealed = loop.indexOf('readStoredKey(root, row.id)')
    const staticKey = loop.indexOf('row.provider.apiKey')
    const cfgKey = loop.indexOf('row.provider.apiKeyConfigKey')
    return sealed !== -1 && staticKey !== -1 && cfgKey !== -1 && sealed < staticKey && staticKey < cfgKey
  })(),
)
// custom_* providers are host-owned since 2026-10-27 (the models pack was
// deleted and `customModelsAllowed` with it), so this gate no longer names the
// capability gate — there is no gate to name.
grepCheck('modelAuth registers custom_* providers', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'registerModelProvider',
  "startsWith('custom_')",
])
grepCheck('llmConfig isolates plugin_', 'apps/desktop/src/main/agent/llmConfig.ts', [
  'plugin_',
  'resolvePluginChatModel',
])
grepCheck('childSession passes dataRoot', 'apps/desktop/src/main/agent/childSession.ts', [
  'ensureCustomProvidersRegistered(rt, dataRoot)',
])
grepCheck('workerHost registers providers with DNS validation', 'apps/desktop/src/main/agent/sandbox/workerHost.ts', [
  'ensureCustomProvidersRegistered(rt)',
])

console.log(`\n${passed} passed, ${failed} failed (behavior + grep)`)
process.exit(failed ? 1 : 0)
