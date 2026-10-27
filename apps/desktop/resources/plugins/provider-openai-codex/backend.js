// provider-azure/backend.js — provider pack (main seat, PORT A).
//
// One provider pack = plugin.json + provider.json (+ options.json when it has
// options) + this file + ui/client.js + locales.json. This file is copied
// byte-identically from the reference pack (provider-openai); the data lives in
// the JSON next to it and the display copy in locales.json. So:
//
//   * Nothing here is provider-specific: the slug, the provider id, the auth
//     mode and the api-key option key are all DERIVED from the pack's own files
//     and its directory name. Copy the directory, keep this file byte-identical.
//   * No host imports. Only node builtins, because a pack backend is a plain
//     ESM `register(bridge)` module running inside the host process.
//   * Every service answers the host's `{ ok: true, value }` / `{ ok: false,
//     message }` envelope. The renderer's `ctx.host.call` unwraps `value` and
//     throws on `ok:false`, so an envelope here is what a card can rely on.
//
// The services are the ONLY way this pack touches credentials (2026-10-27
// provider-plugin-split):
//
//   status()          → { configured, hasKey, oauth, providerId }
//   saveKey({apiKey}) → sealed host credential store, then refresh the composer
//                       (ordinary packs only — an adopt-builtin pack owns no key)
//   clearKey()        → same store, clear:true, then refresh the composer
//                       (ordinary packs only)
//   login()           → providerOAuthLogin   (OAuth packs only)
//   logout()          → providerOAuthLogout  (OAuth packs only)
//   cancelLogin()     → providerOAuthCancel  (OAuth packs only)
//
// The key is NEVER written to the pack's own config.json: the host prefers the
// sealed credential over the `api-key` config value (§3.4), so the password
// option exists for the host's generic form only and the card writes the store.
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = new URL('./', import.meta.url)
/** Pack slug = directory name. Derived so a copied pack needs no edit here. */
const SLUG = basename(fileURLToPath(HERE))
const PROVIDER = JSON.parse(readFileSync(new URL('./provider.json', HERE), 'utf8'))

/**
 * The provider id this pack speaks for.
 *   - ordinary pack → `plugin_<slug>` (the host creates that provider)
 *   - adopt-builtin pack (`provider.json.providerId`) → the BUILTIN id, because
 *     the host registers no clone for it (its own baseUrl/model filter/refresh
 *     stay upstream's).
 */
const PROVIDER_ID =
  typeof PROVIDER.providerId === 'string' && PROVIDER.providerId.trim().length > 0
    ? PROVIDER.providerId.trim()
    : 'plugin_' + SLUG

/** OAuth packs declare `provider.json.oauth` (a builtin flow id or `{module}`). */
const IS_OAUTH = PROVIDER.oauth !== undefined && PROVIDER.oauth !== null
/**
 * adopt-builtin pack: `provider.json.providerId` makes this pack the card for an
 * EXISTING provider whose credential the host already owns (OAuth).
 */
const IS_ADOPTED = PROVIDER_ID !== 'plugin_' + SLUG
/** The option key holding a plaintext key for the host's generic form (optional). */
const API_KEY_OPTION = typeof PROVIDER.apiKeyConfigKey === 'string' ? PROVIDER.apiKeyConfigKey : ''

function ok(value) {
  return { ok: true, value }
}
function fail(message) {
  return { ok: false, message }
}

/** Normalize a host-service answer (they answer `{ok,value}` too) into our envelope. */
function unwrap(res) {
  if (res && typeof res === 'object' && res.value === undefined && res.ok === true) return ok(undefined)
  if (res && typeof res === 'object' && res.ok === false) {
    return fail(typeof res.message === 'string' && res.message ? res.message : 'host call failed')
  }
  if (res && typeof res === 'object' && 'value' in res) return ok(res.value)
  return ok(res)
}

