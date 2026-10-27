#!/usr/bin/env node
/**
 * pluginProvidersOAuth.selfcheck — provider-plugin-split §3.3 / §3.4 wiring.
 *
 * Run (needs tsx for the real TS modules):
 *   node --import tsx apps/desktop/src/main/pluginProvidersOAuth.selfcheck.mjs
 *
 * This drives the REAL `ensureCustomProvidersRegistered` (agent/modelAuth.ts)
 * against a FAKE runtime and REAL on-disk pack fixtures — no synthetic row
 * injection, no restructuring of modelAuth. What it pins:
 *
 *   (a) a pack row with `oauth: 'github-copilot'` registers `plugin_<slug>` with
 *       a pi `oauth` config whose login/refreshToken/getApiKey DELEGATE to the
 *       builtin flow (the pinned pi already ships it; the clone must not
 *       reimplement it);
 *   (b) a pack row with `providerId: 'github-copilot'` (adopt-builtin) registers
 *       NOTHING under `plugin_*` — it is the card/UI for the builtin provider,
 *       which keeps its per-credential baseUrl and model filter;
 *   (c) an unknown builtin id (`oauth: 'nope'`) is SKIPPED without throwing —
 *       both halves: the store rejects the field at load time, and a
 *       store-legal id the runtime does not ship is skipped with one log line;
 *   (d) a stored sealed credential for `plugin_x` WINS over the `config-key`
 *       option value, and over a static `provider.apiKey`.
 *
 * Negative control: neuter the sealed-key read in modelAuth.ts (or the oauth
 * delegation) and (a)/(d) go red by name.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

// Reversible stub cipher: the sealed store must work on a box with no keyring.
const KEY = 0x22
const { setSecretBackendForTest } = await import('./agent/credentials/secretBox.ts')
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => {
    const b = Buffer.from(plain, 'utf8')
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ KEY
    return Buffer.concat([Buffer.from('KXNPLG'), out])
  },
  decrypt: (sealed) => {
    if (sealed.subarray(0, 6).toString('utf8') !== 'KXNPLG') throw new Error('bad magic')
    const body = sealed.subarray(6)
    const out = Buffer.alloc(body.length)
    for (let i = 0; i < body.length; i++) out[i] = body[i] ^ KEY
    return out.toString('utf8')
  },
})

const { invalidateEncryptedStoreCache } = await import('./agent/credentials/encryptedStore.ts')
const { setSettingsDataRoot } = await import('./settings/store.ts')
const { validateProviderJson, readPluginProvider } = await import('./pluginsStore.ts')
const modelAuth = await import('./agent/modelAuth.ts')
const { ensureCustomProvidersRegistered, setModelAuthDataRoot, getCredentialStore } = modelAuth

// ── fixtures ──

/** Write one provider pack into a fresh data root. */
function writePack(root, slug, provider, config) {
  const dir = join(root, 'agent', 'plugins', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({ id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['provider'] }),
  )
  writeFileSync(join(dir, 'provider.json'), JSON.stringify(provider))
  writeFileSync(
    join(dir, 'options.json'),
    JSON.stringify({
      options: [{ key: 'api-key', label: 'API Key', type: 'password', required: false, default: '' }],
    }),
  )
  if (config) writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
  return dir
}

/** Builtin OAuth flow, as the pinned pi exposes it via `provider.auth.oauth`. */
function builtinFlow() {
  const calls = { login: 0, refresh: 0 }
  return {
    calls,
    name: 'GitHub Copilot',
    login: async (callbacks) => {
      calls.login++
      return { type: 'oauth', refresh: 'r-token', access: 'a-token', expires: 0, seen: callbacks }
    },
    refresh: async (credential) => {
      calls.refresh++
      return credential
    },
    toAuth: async () => ({ apiKey: 'a-token' }),
  }
}

/**
 * Fake ModelRuntime: only the members `ensureCustomProvidersRegistered` touches.
 * `builtins` is what `rt.getProviders()` starts with.
 */
function makeRuntime(builtins) {
  const providers = builtins.map((p) => ({ ...p }))
  const registered = new Map()
  const keys = new Map()
  const unregistered = []
  return {
    registered,
    keys,
    unregistered,
    providers,
    getProviders: () => providers,
    getProvider: (id) => providers.find((p) => p.id === id),
    registerProvider(id, cfg) {
      registered.set(id, cfg)
      const entry = { id, name: cfg.name ?? id, baseUrl: cfg.baseUrl, auth: cfg.oauth ? { oauth: cfg.oauth } : { apiKey: { name: 'k' } } }
      const at = providers.findIndex((p) => p.id === id)
      if (at >= 0) Object.assign(providers[at], entry)
      else providers.push(entry)
    },
    unregisterProvider(id) {
      registered.delete(id)
      const at = providers.findIndex((p) => p.id === id)
      if (at >= 0) providers.splice(at, 1)
      unregistered.push(id)
    },
    async setRuntimeApiKey(id, key) {
      keys.set(id, key)
    },
    async removeRuntimeApiKey(id) {
      keys.delete(id)
    },
    getRegisteredProviderConfig: (id) => registered.get(id),
    hasConfiguredAuth: () => true,
    getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
  }
}

