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
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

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
  const r = interpolateProviderBaseUrl('https://{{config.host}}/v1', {})
  check('interpolateProviderBaseUrl missing key becomes empty', r.ok && r.baseUrl === 'https:///v1')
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

console.log(`\n${passed} passed, ${failed} failed (behavior)`)

// ── SOURCE GREPS (integration wiring; do NOT import modelAuth) ──
import { readFileSync } from 'node:fs'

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
// The sandbox cannot resolve DNS (only the egress-proxy port is reachable), so
// the plugin-provider DNS gate would drop every public-host pack inside the
// worker — the worker passes skipDnsCheck and main still validates the same rows.
grepCheck('sandbox worker skips the plugin-provider DNS gate', 'apps/desktop/src/main/agent/sandbox/agentWorker.ts', [
  'skipDnsCheck: true',
])
grepCheck('modelAuth exposes the DNS-gate bypass for the worker', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'skipDnsCheck',
])
grepCheck('modelAuth persistApiKey guards plugin_', 'apps/desktop/src/main/agent/modelAuth.ts', [
  "startsWith('plugin_')",
])
grepCheck('modelAuth custom_* gated by ModelPort', 'apps/desktop/src/main/agent/modelAuth.ts', [
  'customModelsAllowed',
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
grepCheck('workerHost wires plugins + isolates key', 'apps/desktop/src/main/agent/sandbox/workerHost.ts', [
  'listEnabledPluginProviders',
  'plugin_',
  'interpolateProviderBaseUrl',
])

console.log(`\n${passed} passed, ${failed} failed (behavior + grep)`)
process.exit(failed ? 1 : 0)