function errText(err) {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The pack's own config, for the "configured" fallback only. `getPluginConfig`
 * answers the raw config object (not an envelope); a dead host yields `{}` so a
 * card never fails to render over a status probe.
 */
async function readOwnConfig(bridge) {
  try {
    const res = await bridge.host.call('getPluginConfig', {})
    if (res && typeof res === 'object' && 'ok' in res) {
      return res.ok === true && res.value && typeof res.value === 'object' ? res.value : {}
    }
    return res && typeof res === 'object' ? res : {}
  } catch {
    return {}
  }
}

/**
 * `status()` — what the card renders.
 *   hasKey     : the sealed store holds a key for providerId (bool, never the key)
 *   configured : hasKey, or the provider still has a key/config value on disk
 *   oauth      : this pack logs in (so the card shows 登录/退出, not a key field)
 * OAuth credential presence is NOT visible to a pack (`providerKeyStatus`
 * answers api-key presence only); the card fills that half from the host's
 * secret-free `modelAuth:status` and from the login events it receives.
 */
async function status(bridge) {
  let hasKey = false
  try {
    const res = unwrap(await bridge.host.call('providerKeyStatus', { providerId: PROVIDER_ID }))
    hasKey = res.ok === true && !!(res.value && res.value.hasKey === true)
  } catch {
    hasKey = false
  }
  let runtimeConfigured = false
  if (!hasKey && API_KEY_OPTION) {
    const cfg = await readOwnConfig(bridge)
    runtimeConfigured = String(cfg[API_KEY_OPTION] ?? '').trim().length > 0
  }
  return ok({
    configured: hasKey || runtimeConfigured,
    hasKey,
    oauth: IS_OAUTH,
    providerId: PROVIDER_ID,
  })
}

/** Refresh the composer's model list (a saved key changes what is selectable). */
async function notifyModelStoreChanged(bridge) {
  try {
    await bridge.host.call('modelStoreChanged', {})
  } catch {
    /* the key is already stored: a failed cache refresh must not fail the save */
  }
}

async function saveKey(bridge, args) {
  const apiKey = typeof args?.apiKey === 'string' ? args.apiKey.trim() : ''
  // Refused BEFORE any host call: an empty key is a UI mistake, not a host error.
  if (!apiKey) return fail('apiKey required')
  try {
    const res = unwrap(await bridge.host.call('saveProviderKey', { providerId: PROVIDER_ID, apiKey }))
    if (!res.ok) return res
    await notifyModelStoreChanged(bridge)
    return ok({ saved: true })
  } catch (err) {
    return fail(errText(err))
  }
}

async function clearKey(bridge) {
  try {
    const res = unwrap(await bridge.host.call('saveProviderKey', { providerId: PROVIDER_ID, clear: true }))
    if (!res.ok) return res
    await notifyModelStoreChanged(bridge)
    return ok({ saved: false, cleared: true })
  } catch (err) {
    return fail(errText(err))
  }
}

/** Blocking, cancellable through `cancelLogin()` (the card shows a Cancel button). */
async function login(bridge) {
  try {
    const res = unwrap(await bridge.host.call('providerOAuthLogin', { providerId: PROVIDER_ID }))
    if (!res.ok) return res
    await notifyModelStoreChanged(bridge)
    return ok({ providerId: PROVIDER_ID })
  } catch (err) {
    return fail(errText(err))
  }
}

async function logout(bridge) {
  try {
    const res = unwrap(await bridge.host.call('providerOAuthLogout', { providerId: PROVIDER_ID }))
    if (!res.ok) return res
    await notifyModelStoreChanged(bridge)
    return ok({ providerId: PROVIDER_ID })
  } catch (err) {
    return fail(errText(err))
  }
}

async function cancelLogin(bridge) {
  try {
    const res = unwrap(await bridge.host.call('providerOAuthCancel', {}))
    if (!res.ok) return res
    return ok({ cancelled: res.value ? res.value.cancelled === true : false })
  } catch (err) {
    return fail(errText(err))
  }
}

export function register(bridge) {
  bridge.registerService('status', () => status(bridge))
  // An adopt-builtin pack registers NO key services: its credential is the
  // builtin provider's, and the host only lets a pack write `plugin_<slug>`, so
  // saveKey here could only ever be a guaranteed refusal — and the card has no
  // key field to call it from (asserted by backend.selfcheck.mjs).
  if (!IS_ADOPTED) {
    bridge.registerService('saveKey', (args) => saveKey(bridge, args))
    bridge.registerService('clearKey', () => clearKey(bridge))
  }
  // OAuth services exist ONLY for packs whose provider.json declares `oauth`
  // (asserted by backend.selfcheck.mjs): an API-key pack must not advertise a
  // login its card does not have.
  if (IS_OAUTH) {
    bridge.registerService('login', () => login(bridge))
    bridge.registerService('logout', () => logout(bridge))
    bridge.registerService('cancelLogin', () => cancelLogin(bridge))
  }
}

/** Exported for the selfcheck: the ids this pack speaks for, derived, not typed. */
export const PROVIDER_PACK_META = {
  slug: SLUG,
  providerId: PROVIDER_ID,
  oauth: IS_OAUTH,
  adopted: IS_ADOPTED,
}