const ROOT = mkdtempSync(join(tmpdir(), 'fatiao-pluginProvidersOAuth-'))
const rootFor = (name) => join(ROOT, name)

/** Fresh data root + fresh fake runtime + settings root bound to that root. */
function scenario(name, builtins) {
  const root = rootFor(name)
  mkdirSync(join(root, 'agent'), { recursive: true })
  setModelAuthDataRoot(root)
  setSettingsDataRoot(root)
  invalidateEncryptedStoreCache()
  return { root, rt: makeRuntime(builtins) }
}

const ghBuiltin = { id: 'github-copilot', name: 'GitHub Copilot', auth: { oauth: builtinFlow() } }

try {
  // ── (a) oauth as a BUILTIN id: clone registers, delegates to the builtin flow ──
  {
    const { root, rt } = scenario('clone', [ghBuiltin])
    writePack(root, 'ghclone', {
      baseUrl: 'http://127.0.0.1:9/v1',
      oauth: 'github-copilot',
      // schema requires >=1 model even for an OAuth-only pack
      models: [{ id: 'gpt-5.2', name: 'GPT-5.2' }, { id: 'gpt-5.1', name: 'GPT-5.1' }],
    })
    await ensureCustomProvidersRegistered(rt, root)

    const cfg = rt.registered.get('plugin_ghclone')
    check('(a) oauth pack registers plugin_<slug>', !!cfg, [...rt.registered.keys()].join(','))
    check('(a) the registered config carries an oauth object', !!cfg && typeof cfg.oauth === 'object')
    check(
      '(a) oauth.name comes from the builtin flow',
      cfg?.oauth?.name === ghBuiltin.auth.oauth.name,
      cfg?.oauth?.name,
    )
    check(
      '(a) the declared models reach the provider config',
      cfg?.models?.length === 2 && cfg.models[0].id === 'gpt-5.2',
    )

    const flow = ghBuiltin.auth.oauth
    const callbacks = { signal: new AbortController().signal, prompt: async () => 'x', notify() {} }
    const cred = await cfg.oauth.login(callbacks)
    check('(a) oauth.login delegates to the builtin login', flow.calls.login === 1, String(flow.calls.login))
    check('(a) oauth.login passes the caller callbacks through', cred?.seen === callbacks)
    await cfg.oauth.refreshToken(cred)
    check('(a) oauth.refreshToken delegates to the builtin refresh', flow.calls.refresh === 1)
    check(
      '(a) oauth.getApiKey maps the credential access token',
      cfg.oauth.getApiKey({ type: 'oauth', access: 'A', refresh: 'R', expires: 0 }) === 'A',
    )
    check('(a) oauth.getApiKey falls back to apiKey/key then empty', cfg.oauth.getApiKey({ apiKey: 'K' }) === 'K' && cfg.oauth.getApiKey({}) === '')
  }

  // ── (b) adopt-builtin (providerId): NO plugin_* provider at all ────────────
  {
    const { root, rt } = scenario('adopt', [ghBuiltin])
    writePack(root, 'ghcop', {
      baseUrl: 'http://127.0.0.1:9/v1',
      oauth: 'github-copilot',
      providerId: 'github-copilot',
      models: [{ id: 'gpt-5.2', name: 'GPT-5.2' }],
    })
    // A normal pack next to it, so "registers nothing" is proven against a
    // populated map rather than an empty one.
    writePack(root, 'plainpack', {
      baseUrl: 'http://127.0.0.1:9/v1',
      models: [{ id: 'm' }],
    })
    await ensureCustomProvidersRegistered(rt, root)

    check('(b) the control pack still registers', rt.registered.has('plugin_plainpack'))
    check(
      '(b) adopt-builtin pack registers NO plugin_* provider',
      !rt.registered.has('plugin_ghcop'),
      [...rt.registered.keys()].join(','),
    )
    check(
      '(b) no provider id mentions the adopt slug',
      !rt.registered.has('plugin_github-copilot') && !rt.providers.some((p) => p.id.includes('ghcop')),
    )
    check(
      "(b) the adopt pack's provider.json is still on disk untouched",
      readPluginProvider(join(root, 'agent', 'plugins', 'ghcop'))?.providerId === 'github-copilot',
    )
  }

  // ── (c) unknown builtin: skipped, never throws ─────────────────────────────
  {
    // (c1) `oauth: 'nope'` cannot even load — the provider.json validator is
    //      fail-closed, so the pack never reaches the runtime.
    const badDir = writePack(rootFor('nope'), 'nopepack', {
      baseUrl: 'http://127.0.0.1:9/v1',
      oauth: 'nope',
      models: [{ id: 'm' }],
    })
    const verdict = validateProviderJson({
      baseUrl: 'http://127.0.0.1:9/v1',
      oauth: 'nope',
      models: [{ id: 'm' }],
    })
    check('(c1) validateProviderJson rejects an unknown builtin oauth id', verdict.ok === false)
    check(
      '(c1) the reason names the field and the allowed set',
      /provider\.oauth/.test(verdict.message ?? '') && /github-copilot/.test(verdict.message ?? ''),
      verdict.message,
    )
    check('(c1) readPluginProvider skips the pack (no provider row)', readPluginProvider(badDir) === null)

    // (c2) a STORE-LEGAL id the runtime does not ship: skipped with one log line.
    const { root, rt } = scenario('missingflow', [ghBuiltin]) // no openai-codex
    writePack(root, 'codepack', {
      baseUrl: 'http://127.0.0.1:9/v1',
      oauth: 'openai-codex',
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
    })
    writePack(root, 'afterpack', { baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'm' }] })
    const warns = []
    const realWarn = console.warn
    console.warn = (...args) => warns.push(args.join(' '))
    let threw = null
    try {
      await ensureCustomProvidersRegistered(rt, root)
    } catch (err) {
      threw = err
    } finally {
      console.warn = realWarn
    }
    check('(c2) ensureCustomProvidersRegistered does not throw', threw === null, String(threw))
    check('(c2) the pack with the missing builtin flow is skipped', !rt.registered.has('plugin_codepack'))
    check('(c2) the other packs still register', rt.registered.has('plugin_afterpack'))
    check(
      '(c2) exactly one log line naming the skipped pack',
      warns.filter((w) => w.includes('plugin provider codepack skipped')).length === 1,
      JSON.stringify(warns),
    )
    check('(c2) the run does not throw for oauth:nope either', await (async () => {
      const s = scenario('nope-run', [ghBuiltin])
      writePack(s.root, 'nopepack', { baseUrl: 'http://127.0.0.1:9/v1', oauth: 'nope', models: [{ id: 'm' }] })
      try {
        await ensureCustomProvidersRegistered(s.rt, s.root)
        return !s.rt.registered.has('plugin_nopepack')
      } catch {
        return false
      }
    })())
  }

  // ── (d) sealed credential wins over config-key and static apiKey ────────────
  {
    const { root, rt } = scenario('sealed', [ghBuiltin])
    writePack(
      root,
      'sealedpack',
      {
        baseUrl: 'http://127.0.0.1:9/v1',
        auth: 'config-key',
        apiKeyConfigKey: 'api-key',
        models: [{ id: 'm' }],
      },
      { 'api-key': 'sk-from-config' },
    )
    writePack(
      root,
      'staticpack',
      {
        baseUrl: 'http://127.0.0.1:9/v1',
        auth: 'config-key',
        apiKeyConfigKey: 'api-key',
        apiKey: 'sk-static',
        models: [{ id: 'm' }],
      },
      { 'api-key': 'sk-from-config-2' },
    )
    writePack(root, 'publicpack', { baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'm' }] })

    await ensureCustomProvidersRegistered(rt, root)
    check('(d) baseline: config-key option value reaches the runtime', rt.keys.get('plugin_sealedpack') === 'sk-from-config')
    check('(d) baseline: static provider.apiKey wins over the config value', rt.keys.get('plugin_staticpack') === 'sk-static')
    check('(d) baseline: auth absent ⇒ the public runtime key', rt.keys.get('plugin_publicpack') === 'public')

    // The pack saves a real key through the sealed store (saveProviderKey path).
    await getCredentialStore(root).modify('plugin_sealedpack', async () => ({ type: 'api_key', key: 'sk-from-sealed' }))
    await getCredentialStore(root).modify('plugin_staticpack', async () => ({ type: 'api_key', key: 'sk-sealed-2' }))
    check(
      '(d) the sealed credential is readable through the runtime store',
      getCredentialStore(root).resolveApiKey('plugin_sealedpack') === 'sk-from-sealed',
    )

    await ensureCustomProvidersRegistered(rt, root)
    check(
      '(d) a stored sealed key WINS over the config-key option value',
      rt.keys.get('plugin_sealedpack') === 'sk-from-sealed',
      rt.keys.get('plugin_sealedpack'),
    )
    check(
      '(d) a stored sealed key WINS over the static provider.apiKey',
      rt.keys.get('plugin_staticpack') === 'sk-sealed-2',
      rt.keys.get('plugin_staticpack'),
    )
    check('(d) untouched providers keep their key', rt.keys.get('plugin_publicpack') === 'public')

    // Clearing the sealed entry falls back to the config value again (not "sticky").
    await getCredentialStore(root).delete('plugin_sealedpack')
    await ensureCustomProvidersRegistered(rt, root)
    check(
      '(d) after clearing the sealed key the config value applies again',
      rt.keys.get('plugin_sealedpack') === 'sk-from-config',
      rt.keys.get('plugin_sealedpack'),
    )
  }
} finally {
  setSecretBackendForTest(null)
  rmSync(ROOT, { recursive: true, force: true })
}

console.log(failed === 0 ? `\nOK: ${checks} assertions, 0 failure(s)` : `\nFAILED: ${failed}/${checks}`)
if (failed > 0) process.exitCode = 1
